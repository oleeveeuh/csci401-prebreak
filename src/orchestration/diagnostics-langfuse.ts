/** Langfuse export for diagnostic events (PB-048, OTLP v4 transport).
 *
 * A `DiagnosticRecorder` that ships sanitized events to a Langfuse project
 * through the OTLP/HTTP JSON endpoint (`POST /api/public/otel/v1/traces`)
 * with the `x-langfuse-ingestion-version: 4` header. Plain `fetch`, no new
 * dependency. Opt-in: the recorder exists only when API keys are configured
 * (LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY / LANGFUSE_BASE_URL), so demos
 * and tests stay credential-free by default.
 *
 * Why OTLP: Langfuse deprecated trace/observation events on the legacy
 * `/api/public/ingestion` path (cloud serves them only until 2026-11-16);
 * the v4 transport is the supported write path. This module maps the
 * repository's event stream onto it as follows:
 *
 *   runId                     -> one OTEL trace (32-hex id) per run
 *   the run itself            -> one root span named from the trace context
 *                                (default `prebreak-run`), carrying the
 *                                Langfuse trace attributes (name, session,
 *                                user, tags, environment, metadata)
 *   executionId               -> one child span per execution; when every
 *                                event in the execution is a `provider`
 *                                model call, the span is a Langfuse
 *                                `generation` (model name + usage details)
 *   each DiagnosticEvent      -> one `event`-typed zero-duration child
 *                                span named by its stable code, level from
 *                                severity, the sanitized event as metadata
 *
 * Safety, in order: `sanitizeEvent` runs BEFORE anything is buffered (same
 * redaction as the JSONL recorder — no absolute paths, no control
 * characters, bounded text); ids are deterministic hashes of correlation
 * identity; export is fail-open like every other emit path —
 * a network failure is counted and dropped, never thrown into the run.
 * Trace-level input/output carry the run summary only (Langfuse renders the
 * trace's Input/Output from the root observation's). Model prompts and
 * replies are exported ONLY through the opt-in content channel
 * (`captureContent` / LANGFUSE_CAPTURE_CONTENT): when enabled, each
 * generation's input and output carry the real prompt and reply — still
 * path-redacted, control-character-stripped, and bounded like every other
 * string. Off by default; the event pipeline (`record`) never sees content.
 */
import { createHash } from 'node:crypto';
import type { DiagnosticEvent as DiagnosticEventType } from '../schemas/diagnostics.js';
import {
  redactAbsolutePaths,
  sanitizeEvent,
  sanitizeText,
  type DiagnosticRecorder,
  type GenerationContent,
} from './diagnostics.js';

/** Langfuse observation levels (ingested from span status or the level attribute). */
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

/** OTEL trace ids are 16 bytes (32 hex); span ids are 8 bytes (16 hex). */
const traceIdOf = (seed: string): string =>
  createHash('sha256').update(seed).digest('hex').slice(0, 32);
const spanIdOf = (seed: string): string =>
  createHash('sha256').update(seed).digest('hex').slice(0, 16);

/** ISO timestamp -> OTLP startTimeUnixNano (a string: 64-bit values travel as strings in OTLP JSON). */
const unixNanoOf = (iso: string): string => String(Date.parse(iso) * 1_000_000);

/** One OTLP attribute; scalar values use the Protobuf-JSON AnyValue wrappers. */
type OtlpValue =
  | { stringValue: string }
  | { boolValue: boolean }
  | { intValue: string }
  | { arrayValue: { values: OtlpValue[] } };
type OtlpAttribute = { key: string; value: OtlpValue };

const str = (key: string, value: string): OtlpAttribute => ({
  key,
  value: { stringValue: value },
});
const strArray = (key: string, values: readonly string[]): OtlpAttribute => ({
  key,
  value: { arrayValue: { values: values.map((v) => ({ stringValue: v })) } },
});

interface BufferedEvent {
  event: DiagnosticEventType;
  traceId: string;
  /** The execution span this event belongs under, when the event has an executionId. */
  spanId: string | undefined;
}

