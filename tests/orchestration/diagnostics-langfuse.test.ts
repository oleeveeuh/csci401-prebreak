/**
 * The Langfuse export sink (PB-048, OTLP v4 transport): the trace/span/event
 * mapping, batching, fail-open behavior, deterministic idempotent ids, and
 * the opt-in env boundary. All requests go to an injected fetch — no
 * network, no keys. The pinned wire format is the OTLP/HTTP JSON body for
 * `/api/public/otel/v1/traces` with `x-langfuse-ingestion-version: 4` (the
 * legacy /ingestion trace path is deprecated by Langfuse).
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
  langfuseConfigurationFromEnv,
  langfuseOtlpRequestBody,
  langfuseSinkFromEnv,
  type LangfuseOtlpBody,
  type LangfuseTraceContext,
} from '../../src/orchestration/diagnostics-langfuse.js';
import { restoreProcessEnv } from '../helpers/process-env.js';

const AT = '2026-11-11T00:00:00.000Z';
const LATER = '2026-11-11T00:00:05.000Z';
const WORKSPACE = '/tmp/some-prebreak-workspace';
const TRACE = 'a'.repeat(32);
const EXEC = 'b'.repeat(16);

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
  ingestionVersion: string | undefined;
  body: LangfuseOtlpBody;
}

/** A fetch that records every request and answers like the OTLP endpoint. */
function scriptedFetch(status = 200): {
  fetch: typeof globalThis.fetch;
  requests: RecordedRequest[];
} {
  const requests: RecordedRequest[] = [];
  const impl = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    requests.push({
      url: String(url),
      auth: headers.get('Authorization') ?? undefined,
      ingestionVersion: headers.get('x-langfuse-ingestion-version') ?? undefined,
      body: JSON.parse(String(init?.body)) as RecordedRequest['body'],
    });
    return new Response('', { status });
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

const spansOf = (body: RecordedRequest['body']): Record<string, unknown>[] =>
  body.resourceSpans.flatMap((resource) =>
    resource.scopeSpans.flatMap((scope) => scope.spans as Record<string, unknown>[]),
  );

const attr = (span: Record<string, unknown>, key: string): string | undefined => {
  const attributes = span.attributes as Array<{ key: string; value: { stringValue?: string } }>;
  return attributes.find((entry) => entry.key === key)?.value.stringValue;
};

afterEach(() => {
  vi.restoreAllMocks();
  restoreProcessEnv();
});

describe('langfuseOtlpRequestBody mapping', () => {
  it('maps a run to a root span, executions to child spans, events to event spans', () => {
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
      // No executionId: attaches to the root span directly.
      event({
        at: AT,
        runId: 'run-1',
        taskId: 'task-1',
        code: 'lead.step.started',
        status: 'started',
      }),
    ];
    const body = langfuseOtlpRequestBody(
      events.map((evt) => ({
        event: evt,
        traceId: TRACE,
        spanId: evt.executionId !== undefined ? EXEC : undefined,
      })),
    );

    const spans = spansOf(body);
    // One root + one execution span + three event observations.
    expect(spans).toHaveLength(5);
    const root = spans.find((span) => span.parentSpanId === undefined)!;
    expect(root.name).toBe('prebreak-run');
    expect(root.traceId).toBe(TRACE);
    expect(root.startTimeUnixNano).toBe(String(Date.parse(AT) * 1_000_000));
    expect(attr(root, 'langfuse.trace.name')).toBe('prebreak-run');

    const execution = spans.find((span) => span.spanId === EXEC)!;
    expect(execution.parentSpanId).toBe(root.spanId);
    expect(execution.startTimeUnixNano).toBe(String(Date.parse(AT) * 1_000_000));
    expect(execution.endTimeUnixNano).toBe(String(Date.parse(LATER) * 1_000_000));
    expect(attr(execution, 'langfuse.observation.type')).toBe('span');
    // The failed execution carries OTEL ERROR status with a bounded message.
    expect(execution.status).toEqual({ code: 2, message: 'the adapter timed out' });

    const nested = spans.filter(
      (span) => span.parentSpanId === EXEC && attr(span, 'langfuse.observation.type') === 'event',
    );
    expect(nested).toHaveLength(2);
    const loose = spans.find(
      (span) =>
        span.parentSpanId === root.spanId &&
        attr(span, 'langfuse.observation.type') === 'event' &&
        span.name === 'lead.step.started',
    )!;
    expect(loose).toBeDefined();
    // OTEL id shapes: trace 32 hex, span 16 hex, hex-only.
    expect(TRACE).toMatch(/^[a-f0-9]{32}$/);
    expect(EXEC).toMatch(/^[a-f0-9]{16}$/);
    for (const span of spans) {
      expect(span.traceId).toMatch(/^[a-f0-9]{32}$/);
      expect(span.spanId).toMatch(/^[a-f0-9]{16}$/);
    }
  });

  it('maps a provider-model execution to a generation with model and usage', () => {
    const events = [
      event({
        at: AT,
        runId: 'run-1',
        category: 'provider',
        code: 'model.request.started',
        status: 'started',
        executionId: 'launch:1:land-use-researcher',
        role: 'land-use-researcher',
        detail: { model: 'claude-sonnet-5-5', requestBytes: 4096 },
        usage: { toolCalls: 0, elapsedMs: 0 },
      }),
      event({
        at: LATER,
        runId: 'run-1',
        category: 'provider',
        code: 'model.request.completed',
        status: 'completed',
        executionId: 'launch:1:land-use-researcher',
        role: 'land-use-researcher',
        elapsedMs: 5000,
        detail: { model: 'claude-sonnet-5-5' },
        usage: {
          toolCalls: 0,
          elapsedMs: 5000,
          inputTokens: 1000,
          outputTokens: 100,
          estimatedCostUsd: 0.004,
        },
      }),
    ];
    const body = langfuseOtlpRequestBody(
      events.map((evt) => ({ event: evt, traceId: TRACE, spanId: EXEC })),
      { name: 'evaluation-run', sessionId: 'sanger-run-01', tags: ['live', 'evaluation'] },
    );
    const spans = spansOf(body);
    const generation = spans.find((span) => span.spanId === EXEC)!;
    expect(generation.name).toBe('synthesis-model-call');
    expect(attr(generation, 'langfuse.observation.type')).toBe('generation');
    expect(attr(generation, 'langfuse.observation.model.name')).toBe('claude-sonnet-5-5');
    expect(JSON.parse(attr(generation, 'langfuse.observation.usage_details')!)).toEqual({
      input: 1000,
      output: 100,
    });
    expect(JSON.parse(attr(generation, 'langfuse.observation.cost_details')!)).toEqual({
      total: 0.004,
    });
    const output = JSON.parse(attr(generation, 'langfuse.observation.output')!) as {
      status: string;
      estimatedCostUsd: number;
    };
    expect(output.status).toBe('completed');
    expect(output.estimatedCostUsd).toBe(0.004);
    // Input is the bounded request shape, never the prompt text.
    const input = JSON.parse(attr(generation, 'langfuse.observation.input')!) as {
      role: string;
      requestBytes: number;
    };
    expect(input.role).toBe('land-use-researcher');
    expect(input.requestBytes).toBe(4096);
    // Trace context is stamped on every span, root and children alike.
    const root = spans.find((span) => span.parentSpanId === undefined)!;
    expect(root.name).toBe('evaluation-run');
    for (const span of spans) {
      expect(attr(span, 'langfuse.session.id')).toBe('sanger-run-01');
      expect(attr(span, 'langfuse.trace.name')).toBe('evaluation-run');
      expect(attr(span, 'langfuse.trace.metadata.runId')).toBe('"run-1"');
    }
    const tags = spans[0]!.attributes as Array<{
      key: string;
      value: { arrayValue?: { values: { stringValue: string }[] } };
    }>;
    expect(
      tags.find((entry) => entry.key === 'langfuse.trace.tags')?.value.arrayValue?.values,
    ).toEqual([{ stringValue: 'live' }, { stringValue: 'evaluation' }]);
  });

  it('carries trace metadata as langfuse.trace.metadata.<key> attributes', () => {
    const context: LangfuseTraceContext = {
      metadata: { caseId: 'sanger-run-01', runDate: '2026-11-15' },
      environment: 'development',
    };
    const body = langfuseOtlpRequestBody(
      [{ event: event({ runId: 'run-1' }), traceId: TRACE, spanId: undefined }],
      context,
    );
    const root = spansOf(body).find((span) => span.parentSpanId === undefined)!;
    expect(attr(root, 'langfuse.trace.metadata.caseId')).toBe('"sanger-run-01"');
    expect(attr(root, 'langfuse.trace.metadata.runDate')).toBe('"2026-11-15"');
    expect(attr(root, 'langfuse.environment')).toBe('development');
  });

  it('produces deterministic ids: the same events map to the same body', () => {
    const make = () =>
      langfuseOtlpRequestBody([
        {
          event: event({ runId: 'run-1', executionId: 'lead:f:a1' }),
          traceId: TRACE,
          spanId: EXEC,
        },
      ]);
    expect(make()).toEqual(make());
  });
});

