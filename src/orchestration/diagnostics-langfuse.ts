/**
 * Langfuse export for diagnostic events (PB-048).
 *
 * A `DiagnosticRecorder` that ships sanitized events to a Langfuse project
 * (cloud or self-hosted) through the public ingestion API — plain `fetch`,
 * no new dependency. Opt-in: the recorder exists only when API keys are
 * configured (LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY / LANGFUSE_BASE_URL),
 * so demos and tests stay credential-free by default.
 *
 * Mapping (docs/diagnostics.md "Exporting to Langfuse"):
 *
 *   runId                -> one Langfuse trace per run (name "prebreak-run",
 *                          sessionId groups a task's runs together)
 *   executionId          -> one SPAN per execution (start = first event,
 *                          end = last), so the UI shows the per-delegation
 *                          waterfall the trace summary prints
 *   each DiagnosticEvent -> one EVENT observation nested under its
 *                          execution's span (or the trace), named by its
 *                          stable code, with the event's severity mapped to
 *                          Langfuse's level and the full sanitized event
 *                          carried as metadata
 *
 * Safety, in order: `sanitizeEvent` runs BEFORE anything is buffered (same
 * redaction as the JSONL recorder — no absolute paths, no control
 * characters, bounded text, no prompts or model replies); ids are
 * deterministic hashes of content, so a re-send is an idempotent upsert,
 * never a duplicate; export is fail-open like every other emit path — a
 * network failure is counted and dropped, never thrown into the run.
 */
import { createHash } from 'node:crypto';
import type { DiagnosticEvent as DiagnosticEventType } from '../schemas/diagnostics.js';
import { sanitizeEvent, type DiagnosticRecorder } from './diagnostics.js';

/** Langfuse observation levels. */
type LangfuseLevel = 'DEBUG' | 'DEFAULT' | 'WARNING' | 'ERROR';

const LEVEL_BY_SEVERITY: Record<string, LangfuseLevel> = {
  debug: 'DEBUG',
  info: 'DEFAULT',
  warning: 'WARNING',
  error: 'ERROR',
};

const SEVERITY_DROP_ORDER: Record<string, number> = {
  debug: 0,
  info: 1,
  warning: 2,
  error: 3,
};

/** 32-hex ids: Langfuse's canonical id shape; deterministic for idempotent upserts. */
const sha32 = (seed: string): string =>
  createHash('sha256').update(seed).digest('hex').slice(0, 32);

interface BufferedEvent {
  event: DiagnosticEventType;
  traceId: string;
  /** The execution span this event belongs under, when the event has an executionId. */
  spanId: string | undefined;
}

export interface LangfuseSinkStats {
  /** Events accepted into the buffer (post-sanitization). */
  accepted: number;
  /** Events delivered to Langfuse (SUCCESS at the ingestion API). */
  sent: number;
  /** Events that reached Langfuse but the item was rejected. */
  rejected: number;
  /** Events dropped: buffer overflow or a failed POST (fail-open). */
  dropped: number;
}

export type LangfuseIngestionItem = {
  type: 'trace-create' | 'span-create' | 'event-create';
  id: string;
  body: Record<string, unknown>;
};

const eventObservation = (
  traceId: string,
  spanId: string | undefined,
  entry: BufferedEvent,
): LangfuseIngestionItem => {
  const event = entry.event;
  const serialized = JSON.stringify(event);
  const notable =
    event.severity === 'warning' ||
    event.severity === 'error' ||
    event.status === 'failed' ||
    event.status === 'rejected' ||
    event.status === 'denied' ||
    event.status === 'cancelled';
  return {
    type: 'event-create',
    id: sha32(`event-create:${traceId}:${serialized}`),
    body: {
      id: sha32(`obs:${traceId}:${serialized}`),
      traceId,
      ...(spanId !== undefined ? { parentObservationId: spanId } : {}),
      name: event.code,
      startTime: event.at,
      level: LEVEL_BY_SEVERITY[event.severity] ?? 'DEFAULT',
      ...(notable ? { statusMessage: event.error?.message ?? event.code } : {}),
      metadata: { event: event as unknown },
    },
  };
};

/**
 * The sanitized Langfuse ingestion payload for a set of buffered events.
 * Pure, so tests pin the exact mapping: one trace-create per trace, one
 * span-create per execution (start = first event, end = last), one
 * event-create per event nested under its span.
 */