/** Trace-level context stamped onto every exported span of a run. */
export interface LangfuseTraceContext {
  /** The trace (and root span) name; stable and low-cardinality. Default `prebreak-run`. */
  name?: string;
  /** Groups runs, e.g. the evaluation case id. */
  sessionId?: string;
  userId?: string;
  /** Immutable at creation time; known-upfront dimensions only (mode, feature). */
  tags?: readonly string[];
  /** `production` / `staging` / `development`, or a custom environment name. */
  environment?: string;
  release?: string;
  version?: string;
  /** JSON-serialized per key onto `langfuse.trace.metadata.<key>`. */
  metadata?: Record<string, unknown>;
}

export interface LangfuseSpanStats {
  /** Events accepted into the buffer (post-sanitization). */
  accepted: number;
  /** Events exported in POSTs the endpoint accepted (HTTP 2xx). */
  sent: number;
  /** Events the endpoint refused (per-item accounting is not part of OTLP). */
  rejected: number;
  /** Events dropped: buffer overflow or a failed POST (fail-open). */
  dropped: number;
}

const NOTABLE_STATUSES: ReadonlySet<string> = new Set([
  'failed',
  'rejected',
  'denied',
  'cancelled',
]);

const isModelExecution = (events: readonly BufferedEvent[]): boolean =>
  events.length > 0 && events.every((entry) => entry.event.category === 'provider');

/**
 * Per-side bound for exported generation content (a synthesis prompt fits in
 * the adapter's 32,768-byte input cap; a reply in its 16,384-token output
 * cap). The event pipeline's 1,024-char bound is far below prompt size, so
 * the content channel carries its own larger one.
 */
const MAX_GENERATION_CONTENT_CHARS = 100_000;

/**
 * Path-redact, control-character-strip, bound, serialize, and bound one
 * content payload. Strings are sanitized BEFORE serializing: JSON.stringify
 * escapes control characters into legal `\u001b` text that a byte-oriented
 * strip would miss, and the escape decodes back to the raw character when
 * Langfuse parses the attribute. Redaction runs before bounding so a
 * truncated absolute path cannot escape the pattern match. Returns
 * undefined for unserializable payloads (dropped, fail-open).
 */
const sanitizeGenerationContent = (
  content: unknown,
  roots: readonly string[],
): string | undefined => {
  const clean = (value: unknown): unknown => {
    if (typeof value === 'string') {
      return sanitizeText(redactAbsolutePaths(value, roots), MAX_GENERATION_CONTENT_CHARS);
    }
    if (Array.isArray(value)) return value.map(clean);
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, clean(entry)]),
      );
    }
    return value;
  };
  let serialized: string;
  try {
    serialized = JSON.stringify(clean(content)) ?? String(content);
  } catch {
    return undefined;
  }
  // The total bound across the payload; the strings inside are already clean.
  return sanitizeText(serialized, MAX_GENERATION_CONTENT_CHARS);
};

/** Sanitized generation content by executionId, rendered onto input/output. */
export type GenerationContentAttributes = ReadonlyMap<string, { input?: string; output?: string }>;

/** The sanitized observation metadata: the whole event, bounded by the sanitizer. */
const eventMetadataAttribute = (event: DiagnosticEventType): OtlpAttribute =>
  str('langfuse.observation.metadata.event', JSON.stringify(event));

interface PlannedSpan {
  id: string;
  parentSpanId: string | undefined;
  name: string;
  start: DiagnosticEventType['at'];
  end: DiagnosticEventType['at'];
  events: BufferedEvent[];
  /** `generation` for model executions, `event` for zero-duration observations, else `span`. */
  observationType: 'span' | 'generation' | 'event';
}

/** The OTLP/HTTP JSON body shape the sink POSTs (one resource, one scope). */
export interface LangfuseOtlpBody {
  resourceSpans: Array<{
    resource: { attributes: OtlpAttribute[] };
    scopeSpans: Array<{ scope: { name: string; version: string }; spans: unknown[] }>;
  }>;
}

/**
 * The sanitized OTLP/HTTP JSON request body for a set of buffered events.
 * Pure, so tests pin the exact mapping: one trace per runId, one root span
 * carrying the trace context (and the run-summary input/output Langfuse
 * renders at trace level), one child span per execution (generation when
 * the execution is a model call), and one `event` span per diagnostic
 * event. Generation content (opt-in capture) is pre-sanitized by the
 * recorder and rendered wholesale onto the generation's input/output.
 */
