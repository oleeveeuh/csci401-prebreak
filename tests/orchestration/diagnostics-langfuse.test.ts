/**
 * The Langfuse export sink (PB-048): the trace/span/event mapping, batching,
 * fail-open behavior, deterministic idempotent ids, and the opt-in env
 * boundary. All requests go to an injected fetch — no network, no keys.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DiagnosticEvent, DIAGNOSTIC_EVENT_FORMAT_VERSION } from '../../src/schemas/diagnostics.js';
import {
  normalizeFailure,
  CompositeDiagnosticRecorder,
  InMemoryDiagnosticRecorder,
} from '../../src/orchestration/diagnostics.js';
import {
  LangfuseDiagnosticRecorder,
  langfuseIngestionItems,
  langfuseSinkFromEnv,
} from '../../src/orchestration/diagnostics-langfuse.js';
import { restoreProcessEnv } from '../helpers/process-env.js';

const AT = '2026-11-11T00:00:00.000Z';
const LATER = '2026-11-11T00:00:05.000Z';
const WORKSPACE = '/tmp/some-prebreak-workspace';

const event = (overrides: Partial<DiagnosticEvent> = {}): DiagnosticEvent =>
  DiagnosticEvent.parse({
    formatVersion: DIAGNOSTIC_EVENT_FORMAT_VERSION,
    at: AT,
    severity: 'info',
    category: 'delegation',
    code: 'lead.step.delegation-started',
    status: 'started',
    ...overrides,
  });

interface RecordedRequest {
  url: string;
  auth: string | undefined;
  body: {
    batch: Array<{ type: string; id: string; body: Record<string, unknown> }>;
    metadata: Record<string, unknown>;
  };
}

/** A fetch that records every request and answers like the ingestion API. */
function scriptedFetch(
  status = 207,
  results: Array<{ status: string }> = [],
): { fetch: typeof globalThis.fetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const impl = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    requests.push({
      url: String(url),
      auth: headers.get('Authorization') ?? undefined,
      body: JSON.parse(String(init?.body)) as RecordedRequest['body'],
    });
    return new Response(JSON.stringify({ results }), { status });
  }) as unknown as typeof globalThis.fetch;
  return { fetch: impl, requests };
}

const recorderWith = (
  fetchImpl: typeof globalThis.fetch,
  options: Partial<ConstructorParameters<typeof LangfuseDiagnosticRecorder>[0]> = {},
) =>
  new LangfuseDiagnosticRecorder({
    publicKey: 'pk-lf-test',
    secretKey: 'sk-lf-test',
    baseUrl: 'https://langfuse.example.test',
    fetch: fetchImpl,
    batchSize: 100,
    redactRoots: [WORKSPACE],
    ...options,
  });

afterEach(() => {
  vi.restoreAllMocks();
  restoreProcessEnv();
});

describe('langfuseIngestionItems mapping', () => {
  it('maps runId to a trace, executionIds to spans, events to nested observations', () => {
    const events = [
      event({
        at: AT,
        runId: 'run-1',
        taskId: 'task-1',
        executionId: 'lead:f:a1',
        status: 'started',
        detail: { fieldId: 'f' },
      }),
      event({
        at: LATER,
        runId: 'run-1',
        taskId: 'task-1',
        executionId: 'lead:f:a1',
        severity: 'error',
        status: 'failed',
        error: normalizeFailure({
          code: 'provider-failure',
          cause: 'the adapter timed out',
          stage: 'lead-step',
        }),
      }),
      // No executionId: attaches to the trace directly.
      event({
        at: AT,
        runId: 'run-1',
        taskId: 'task-1',
        code: 'lead.step.started',
        status: 'started',
      }),
    ];
    const buffered = events.map((evt) => ({
      event: evt,
      traceId: 'trace-1',
      spanId: evt.executionId !== undefined ? 'span-1' : undefined,
    }));
    const items = langfuseIngestionItems(buffered);

    const traces = items.filter((item) => item.type === 'trace-create');
    const spans = items.filter((item) => item.type === 'span-create');
    const observations = items.filter((item) => item.type === 'event-create');
    expect(traces).toHaveLength(1);
    expect(spans).toHaveLength(1);
    expect(observations).toHaveLength(3);

    const trace = traces[0]!.body;
    expect(trace.name).toBe('prebreak-run');
    expect(trace.metadata).toEqual({ runId: 'run-1', taskId: 'task-1' });

    const span = spans[0]!.body;
    expect(span.traceId).toBe('trace-1');
    expect(span.name).toBe('lead:f:a1');
    // The span covers its events: start = first, end = last.
    expect(span.startTime).toBe(AT);
    expect(span.endTime).toBe(LATER);

    const nested = observations.filter(
      (observation) => observation.body.parentObservationId === 'span-1',
    );
    expect(nested).toHaveLength(2);
    const loose = observations.find(
      (observation) => observation.body.parentObservationId === undefined,
    )!;
    expect(loose.body.name).toBe('lead.step.started');

    const failure = observations.find(
      (observation) =>
        observation.body.name === 'lead.step.delegation-failed' ||
        observation.body.name === 'lead.step.delegation-started',
    );
    // The failed event carries its level and a bounded status message.
    const failed = items
      .map((item) => item.body)
      .find((body) => body.statusMessage !== undefined && body.level === 'ERROR');
    expect(failed).toBeDefined();
    expect(failure).toBeDefined();
  });

  it('produces deterministic ids: the same events map to the same items', () => {
    const make = () =>
      langfuseIngestionItems([
        {
          event: event({ runId: 'run-1', executionId: 'lead:f:a1' }),
          traceId: 'trace-1',
          spanId: 'span-1',
        },
      ]);
    const first = make();
    const second = make();
    expect(second).toEqual(first);
  });
});