export function langfuseIngestionItems(
  buffered: readonly BufferedEvent[],
): LangfuseIngestionItem[] {
  const traces = new Map<
    string,
    {
      start: string;
      spans: Map<string, { start: string; end: string; events: BufferedEvent[] }>;
      loose: BufferedEvent[];
    }
  >();
  for (const entry of buffered) {
    const trace = traces.get(entry.traceId) ?? {
      start: entry.event.at,
      spans: new Map<string, { start: string; end: string; events: BufferedEvent[] }>(),
      loose: [] as BufferedEvent[],
    };
    if (entry.event.at < trace.start) trace.start = entry.event.at;
    if (entry.spanId === undefined) {
      trace.loose.push(entry);
    } else {
      const span = trace.spans.get(entry.spanId) ?? {
        start: entry.event.at,
        end: entry.event.at,
        events: [] as BufferedEvent[],
      };
      if (entry.event.at < span.start) span.start = entry.event.at;
      if (entry.event.at > span.end) span.end = entry.event.at;
      span.events.push(entry);
      trace.spans.set(entry.spanId, span);
    }
    traces.set(entry.traceId, trace);
  }

  const items: LangfuseIngestionItem[] = [];
  for (const [traceId, trace] of traces) {
    const sample = [...trace.spans.values()].flatMap((span) => span.events)[0] ?? trace.loose[0];
    if (sample === undefined) continue;
    items.push({
      type: 'trace-create',
      id: sha32(`trace-create:${traceId}`),
      body: {
        id: traceId,
        timestamp: trace.start,
        name: 'prebreak-run',
        metadata: { runId: sample.event.runId, taskId: sample.event.taskId },
      },
    });
    for (const [spanId, span] of trace.spans) {
      const sampleEvent = span.events[0]!.event;
      items.push({
        type: 'span-create',
        id: sha32(`span-create:${traceId}:${spanId}`),
        body: {
          id: spanId,
          traceId,
          name: sampleEvent.executionId ?? spanId,
          startTime: span.start,
          endTime: span.end,
          metadata: { executionId: sampleEvent.executionId, stage: sampleEvent.stage },
        },
      });
      for (const entry of span.events) items.push(eventObservation(traceId, spanId, entry));
    }
    for (const entry of trace.loose) items.push(eventObservation(traceId, undefined, entry));
  }
  return items;
}

/** Records diagnostic events to a Langfuse project. Opt-in; fail-open. */
export class LangfuseDiagnosticRecorder implements DiagnosticRecorder {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly batchSize: number;
  private readonly maxBuffered: number;
  private readonly redactRoots: readonly string[];
  private readonly authHeader: string;

  private buffer: BufferedEvent[] = [];
  private flushChain: Promise<void> = Promise.resolve();
  private readonly counters: LangfuseSinkStats = {
    accepted: 0,
    sent: 0,
    rejected: 0,
    dropped: 0,
  };

  constructor(private readonly options: LangfuseSinkOptions) {
    this.baseUrl = (options.baseUrl ?? 'https://cloud.langfuse.com').replace(/\/+$/, '');
    this.fetchImpl = options.fetch ?? ((url, init) => fetch(url, init));
    this.batchSize = Math.max(1, options.batchSize ?? 20);
    this.maxBuffered = options.maxBuffered ?? Math.max(1000, this.batchSize);
    this.redactRoots = options.redactRoots ?? [];
    const credentials = Buffer.from(`${options.publicKey}:${options.secretKey}`, 'utf8').toString(
      'base64',
    );
    this.authHeader = `Basic ${credentials}`;
  }

  /** Counters so a caller can see export health without events about events. */
  get stats(): LangfuseSinkStats {
    return { ...this.counters };
  }

  /** Buffered, not-yet-sent events. */
  get pending(): number {
    return this.buffer.length;
  }

  record(rawEvent: DiagnosticEventType): void {
    // The same redaction pass as the JSONL recorder, before anything buffers.
    const event = sanitizeEvent(rawEvent, { redactRoots: this.redactRoots });
    this.counters.accepted += 1;
    this.accept({
      event,
      traceId: sha32(
        event.runId !== undefined ? `run:${event.runId}` : `task:${event.taskId ?? 'unknown'}`,
      ),
      spanId: event.executionId !== undefined ? sha32(`exec:${event.executionId}`) : undefined,
    });
  }