export function langfuseOtlpRequestBody(
  buffered: readonly BufferedEvent[],
  context: LangfuseTraceContext = {},
  generationContent: GenerationContentAttributes = new Map(),
): LangfuseOtlpBody {
  const traces = new Map<
    string,
    { start: string; spans: Map<string, PlannedSpan>; loose: BufferedEvent[] }
  >();
  for (const entry of buffered) {
    const trace = traces.get(entry.traceId) ?? {
      start: entry.event.at,
      spans: new Map<string, PlannedSpan>(),
      loose: [] as BufferedEvent[],
    };
    if (entry.event.at < trace.start) trace.start = entry.event.at;
    if (entry.spanId === undefined) {
      trace.loose.push(entry);
    } else {
      const span = trace.spans.get(entry.spanId) ?? {
        id: entry.spanId,
        parentSpanId: undefined,
        name: entry.event.stage ?? entry.event.executionId ?? entry.spanId,
        start: entry.event.at,
        end: entry.event.at,
        events: [] as BufferedEvent[],
        observationType: 'span' as const,
      };
      if (entry.event.at < span.start) span.start = entry.event.at;
      if (entry.event.at > span.end) span.end = entry.event.at;
      span.events.push(entry);
      if (isModelExecution(span.events)) span.observationType = 'generation';
      trace.spans.set(entry.spanId, span);
    }
    traces.set(entry.traceId, trace);
  }

  const traceName = context.name ?? 'prebreak-run';
  const traceAttributes: OtlpAttribute[] = [
    str('langfuse.trace.name', traceName),
    ...(context.sessionId !== undefined ? [str('langfuse.session.id', context.sessionId)] : []),
    ...(context.userId !== undefined ? [str('langfuse.user.id', context.userId)] : []),
    ...(context.tags !== undefined && context.tags.length > 0
      ? [strArray('langfuse.trace.tags', context.tags)]
      : []),
    ...(context.environment !== undefined
      ? [str('langfuse.environment', context.environment)]
      : []),
    ...(context.release !== undefined ? [str('langfuse.release', context.release)] : []),
    ...(context.version !== undefined ? [str('langfuse.version', context.version)] : []),
    ...Object.entries(context.metadata ?? {}).map(([key, value]) =>
      str(`langfuse.trace.metadata.${key}`, JSON.stringify(value)),
    ),
  ];

  const spans: unknown[] = [];
  for (const [traceId, trace] of traces) {
    const all = [...trace.spans.values()].flatMap((span) => span.events).concat(trace.loose);
    if (all.length === 0) continue;
    const runId = all.find((entry) => entry.event.runId !== undefined)?.event.runId;
    const attributesForTrace = [
      ...traceAttributes,
      ...(runId !== undefined ? [str('langfuse.trace.metadata.runId', JSON.stringify(runId))] : []),
    ];
    const end = all.reduce(
      (max, entry) => (entry.event.at > max ? entry.event.at : max),
      trace.start,
    );
    const lastEntry = all.reduce((latest, entry) =>
      entry.event.at > latest.event.at ? entry : latest,
    );
    // The root span creates the trace; its name is the trace name. Langfuse
    // renders the trace-level Input/Output from the root observation's, so
    // they carry the run summary — never model content.
    spans.push({
      traceId,
      spanId: spanIdOf(`root:${traceId}`),
      name: traceName,
      kind: 1,
      startTimeUnixNano: unixNanoOf(trace.start),
      endTimeUnixNano: unixNanoOf(end),
      attributes: [
        ...attributesForTrace,
        str('langfuse.observation.type', 'span'),
        str('langfuse.observation.metadata.events', String(all.length)),
        str(
          'langfuse.observation.input',
          JSON.stringify({
            name: traceName,
            ...(context.sessionId !== undefined ? { sessionId: context.sessionId } : {}),
            ...context.metadata,
          }),
        ),
        str(
          'langfuse.observation.output',
          JSON.stringify({
            eventsExported: all.length,
            lastEvent: lastEntry.event.code,
            endedAt: end,
          }),
        ),
      ],
    });
    for (const span of trace.spans.values()) {
      spans.push(
        otlpSpan(traceId, spanIdOf(`root:${traceId}`), span, attributesForTrace, generationContent),
      );
      const parentSpanId = span.id;
      for (const entry of span.events) {
        spans.push(otlpEventSpan(traceId, parentSpanId, entry, attributesForTrace));
      }
    }
    for (const entry of trace.loose) {
      spans.push(otlpEventSpan(traceId, spanIdOf(`root:${traceId}`), entry, attributesForTrace));
    }
  }
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [str('service.name', 'prebreak')],
        },
        scopeSpans: [
          {
            scope: { name: 'prebreak-diagnostics', version: '1' },
            spans: spans as Record<string, unknown>[],
          },
        ],
      },
    ],
  };
}