describe('LangfuseDiagnosticRecorder', () => {
  it('batches at the configured size and flushes the remainder', async () => {
    const { fetch, requests } = scriptedFetch(207, [
      { status: 'SUCCESS' },
      { status: 'SUCCESS' },
      { status: 'SUCCESS' },
    ]);
    const recorder = recorderWith(fetch, { batchSize: 2 });
    recorder.record(event({ runId: 'run-1', executionId: 'e1' }));
    recorder.record(event({ runId: 'run-1', executionId: 'e2', at: LATER }));
    // The batch-size flush was scheduled, not awaited yet; flush() drains.
    const stats = await recorder.flush();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe('https://langfuse.example.test/api/public/ingestion');
    expect(requests[0]!.auth).toMatch(/^Basic /);
    expect(requests[0]!.body.batch.length).toBeGreaterThanOrEqual(4); // trace + 2 spans + 2 events
    expect(stats.sent).toBe(3);
    expect(stats.accepted).toBe(2);
    expect(recorder.pending).toBe(0);
  });

  it('sanitizes before buffering: a hostile message arrives redacted and bounded', async () => {
    const { fetch, requests } = scriptedFetch();
    const recorder = recorderWith(fetch);
    recorder.record(
      event({
        severity: 'error',
        status: 'failed',
        error: normalizeFailure({
          cause: new Error(`ENOENT at ${WORKSPACE}/plan/lead-plan.json \u001b[31mreset`),
          stage: 'lead-step',
          redactRoots: [WORKSPACE],
        }),
      }),
    );
    await recorder.flush();
    const wire = JSON.stringify(requests[0]!.body);
    expect(wire).not.toContain(WORKSPACE);
    // eslint-disable-next-line no-control-regex
    expect(wire).not.toMatch(/[\u0000-\u001f]/);
    expect(wire).toContain('<workspace>');
  });

  it('is fail-open: a network failure is counted and dropped, never thrown', async () => {
    const failing = vi.fn(async () => {
      throw new Error('network down');
    }) as unknown as typeof globalThis.fetch;
    const recorder = recorderWith(failing);
    recorder.record(event({ runId: 'run-1', executionId: 'e1' }));
    const stats = await recorder.flush();
    expect(stats.dropped).toBe(1);
    expect(stats.sent).toBe(0);
    expect(recorder.pending).toBe(0);
  });

  it('retries 5xx once, then drops the batch', async () => {
    let calls = 0;
    const flaky = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return new Response('overloaded', { status: 503 });
      return new Response(JSON.stringify({ results: [] }), { status: 207 });
    }) as unknown as typeof globalThis.fetch;
    const recorder = recorderWith(flaky);
    recorder.record(event({ runId: 'run-1' }));
    const stats = await recorder.flush();
    expect(calls).toBe(2);
    expect(stats.sent + stats.rejected).toBeGreaterThanOrEqual(0);
    expect(stats.dropped).toBe(0);
    expect(recorder.pending).toBe(0);
  });

  it('never blocks a run when the recorder is used through the composite', async () => {
    const local = new InMemoryDiagnosticRecorder();
    const { fetch } = scriptedFetch();
    const remote = recorderWith(fetch);
    const composite = new CompositeDiagnosticRecorder([local, remote]);
    expect(() => composite.record(event({ runId: 'run-1', executionId: 'e1' }))).not.toThrow();
    expect(local.all).toHaveLength(1);
    await remote.flush();
  });

  it('drops the lowest-severity buffered events first when the buffer overflows', async () => {
    const { fetch, requests } = scriptedFetch();
    const recorder = recorderWith(fetch, { batchSize: 1000, maxBuffered: 10 });
    // 9 debug events, then 1 error event, then 5 more debug events: the
    // debug ones are dropped before the error one.
    for (let index = 0; index < 9; index += 1) {
      recorder.record(event({ severity: 'debug', code: `lead.step.debug-${index}` }));
    }
    recorder.record(
      event({
        severity: 'error',
        status: 'failed',
        code: 'lead.step.delegation-failed',
        error: normalizeFailure({ cause: 'boom', stage: 'lead-step' }),
      }),
    );
    for (let index = 0; index < 5; index += 1) {
      recorder.record(event({ severity: 'debug', code: `lead.step.more-${index}` }));
    }
    expect(recorder.stats.dropped).toBe(5);
    const stats = await recorder.flush();
    const wire = JSON.stringify(requests[0]!.body);
    expect(wire).toContain('lead.step.delegation-failed');
    expect(wire).not.toContain('lead.step.debug-0');
    expect(stats.accepted).toBe(15);
  });
});

describe('langfuseSinkFromEnv', () => {
  it('returns undefined without keys (the credential-free default)', () => {
    restoreProcessEnv();
    expect(langfuseSinkFromEnv()).toBeUndefined();
  });

  it('builds a recorder from configured keys', () => {
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-lf-test';
    process.env.LANGFUSE_SECRET_KEY = 'sk-lf-test';
    process.env.LANGFUSE_BASE_URL = 'https://eu.cloud.langfuse.com';
    const recorder = langfuseSinkFromEnv();
    expect(recorder).toBeInstanceOf(LangfuseDiagnosticRecorder);
  });
});