describe('LangfuseDiagnosticRecorder', () => {
  it('batches at the configured size and flushes the remainder over OTLP v4', async () => {
    const { fetch, requests } = scriptedFetch();
    const recorder = recorderWith(fetch, { batchSize: 2 });
    recorder.record(event({ runId: 'run-1', executionId: 'e1' }));
    recorder.record(event({ runId: 'run-1', executionId: 'e2', at: LATER }));
    // The batch-size flush was scheduled, not awaited yet; flush() drains.
    const stats = await recorder.flush();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe('https://langfuse.example.test/api/public/otel/v1/traces');
    expect(requests[0]!.auth).toMatch(/^Basic /);
    // The v4 ingestion-version header is required for real-time ingestion.
    expect(requests[0]!.ingestionVersion).toBe('4');
    expect(requests[0]!.body.resourceSpans).toHaveLength(1);
    expect(stats.sent).toBe(2);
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
      return new Response('', { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    const recorder = recorderWith(flaky);
    recorder.record(event({ runId: 'run-1' }));
    const stats = await recorder.flush();
    expect(calls).toBe(2);
    expect(stats.sent).toBe(1);
    expect(stats.dropped).toBe(0);
    expect(recorder.pending).toBe(0);
  });

  it('counts a non-ok response as rejected and drops nothing buffered', async () => {
    const { fetch, requests } = scriptedFetch(400);
    const recorder = recorderWith(fetch);
    recorder.record(event({ runId: 'run-1', executionId: 'e1' }));
    const stats = await recorder.flush();
    expect(requests).toHaveLength(1);
    expect(stats.rejected).toBe(1);
    expect(stats.sent).toBe(0);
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

describe('generation content capture', () => {
  const providerEvents = (executionId: string) => [
    event({
      at: AT,
      runId: 'run-1',
      category: 'provider',
      code: 'model.synthesis.started',
      status: 'started',
      executionId,
      role: 'land-use-researcher',
      detail: { model: 'claude-sonnet-5-5', requestBytes: 4096 },
      usage: { toolCalls: 0, elapsedMs: 0 },
    }),
    event({
      at: LATER,
      runId: 'run-1',
      category: 'provider',
      code: 'model.synthesis.completed',
      status: 'completed',
      executionId,
      role: 'land-use-researcher',
      elapsedMs: 5000,
      detail: { model: 'claude-sonnet-5-5' },
      usage: { toolCalls: 0, elapsedMs: 5000, inputTokens: 1000, outputTokens: 100 },
    }),
  ];

  it('gives the root span a run-summary input/output (what Langfuse shows at trace level)', () => {
    const body = langfuseOtlpRequestBody(
      [{ event: event({ runId: 'run-1' }), traceId: TRACE, spanId: undefined }],
      {
        name: 'evaluation-run',
        sessionId: 'sanger-run-01',
        metadata: { caseId: 'sanger-run-01', runDate: '2026-11-18' },
      },
    );
    const root = spansOf(body).find((span) => span.parentSpanId === undefined)!;
    expect(JSON.parse(attr(root, 'langfuse.observation.input')!)).toEqual({
      name: 'evaluation-run',
      sessionId: 'sanger-run-01',
      caseId: 'sanger-run-01',
      runDate: '2026-11-18',
    });
    expect(JSON.parse(attr(root, 'langfuse.observation.output')!)).toEqual({
      eventsExported: 1,
      lastEvent: 'lead.step.delegation-started',
      endedAt: AT,
    });
  });

  it('renders captured content wholesale onto the generation input and output', () => {
    const content = new Map([
      ['launch:1', { input: '{"systemPrompt":"PROMPT"}', output: '{"finalText":"REPLY"}' }],
    ]);
    const body = langfuseOtlpRequestBody(
      providerEvents('launch:1').map((evt) => ({ event: evt, traceId: TRACE, spanId: EXEC })),
      {},
      content,
    );
    const generation = spansOf(body).find(
      (span) => attr(span, 'langfuse.observation.type') === 'generation',
    )!;
    expect(JSON.parse(attr(generation, 'langfuse.observation.input')!)).toEqual({
      systemPrompt: 'PROMPT',
    });
    expect(JSON.parse(attr(generation, 'langfuse.observation.output')!)).toEqual({
      finalText: 'REPLY',
    });
  });

  it('keeps the content-free request shape for generations without captured content', () => {
    const body = langfuseOtlpRequestBody(
      providerEvents('launch:1').map((evt) => ({ event: evt, traceId: TRACE, spanId: EXEC })),
    );
    const generation = spansOf(body).find(
      (span) => attr(span, 'langfuse.observation.type') === 'generation',
    )!;
    const input = JSON.parse(attr(generation, 'langfuse.observation.input')!) as {
      role: string;
      requestBytes: number;
    };
    expect(input.role).toBe('land-use-researcher');
    expect(input.requestBytes).toBe(4096);
    expect(attr(generation, 'langfuse.observation.input')).not.toContain('PROMPT');
  });

  it('exports sanitized prompts and replies with their generation when capture is on', async () => {
    const { fetch, requests } = scriptedFetch();
    const sink = recorderWith(fetch, { captureContent: true });
    sink.record(
      event({
        runId: 'run-1',
        category: 'provider',
        code: 'model.synthesis.started',
        status: 'started',
        executionId: EXEC,
        usage: { toolCalls: 0, elapsedMs: 0 },
      }),
    );
    sink.recordGeneration({
      executionId: EXEC,
      side: 'input',
      content: { systemPrompt: `read ${WORKSPACE}/notes\u001b[31mnow` },
    });
    sink.recordGeneration({ executionId: EXEC, side: 'output', content: { finalText: 'reply' } });
    const stats = await sink.flush();
    expect(stats.sent).toBe(1);
    const generation = spansOf(requests[0]!.body).find(
      (span) => attr(span, 'langfuse.observation.type') === 'generation',
    )!;
    expect(JSON.parse(attr(generation, 'langfuse.observation.input')!)).toEqual({
      systemPrompt: 'read <workspace>/notes [31mnow',
    });
    expect(JSON.parse(attr(generation, 'langfuse.observation.output')!)).toEqual({
      finalText: 'reply',
    });
  });

  it('ignores content unless capture is on (the wire keeps the content-free shape)', async () => {
    const { fetch, requests } = scriptedFetch();
    const sink = recorderWith(fetch);
    sink.record(
      event({
        runId: 'run-1',
        category: 'provider',
        code: 'model.synthesis.started',
        status: 'started',
        executionId: EXEC,
        usage: { toolCalls: 0, elapsedMs: 0 },
      }),
    );
    sink.recordGeneration({
      executionId: EXEC,
      side: 'input',
      content: { systemPrompt: 'PROMPT' },
    });
    await sink.flush();
    const generation = spansOf(requests[0]!.body).find(
      (span) => attr(span, 'langfuse.observation.type') === 'generation',
    )!;
    expect(attr(generation, 'langfuse.observation.input')).not.toContain('PROMPT');
  });

  it('bounds tracked content, dropping the oldest generation first', async () => {
    const { fetch, requests } = scriptedFetch();
    const sink = recorderWith(fetch, { captureContent: true, maxContentEntries: 1 });
    for (const executionId of ['launch:1', 'launch:2']) {
      sink.record(
        event({
          runId: 'run-1',
          category: 'provider',
          code: 'model.synthesis.started',
          status: 'started',
          executionId,
          usage: { toolCalls: 0, elapsedMs: 0 },
        }),
      );
    }
    sink.recordGeneration({
      executionId: 'launch:1',
      side: 'input',
      content: { systemPrompt: 'FIRST' },
    });
    sink.recordGeneration({
      executionId: 'launch:2',
      side: 'input',
      content: { systemPrompt: 'SECOND' },
    });
    await sink.flush();
    const generationOf = (executionId: string) =>
      spansOf(requests[0]!.body).find(
        (span) => attr(span, 'langfuse.observation.metadata.executionId') === executionId,
      )!;
    expect(attr(generationOf('launch:1'), 'langfuse.observation.input')).not.toContain('FIRST');
    expect(attr(generationOf('launch:2'), 'langfuse.observation.input')).toContain('SECOND');
  });

  it('honors captureContent passed through langfuseConfigurationFromEnv', async () => {
    const { fetch, requests } = scriptedFetch();
    const config = langfuseConfigurationFromEnv(
      { captureContent: true, fetch, batchSize: 100 },
      { LANGFUSE_PUBLIC_KEY: 'pk-lf-test', LANGFUSE_SECRET_KEY: 'sk-lf-test' },
    );
    if (config.status !== 'enabled') throw new Error('expected an enabled configuration');
    config.sink.record(
      event({
        runId: 'run-1',
        category: 'provider',
        code: 'model.synthesis.started',
        status: 'started',
        executionId: EXEC,
        usage: { toolCalls: 0, elapsedMs: 0 },
      }),
    );
    config.sink.recordGeneration({
      executionId: EXEC,
      side: 'input',
      content: { systemPrompt: 'PROMPT' },
    });
    await config.sink.flush();
    const generation = spansOf(requests[0]!.body).find(
      (span) => attr(span, 'langfuse.observation.type') === 'generation',
    )!;
    expect(attr(generation, 'langfuse.observation.input')).toContain('PROMPT');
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

  it('reports one-key configuration as disabled without constructing a sink', () => {
    const result = langfuseConfigurationFromEnv(
      {},
      {
        LANGFUSE_PUBLIC_KEY: 'pk-lf-test',
      },
    );
    expect(result).toEqual({
      status: 'disabled',
      reason: 'incomplete-credentials',
      missing: ['LANGFUSE_SECRET_KEY'],
    });
  });
});