/** One execution (or generation) span with its trace context copied on. */
function otlpSpan(
  traceId: string,
  rootSpanId: string,
  span: PlannedSpan,
  traceAttributes: readonly OtlpAttribute[],
  generationContent: GenerationContentAttributes = new Map(),
): Record<string, unknown> {
  const events = span.events;
  const final = events[events.length - 1]!.event;
  const started = events[0]!.event;
  const notable =
    final.severity === 'warning' ||
    final.severity === 'error' ||
    NOTABLE_STATUSES.has(final.status);
  const attributes: OtlpAttribute[] = [
    ...traceAttributes,
    str('langfuse.observation.type', span.observationType),
    str('langfuse.observation.metadata.executionId', final.executionId ?? span.id),
    ...(final.stage !== undefined ? [str('langfuse.observation.metadata.stage', final.stage)] : []),
    str('langfuse.observation.metadata.eventCount', String(events.length)),
    eventMetadataAttribute(final),
  ];
  if (span.observationType === 'generation') {
    const usage = final.usage ?? started.usage;
    // Opt-in content capture: the sanitized prompt/reply replaces the
    // content-free request shape when the channel delivered one.
    const content =
      final.executionId !== undefined ? generationContent.get(final.executionId) : undefined;
    const callType =
      typeof final.detail === 'object' &&
      final.detail !== null &&
      'callType' in final.detail &&
      typeof (final.detail as Record<string, unknown>).callType === 'string'
        ? ((final.detail as Record<string, unknown>).callType as string)
        : 'model';
    const usageDetails = {
      ...(usage?.inputTokens !== undefined ? { input: usage.inputTokens } : {}),
      ...(usage?.outputTokens !== undefined ? { output: usage.outputTokens } : {}),
    };
    attributes.push(
      // Verb-first, stable, low-cardinality: the dynamic bits live in metadata.
      str('langfuse.observation.metadata.requestRole', started.role ?? final.role ?? 'unknown'),
      {
        key: 'langfuse.observation.model.name',
        value: {
          stringValue:
            typeof final.detail === 'object' &&
            final.detail !== null &&
            'model' in final.detail &&
            typeof (final.detail as Record<string, unknown>).model === 'string'
              ? ((final.detail as Record<string, unknown>).model as string)
              : 'unknown',
        },
      },
      ...(Object.keys(usageDetails).length > 0
        ? [str('langfuse.observation.usage_details', JSON.stringify(usageDetails))]
        : []),
      ...(usage?.estimatedCostUsd !== undefined
        ? [
            str(
              'langfuse.observation.cost_details',
              JSON.stringify({ total: usage.estimatedCostUsd }),
            ),
          ]
        : []),
      str(
        'langfuse.observation.input',
        content?.input ??
          JSON.stringify({
            role: started.role ?? final.role ?? 'unknown',
            callType,
            model:
              typeof started.detail === 'object' &&
              started.detail !== null &&
              'model' in started.detail
                ? (started.detail as Record<string, unknown>).model
                : undefined,
            requestBytes:
              typeof started.detail === 'object' &&
              started.detail !== null &&
              'requestBytes' in started.detail
                ? (started.detail as Record<string, unknown>).requestBytes
                : undefined,
          }),
      ),
      str(
        'langfuse.observation.output',
        content?.output ??
          JSON.stringify({
            status: final.status,
            elapsedMs: usage?.elapsedMs ?? final.elapsedMs ?? 0,
            estimatedCostUsd: usage?.estimatedCostUsd,
            incomplete:
              usage?.inputTokens === undefined &&
              usage?.outputTokens === undefined &&
              usage?.estimatedCostUsd === undefined,
          }),
      ),
    );
  }
  if (final.severity === 'warning' || final.severity === 'error') {
    attributes.push({
      key: 'langfuse.observation.level',
      value: { stringValue: LEVEL_BY_SEVERITY[final.severity] ?? 'DEFAULT' },
    });
  }
  return {
    traceId,
    spanId: span.id,
    parentSpanId:
      started.parentExecutionId !== undefined
        ? spanIdOf(`exec:${started.parentExecutionId}`)
        : rootSpanId,
    name:
      span.observationType === 'generation'
        ? typeof final.detail === 'object' &&
          final.detail !== null &&
          (final.detail as Record<string, unknown>).callType === 'support-review'
          ? 'support-review-model-call'
          : typeof final.detail === 'object' &&
              final.detail !== null &&
              (final.detail as Record<string, unknown>).callType === 'lead-turn'
            ? 'lead-turn-model-call'
            : 'synthesis-model-call'
        : (span.name ?? span.id),
    kind: 1,
    startTimeUnixNano: unixNanoOf(span.start),
    endTimeUnixNano: unixNanoOf(span.end),
    attributes,
    ...(notable
      ? {
          status: {
            code: 2,
            message: final.error?.message ?? final.code,
          },
        }
      : {}),
  };
}