  /** Buffer, drop-on-overflow (lowest severity first), auto-flush at batch size. */
  private accept(entry: BufferedEvent): void {
    this.buffer.push(entry);
    while (this.buffer.length > this.maxBuffered) {
      let lowest = 0;
      for (let candidate = 1; candidate < this.buffer.length; candidate += 1) {
        const current = SEVERITY_DROP_ORDER[this.buffer[lowest]!.event.severity] ?? 1;
        const other = SEVERITY_DROP_ORDER[this.buffer[candidate]!.event.severity] ?? 1;
        if (other < current) lowest = candidate;
      }
      this.buffer.splice(lowest, 1);
      this.counters.dropped += 1;
    }
    if (this.buffer.length >= this.batchSize) this.scheduleFlush();
  }

  private scheduleFlush(): void {
    this.flushChain = this.flushChain.then(
      () => this.post(),
      () => this.post(),
    );
  }

  /** Wait for all scheduled sends, then send whatever is still buffered. */
  async flush(): Promise<LangfuseSinkStats> {
    await this.flushChain.catch(() => {});
    if (this.buffer.length > 0) {
      this.flushChain = this.flushChain.then(
        () => this.post(),
        () => this.post(),
      );
      await this.flushChain.catch(() => {});
    }
    return this.stats;
  }

  /** One bounded POST; a failure counts and drops, never throws. */
  private async post(): Promise<void> {
    if (this.buffer.length === 0) return;
    const batch = this.buffer;
    this.buffer = [];
    const items = langfuseIngestionItems(batch);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const response = await this.fetchImpl(`${this.baseUrl}/api/public/ingestion`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: this.authHeader,
          },
          body: JSON.stringify({ batch: items, metadata: { app: 'prebreak' } }),
        });
        if (response.status === 429 || response.status >= 500) {
          if (attempt === 0) continue;
          this.counters.dropped += batch.length;
          return;
        }
        if (!response.ok) {
          this.counters.dropped += batch.length;
          return;
        }
        const parsed = (await response.json().catch(() => undefined)) as
          { results?: Array<{ status?: string }> } | undefined;
        const results = parsed?.results ?? [];
        for (const result of results) {
          if (result.status === 'SUCCESS') this.counters.sent += 1;
          else this.counters.rejected += 1;
        }
        if (results.length < items.length) this.counters.rejected += items.length - results.length;
        return;
      } catch {
        if (attempt === 0) continue;
        this.counters.dropped += batch.length;
        return;
      }
    }
  }
}

export interface LangfuseSinkOptions {
  /** Langfuse public API key (the "pk-lf-…" one). */
  publicKey: string;
  /** Langfuse secret API key; never logged, never committed. */
  secretKey: string;
  /** API base; defaults to Langfuse cloud (https://cloud.langfuse.com). */
  baseUrl?: string;
  /** Injectable fetch (tests); defaults to globalThis.fetch. */
  fetch?: typeof globalThis.fetch;
  /** Buffered events per POST. */
  batchSize?: number;
  /** Oldest events are dropped past this bound, lowest severity first. */
  maxBuffered?: number;
  /** Absolute paths replaced with `<workspace>` before anything is buffered. */
  redactRoots?: readonly string[];
}

/**
 * Build the sink from LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY /
 * LANGFUSE_BASE_URL, or undefined when no keys are configured — the opt-in
 * boundary that keeps demos and tests credential-free.
 */
export function langfuseSinkFromEnv(
  options: Omit<LangfuseSinkOptions, 'publicKey' | 'secretKey' | 'baseUrl'> = {},
): LangfuseDiagnosticRecorder | undefined {
  const publicKey = process.env.LANGFUSE_PUBLIC_KEY;
  const secretKey = process.env.LANGFUSE_SECRET_KEY;
  if (publicKey === undefined || publicKey === '' || secretKey === undefined || secretKey === '') {
    return undefined;
  }
  const baseUrl = process.env.LANGFUSE_BASE_URL;
  return new LangfuseDiagnosticRecorder({
    ...options,
    publicKey,
    secretKey,
    ...(baseUrl !== undefined ? { baseUrl } : {}),
  });
}