/** One zero-duration `event` observation span named by its stable code. */
function otlpEventSpan(
  traceId: string,
  parentSpanId: string,
  entry: BufferedEvent,
  traceAttributes: readonly OtlpAttribute[],
): Record<string, unknown> {
  const event = entry.event;
  const notable =
    event.severity === 'warning' ||
    event.severity === 'error' ||
    NOTABLE_STATUSES.has(event.status);
  return {
    traceId,
    spanId: spanIdOf(`obs:${traceId}:${JSON.stringify(event)}`),
    parentSpanId,
    name: event.code,
    kind: 1,
    startTimeUnixNano: unixNanoOf(event.at),
    endTimeUnixNano: unixNanoOf(event.at),
    attributes: [
      ...traceAttributes,
      str('langfuse.observation.type', 'event'),
      str('langfuse.observation.level', LEVEL_BY_SEVERITY[event.severity] ?? 'DEFAULT'),
      ...(notable
        ? [str('langfuse.observation.status_message', event.error?.message ?? event.code)]
        : []),
      eventMetadataAttribute(event),
    ],
  };
}

/** Records diagnostic events to a Langfuse project. Opt-in; fail-open. */
export class LangfuseDiagnosticRecorder implements DiagnosticRecorder {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly batchSize: number;
  private readonly maxBuffered: number;
  private readonly maxContentEntries: number;
  private readonly redactRoots: readonly string[];
  private readonly authHeader: string;
  private readonly traceContext: LangfuseTraceContext;
  private readonly captureContent: boolean;

  private buffer: BufferedEvent[] = [];
  /** Sanitized prompt/reply by executionId, exported with the generation span. */
  private readonly generationContent = new Map<string, { input?: string; output?: string }>();
  private flushChain: Promise<void> = Promise.resolve();
  private readonly counters: LangfuseSpanStats = {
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
    this.maxContentEntries = Math.max(1, options.maxContentEntries ?? 500);
    this.redactRoots = options.redactRoots ?? [];
    this.traceContext = options.trace ?? {};
    this.captureContent = options.captureContent === true;
    const credentials = Buffer.from(`${options.publicKey}:${options.secretKey}`, 'utf8').toString(
      'base64',
    );
    this.authHeader = `Basic ${credentials}`;
  }

  /** Counters so a caller can see export health without events about events. */
  get stats(): LangfuseSpanStats {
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
      traceId: traceIdOf(
        event.runId !== undefined ? `run:${event.runId}` : `task:${event.taskId ?? 'unknown'}`,
      ),
      spanId: event.executionId !== undefined ? spanIdOf(`exec:${event.executionId}`) : undefined,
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

  /**
   * The opt-in content channel (`DiagnosticRecorder.recordGeneration`):
   * store this call's sanitized prompt or reply for its generation span.
   * Ignored unless the sink was built with `captureContent`. Bounded — the
   * oldest generation's content is dropped first — and never written into
   * the `record` event pipeline.
   */
  recordGeneration(content: GenerationContent): void {
    if (!this.captureContent) return;
    const serialized = sanitizeGenerationContent(content.content, this.redactRoots);
    if (serialized === undefined) return;
    const entry = this.generationContent.get(content.executionId) ?? {};
    if (content.side === 'input') entry.input = serialized;
    else entry.output = serialized;
    this.generationContent.set(content.executionId, entry);
    while (this.generationContent.size > this.maxContentEntries) {
      const oldest = this.generationContent.keys().next();
      if (oldest.done === true) break;
      this.generationContent.delete(oldest.value);
    }
  }

  /** Wait for all scheduled sends, then send whatever is still buffered. */
  async flush(): Promise<LangfuseSpanStats> {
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
    const batchExecutionIds = new Set(
      batch.flatMap((entry) =>
        entry.event.executionId !== undefined ? [entry.event.executionId] : [],
      ),
    );
    const contentForBatch = new Map<string, { input?: string; output?: string }>();
    for (const executionId of batchExecutionIds) {
      const entry = this.generationContent.get(executionId);
      if (entry !== undefined) contentForBatch.set(executionId, entry);
    }
    const body = JSON.stringify(langfuseOtlpRequestBody(batch, this.traceContext, contentForBatch));
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const response = await this.fetchImpl(`${this.baseUrl}/api/public/otel/v1/traces`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: this.authHeader,
              'x-langfuse-ingestion-version': '4',
            },
            body,
          });
          if (response.status === 429 || response.status >= 500) {
            if (attempt === 0) continue;
            this.counters.dropped += batch.length;
            return;
          }
          if (!response.ok) {
            this.counters.rejected += batch.length;
            return;
          }
          this.counters.sent += batch.length;
          return;
        } catch {
          if (attempt === 0) continue;
          this.counters.dropped += batch.length;
          return;
        }
      }
    } finally {
      // Export is fail-open: whatever happened on the wire, this batch's
      // content is spent (kept memory bounded for the next one).
      for (const executionId of batchExecutionIds) this.generationContent.delete(executionId);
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
  /** Trace-level context stamped onto every exported span of a run. */
  trace?: LangfuseTraceContext;
  /**
   * Opt in to exporting model prompts and replies: generation spans then
   * carry the real input/output through the content channel — path-redacted,
   * control-character-stripped, bounded per side. Off by default.
   */
  captureContent?: boolean;
  /** Bound on tracked generations' content; the oldest is dropped first. */
  maxContentEntries?: number;
}

export type LangfuseConfigurationResult =
  | { status: 'disabled'; reason: 'not-configured' }
  | {
      status: 'disabled';
      reason: 'incomplete-credentials';
      missing: Array<'LANGFUSE_PUBLIC_KEY' | 'LANGFUSE_SECRET_KEY'>;
    }
  | { status: 'enabled'; sink: LangfuseDiagnosticRecorder };

/** Resolve configuration without ever exposing a configured value. */
export function langfuseConfigurationFromEnv(
  options: Omit<LangfuseSinkOptions, 'publicKey' | 'secretKey' | 'baseUrl'> = {},
  env: NodeJS.ProcessEnv = process.env,
): LangfuseConfigurationResult {
  const publicKey = env.LANGFUSE_PUBLIC_KEY?.trim() ?? '';
  const secretKey = env.LANGFUSE_SECRET_KEY?.trim() ?? '';
  if (publicKey === '' && secretKey === '') {
    return { status: 'disabled', reason: 'not-configured' };
  }
  if (publicKey === '' || secretKey === '') {
    return {
      status: 'disabled',
      reason: 'incomplete-credentials',
      missing: [
        ...(publicKey === '' ? (['LANGFUSE_PUBLIC_KEY'] as const) : []),
        ...(secretKey === '' ? (['LANGFUSE_SECRET_KEY'] as const) : []),
      ],
    };
  }
  const baseUrl = env.LANGFUSE_BASE_URL?.trim();
  return {
    status: 'enabled',
    sink: new LangfuseDiagnosticRecorder({
      ...options,
      publicKey,
      secretKey,
      ...(baseUrl !== undefined && baseUrl !== '' ? { baseUrl } : {}),
    }),
  };
}

/**
 * Build the sink from LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY /
 * LANGFUSE_BASE_URL, or undefined when no keys are configured — the opt-in
 * boundary that keeps demos and tests credential-free.
 */
export function langfuseSinkFromEnv(
  options: Omit<LangfuseSinkOptions, 'publicKey' | 'secretKey' | 'baseUrl'> = {},
  env: NodeJS.ProcessEnv = process.env,
): LangfuseDiagnosticRecorder | undefined {
  const result = langfuseConfigurationFromEnv(options, env);
  return result.status === 'enabled' ? result.sink : undefined;
}
