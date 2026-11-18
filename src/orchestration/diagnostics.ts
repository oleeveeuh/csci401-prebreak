/**
 * Diagnostic recording for orchestration runs (PB-048).
 *
 * This module is the ONLY place diagnostic events are built, sanitized, and
 * written. It owns three responsibilities the schemas cannot:
 *
 * 1. **Redaction and bounds.** Every string an event carries passes through
 *    `sanitizeText`: control characters are removed (no terminal or log
 *    injection through external error text), lengths are capped, and known
 *    absolute workspace roots are replaced with `<workspace>`. Thrown values
 *    are flattened to `name: message` — never stacks (stacks carry
 *    unrestricted paths), never raw objects, never provider bodies.
 * 2. **Error normalization.** The repository's typed errors (BudgetError,
 *    DelegationRejectedError, PermissionDeniedError, HarnessRuntimeError,
 *    ZodError, …) map to the shared `NormalizedError` contract with stable
 *    codes, retryability, preserved-work references, and a suggested action.
 * 3. **Bounded, append-only persistence.** Events go to
 *    `diagnostics/events.jsonl` as validated JSON lines, rotated by size.
 *    This is diagnostics, not audit: denial records stay in
 *    `audit/denials.jsonl` and are never rotated or sampled by anything
 *    here.
 *
 * Logging responsibility follows the repository's existing rule: the parent
 * orchestrator records; subagents return structured results through their
 * declared contracts and gain no filesystem or evidence-write privileges.
 * A recorder failure is diagnostics degrading, never the run failing: emit
 * paths catch recorder exceptions and keep the orchestration result
 * authoritative (see `safeRecord`).
 */
import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import {
  DIAGNOSTIC_EVENT_FORMAT_VERSION,
  DiagnosticEvent,
  NormalizedError,
  type ArtifactRef,
  type DiagnosticEvent as DiagnosticEventType,
  type DiagnosticSeverity,
  type NormalizedErrorCode,
  type NormalizedError as NormalizedErrorType,
} from '../schemas/diagnostics.js';
import { BudgetError } from './budget-controller.js';
import { DelegationRejectedError } from './delegation-guard.js';
import { PermissionDeniedError, HarnessRuntimeError } from '../harness/types.js';
import { describeError, readArtifactBytes } from './task-artifacts.js';

/** Where diagnostic events live, inside a stakeholder workspace. */
export const DIAGNOSTICS_DIR = 'diagnostics';
export const DIAGNOSTIC_EVENTS_FILE = 'diagnostics/events.jsonl';
const DIAGNOSTIC_EVENTS_PATTERN = /^diagnostics\/events(?:\.(\d+))?\.jsonl$/;

/** Bound for a single sanitized text field. */
export const MAX_DIAGNOSTIC_TEXT = 1024;
/** Bound for the serialized `detail` object of one event. */
export const MAX_DIAGNOSTIC_DETAIL_BYTES = 8192;
/** Default per-file cap for the events JSONL before rotation. */
export const DEFAULT_MAX_EVENTS_FILE_BYTES = 8 * 1024 * 1024;
/** Default number of rotated segments kept alongside the live file. */
export const DEFAULT_MAX_EVENTS_SEGMENTS = 3;

/**
 * Sanitize one piece of external text for a diagnostic field: flatten to a
 * string, strip control characters (including ANSI escapes and newlines
 * that would break one-line JSONL readability), and cap the length with an
 * explicit marker. Errors flatten to `name: message` (never a stack —
 * stacks carry unrestricted paths); other objects flatten through a
 * bounding JSON pass that never emits symbol/function/bigint contents.
 * Never throws.
 */
export function sanitizeText(value: unknown, maxLength = MAX_DIAGNOSTIC_TEXT): string {
  let flattened: string;
  if (typeof value === 'string') {
    flattened = value;
  } else if (value instanceof Error) {
    flattened = `${value.name}: ${value.message}`;
  } else if (value !== null && typeof value === 'object') {
    try {
      flattened = JSON.stringify(value, (_key, entry: unknown) =>
        typeof entry === 'bigint' || typeof entry === 'function' || typeof entry === 'symbol'
          ? '[unserializable]'
          : (entry as never),
      );
    } catch {
      flattened = '[unserializable value]';
    }
  } else {
    flattened = String(value);
  }
  // Matching control characters is the sanitizer's whole job; the rule's
  // concern (user-supplied regexes) does not apply to this fixed pattern.
  // eslint-disable-next-line no-control-regex
  const clean = flattened.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
  if (clean.length <= maxLength) return clean;
  return `${clean.slice(0, Math.max(0, maxLength - 12))} [truncated]`;
}

/** A drive-letter (`C:\`, `C:/`) or UNC (`\\server\share`) path. */
const WINDOWS_ABSOLUTE_PATH = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/;

/**
 * Matches an absolute Windows path in text however its separators are
 * spelled: either slash, or a backslash doubled by JSON escaping. Windows
 * paths are case-insensitive, so the match is too. Null for any other path.
 */
function windowsPathPattern(path: string, flags: string): RegExp | null {
  if (!WINDOWS_ABSOLUTE_PATH.test(path)) return null;
  const body = path
    .split(/[\\/]+/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('[\\\\/]+');
  return new RegExp(body, `i${flags}`);
}

/** True when `text` contains `path`; a Windows path in any separator spelling. */
export function containsPath(text: string, path: string): boolean {
  return windowsPathPattern(path, '')?.test(text) ?? text.includes(path);
}

/**
 * Replace known absolute roots with `<workspace>` in sanitized text, so no
 * event leaks the host's filesystem layout. Longest root wins; a root that
 * is not absolute is ignored (relative paths are workspace-scoped and fine).
 * A Windows root carries the user's name, so it is matched in any separator
 * spelling.
 */
export function redactAbsolutePaths(text: string, roots: readonly string[]): string {
  let result = text;
  for (const root of [...roots].sort((a, b) => b.length - a.length)) {
    if (root.length === 0) continue;
    const windows = windowsPathPattern(root, 'g');
    if (windows !== null) result = result.replace(windows, '<workspace>');
    else if (root.startsWith('/')) result = result.split(root).join('<workspace>');
  }
  return result;
}

/** Full sanitize pass: length, control characters, and absolute-path redaction. */
export function sanitizeWithRoots(value: unknown, roots: readonly string[]): string {
  return redactAbsolutePaths(sanitizeText(value), roots);
}

/** The error classes whose codes the classifier knows. */
type CauseCode = { code: NormalizedErrorCode; message: string } | undefined;

/** Map one thrown value to its stable code and sanitized message, when known. */
export function classifyCause(cause: unknown): CauseCode {
  if (cause instanceof BudgetError) {
    return {
      code: cause.kind === 'budget-exceeded' ? 'budget-exhausted' : 'config-error',
      message: cause.message,
    };
  }
  if (cause instanceof DelegationRejectedError) {
    return { code: 'delegation-violated', message: cause.message };
  }
  if (cause instanceof PermissionDeniedError) {
    return { code: 'permission-denied', message: cause.message };
  }
  if (cause instanceof HarnessRuntimeError) {
    const code: NormalizedErrorCode =
      cause.kind === 'credential-missing'
        ? 'credential-missing'
        : cause.kind === 'budget-exceeded'
          ? 'budget-exhausted'
          : cause.kind === 'validation-failed'
            ? 'schema-validation-failed'
            : cause.kind === 'workspace-error'
              ? 'workspace-invalid'
              : cause.kind === 'permission-denied'
                ? 'permission-denied'
                : cause.kind === 'internal-error'
                  ? 'internal-error'
                  : // harness-unavailable, subagent-failed: the provider/harness boundary.
                    'provider-failure';
    return { code, message: cause.message };
  }
  if (cause instanceof z.ZodError) {
    return {
      code: 'schema-validation-failed',
      message: cause.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; '),
    };
  }
  return undefined;
}

/** Whether a failure of this code may succeed on a retry of the same operation. */
const RETRYABLE_BY_CODE: Readonly<Record<NormalizedErrorCode, boolean>> = {
  'config-error': false,
  'permission-denied': false,
  'scope-violation': false,
  'delegation-violated': false,
  'budget-exhausted': false,
  timeout: true,
  cancelled: true,
  'provider-failure': true,
  'credential-missing': false,
  'tool-failure': true,
  'source-access-failure': true,
  'malformed-response': true,
  'schema-validation-failed': true,
  'identity-mismatch': false,
  'stale-artifact': false,
  'publication-failed': true,
  'checkpoint-failed': true,
  'evidence-store-failed': true,
  'verification-failed': true,
  'review-gate-failed': false,
  'contract-invalid': false,
  'workspace-invalid': false,
  'unsupported-operation': false,
  'internal-error': false,
};

/** The default recommended next action per code (overridable per call). */
const SUGGESTED_ACTION_BY_CODE: Readonly<Record<NormalizedErrorCode, string>> = {
  'config-error': 'fix the configuration or options and start over',
  'permission-denied': 'check the role policy; the denial is recorded in audit/denials.jsonl',
  'scope-violation': 'narrow the work to the requested scope',
  'delegation-violated': 'review the delegation rules in docs/delegation-depth.md',
  'budget-exhausted':
    'resume from the last checkpoint, or raise limits explicitly and record the raise',
  timeout: 'retry the operation; a longer time limit needs an explicit caller decision',
  cancelled: 'resume from the last checkpoint; nothing needs undoing',
  'provider-failure': 'retry the operation; check provider status if it repeats',
  'credential-missing': 'supply credentials; no retry can succeed without them',
  'tool-failure': 'retry the operation; check the tool implementation if it repeats',
  'source-access-failure': 'retry later or record the source as unavailable',
  'malformed-response':
    'retry the delegation once; a repeat failure means the prompt or schema is wrong',
  'schema-validation-failed': 'retry the delegation once; inspect the reply contract if it repeats',
  'identity-mismatch': 'do not adopt the mismatched record; rebuild it from its inputs',
  'stale-artifact': 're-run the producing stage; the artifact no longer binds its inputs',
  'publication-failed':
    'retry publication; earlier artifacts are untouched (publication is atomic)',
  'checkpoint-failed':
    'do not claim resumability from this checkpoint; earlier checkpoints are intact',
  'evidence-store-failed': 'retry the append; the store is append-only and unchanged on failure',
  'verification-failed': 're-run claim verification over the current evidence state',
  'review-gate-failed': 'follow the review verdict: redo the named work or escalate',
  'contract-invalid': 'fix the prepared findings; the contract gate named the violations',
  'workspace-invalid': 'inspect the workspace; repair or re-initialize it',
  'unsupported-operation': 'use the supported path documented for this stage',
  'internal-error': 'report the failure; check the preserved artifacts before retrying',
};

export interface NormalizeFailureInput {
  /** Stable code; classified from `cause` when omitted. */
  code?: NormalizedErrorCode;
  /** The thrown value or raw text behind the failure. */
  cause: unknown;
  stage: string;
  operation?: string;
  retryable?: boolean;
  partialWorkPreserved?: boolean;
  references?: readonly ArtifactRef[];
  checkpoint?: ArtifactRef;
  assignmentId?: string;
  fieldId?: string;
  /** Extra cause-chain links beyond the primary cause, deepest last. */
  causeChain?: readonly NormalizedErrorCauseInput[];
  suggestedAction?: string;
  /** Absolute paths to redact from the message. */
  redactRoots?: readonly string[];
}

type NormalizedErrorCauseInput = { code: NormalizedErrorCode; message: unknown };

/**
 * Build a `NormalizedError` from a thrown value. The message is sanitized
 * and bounded; the code, retryability, and suggested action come from the
 * classifier when the caller does not supply them. Nothing throws.
 */
export function normalizeFailure(input: NormalizeFailureInput): NormalizedErrorType {
  const sanitize = (value: unknown): string =>
    input.redactRoots === undefined
      ? sanitizeText(value)
      : sanitizeWithRoots(value, input.redactRoots);
  const classified = classifyCause(input.cause);
  const code = input.code ?? classified?.code ?? 'internal-error';
  const primaryMessage = sanitize(classified?.message ?? input.cause);
  // The primary message always carries the cause text; the chain is for
  // caller-supplied deeper links only (each sanitized and bounded).
  const causeChain = (input.causeChain ?? []).slice(0, 2).map((link) => ({
    code: link.code,
    message: sanitize(link.message),
  }));
  return NormalizedError.parse({
    code,
    message: primaryMessage.length > 0 ? primaryMessage : sanitize(describeError(input.cause)),
    stage: input.stage,
    ...(input.operation !== undefined ? { operation: input.operation } : {}),
    retryable: input.retryable ?? RETRYABLE_BY_CODE[code],
    partialWorkPreserved: input.partialWorkPreserved ?? false,
    ...(input.references !== undefined && input.references.length > 0
      ? { references: input.references.slice(0, 8) }
      : {}),
    ...(input.checkpoint !== undefined ? { checkpoint: input.checkpoint } : {}),
    ...(input.assignmentId !== undefined ? { assignmentId: input.assignmentId } : {}),
    ...(input.fieldId !== undefined ? { fieldId: input.fieldId } : {}),
    causeChain: causeChain.slice(0, 3),
    suggestedAction:
      input.suggestedAction !== undefined
        ? sanitize(input.suggestedAction)
        : SUGGESTED_ACTION_BY_CODE[code],
  });
}

/**
 * One side of one model call's content, for `DiagnosticRecorder.recordGeneration`.
 * The regular event channel stays content-free by contract (`sanitizeEvent`
 * bounds every string at MAX_DIAGNOSTIC_TEXT, far below prompt size), so
 * prompts and replies travel only here — the channel a sink implements when
 * its operator explicitly opted in to exporting model content, and no other
 * recorder sees. Implementations apply their own bounds and redaction
 * before any export; delivery is best-effort and never affects the run.
 */
export interface GenerationContent {
  /** Correlates with the `executionId` of the call's diagnostic events. */
  executionId: string;
  /** Which side of the call this payload carries. */
  side: 'input' | 'output';
  /** A JSON-serializable prompt (input) or reply/failure summary (output). */
  content: unknown;
}

/** Receives one validated diagnostic event. Implementations must not drop audit-grade events. */
export interface DiagnosticRecorder {
  record(event: DiagnosticEventType): void;
  /**
   * The opt-in content channel. Optional: recorders without it simply never
   * capture model prompts or replies, and every caller must treat delivery
   * as best-effort (a throwing implementation is ignored, not propagated).
   */
  recordGeneration?(content: GenerationContent): void;
}

/** Keeps every event in memory, in order. The test/demo recorder. */
export class InMemoryDiagnosticRecorder implements DiagnosticRecorder {
  private readonly events: DiagnosticEventType[] = [];

  record(event: DiagnosticEventType): void {
    this.events.push(event);
  }

  /** Everything recorded so far, in order. */
  get all(): readonly DiagnosticEventType[] {
    return this.events;
  }
}

export interface JsonlDiagnosticRecorderOptions {
  /** Rotate the live file once appending the next line would exceed this. */
  maxFileBytes?: number;
  /** How many rotated segments (events.1.jsonl, …) to keep. */
  maxSegments?: number;
  /** Absolute paths replaced with `<workspace>` in every string field. */
  redactRoots?: readonly string[];
  /**
   * Drop events below this severity — EXCEPT failures, refusals, denials,
   * limits, and checkpoints, which are never suppressed by sampling (the
   * suppression rule is for repetitive low-value diagnostics only).
   */
  minSeverity?: DiagnosticSeverity;
}

/** Severity rank used by the suppression floor. */
const SEVERITY_RANK: Record<DiagnosticSeverity, number> = {
  debug: 0,
  info: 1,
  warning: 2,
  error: 3,
};

/** Statuses that survive suppression regardless of severity. */
const UNSUPPRESSABLE_STATUSES: ReadonlySet<string> = new Set([
  'failed',
  'rejected',
  'denied',
  'refused',
  'limited',
  'cancelled',
  'checkpointed',
]);

/**
 * Append one JSON line per event to `diagnostics/events.jsonl`, rotating
 * whole segments by size. Every event is schema-validated and sanitized
 * before touching the filesystem; I/O errors propagate to the caller (emit
 * paths decide fail-open vs fail-closed — diagnostics themselves fail open,
 * denials fail closed).
 */
export class JsonlFileDiagnosticRecorder implements DiagnosticRecorder {
  private readonly maxFileBytes: number;
  private readonly maxSegments: number;
  private readonly redactRoots: readonly string[];
  private readonly minSeverity: DiagnosticSeverity | undefined;

  constructor(
    private readonly filePath: string,
    options: JsonlDiagnosticRecorderOptions = {},
  ) {
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_EVENTS_FILE_BYTES;
    this.maxSegments = Math.max(1, options.maxSegments ?? DEFAULT_MAX_EVENTS_SEGMENTS);
    this.redactRoots = options.redactRoots ?? [];
    this.minSeverity = options.minSeverity;
  }

  record(event: DiagnosticEventType): void {
    if (
      this.minSeverity !== undefined &&
      SEVERITY_RANK[event.severity] < SEVERITY_RANK[this.minSeverity] &&
      !UNSUPPRESSABLE_STATUSES.has(event.status)
    ) {
      return;
    }
    const sanitized = sanitizeEvent(event, { redactRoots: this.redactRoots });
    const line = `${JSON.stringify(DiagnosticEvent.parse(sanitized))}\n`;
    mkdirSync(dirname(this.filePath), { recursive: true });
    if (
      existsSync(this.filePath) &&
      statSync(this.filePath).size + line.length > this.maxFileBytes
    ) {
      this.rotate();
    }
    appendFileSync(this.filePath, line, { flag: 'a' });
  }

  /** Shift events.(n-1) → events.n, …, events.jsonl → events.1.jsonl. */
  private rotate(): void {
    const oldest = join(dirname(this.filePath), `events.${this.maxSegments}.jsonl`);
    if (existsSync(oldest)) {
      // Dropping the oldest diagnostic segment is bounded by maxSegments;
      // audit records never pass through here.
      rmSync(oldest);
    }
    for (let index = this.maxSegments - 1; index >= 1; index -= 1) {
      const from = join(dirname(this.filePath), `events.${index}.jsonl`);
      if (existsSync(from))
        renameSync(from, join(dirname(this.filePath), `events.${index + 1}.jsonl`));
    }
    renameSync(this.filePath, join(dirname(this.filePath), 'events.1.jsonl'));
  }
}

/** True when a relative path is one of this module's event files. */
export function isDiagnosticEventsPath(relativePath: string): boolean {
  return DIAGNOSTIC_EVENTS_PATTERN.test(relativePath);
}

export interface SanitizeEventOptions {
  redactRoots?: readonly string[];
}

/** The JSON value type a DiagnosticEvent's detail record carries. */
type DetailValue = NonNullable<DiagnosticEventType['detail']>[string];

/**
 * Sanitize every string an event carries: control characters stripped,
 * absolute roots redacted, `detail` bounded per value and in total. Returns
 * a value that passes `DiagnosticEvent` — or, when `detail` cannot fit the
 * bound, one whose detail says it was truncated. Never throws.
 */
export function sanitizeEvent(
  event: DiagnosticEventType,
  options: SanitizeEventOptions = {},
): DiagnosticEventType {
  const roots = options.redactRoots ?? [];
  const cleanString = (value: string): string =>
    roots.length === 0 ? sanitizeText(value) : sanitizeWithRoots(value, roots);
  const cleanJson = (value: unknown): DetailValue => {
    if (typeof value === 'string') return cleanString(value);
    if (Array.isArray(value)) return value.map(cleanJson);
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [key, cleanJson(entry)]),
      );
    }
    return value as DetailValue;
  };
  const detail =
    event.detail === undefined
      ? undefined
      : (() => {
          const cleaned: Record<string, DetailValue> = Object.fromEntries(
            Object.entries(event.detail).map(([key, value]) => [key, cleanJson(value)]),
          );
          if (JSON.stringify(cleaned).length <= MAX_DIAGNOSTIC_DETAIL_BYTES) return cleaned;
          return { truncated: true, reason: 'detail exceeded the diagnostic byte bound' };
        })();
  const cleaned: DiagnosticEventType = {
    ...event,
    ...(event.executionId !== undefined ? { executionId: cleanString(event.executionId) } : {}),
    ...(event.parentExecutionId !== undefined
      ? { parentExecutionId: cleanString(event.parentExecutionId) }
      : {}),
    ...(event.taskId !== undefined ? { taskId: cleanString(event.taskId) } : {}),
    ...(event.runId !== undefined ? { runId: cleanString(event.runId) } : {}),
    ...(event.stage !== undefined ? { stage: cleanString(event.stage) } : {}),
    ...(event.operation !== undefined ? { operation: cleanString(event.operation) } : {}),
    ...(event.role !== undefined ? { role: cleanString(event.role) } : {}),
    ...(event.tool !== undefined ? { tool: cleanString(event.tool) } : {}),
    ...(event.sessionId !== undefined ? { sessionId: cleanString(event.sessionId) } : {}),
    ...(event.artifact !== undefined
      ? { artifact: { ...event.artifact, path: cleanString(event.artifact.path) } }
      : {}),
    ...(event.checkpoint !== undefined
      ? { checkpoint: { ...event.checkpoint, path: cleanString(event.checkpoint.path) } }
      : {}),
    ...(event.error !== undefined
      ? {
          error: {
            ...event.error,
            message: cleanString(event.error.message),
            stage: cleanString(event.error.stage),
            ...(event.error.operation !== undefined
              ? { operation: cleanString(event.error.operation) }
              : {}),
            suggestedAction: cleanString(event.error.suggestedAction),
            causeChain: event.error.causeChain.map((link) => ({
              code: link.code,
              message: cleanString(link.message),
            })),
          },
        }
      : {}),
    ...(detail !== undefined ? { detail } : {}),
  };
  return DiagnosticEvent.parse(cleaned);
}

/** Record through a recorder, reporting whether it worked. Diagnostics fail open. */
export function safeRecord(recorder: DiagnosticRecorder, event: DiagnosticEventType): boolean {
  try {
    recorder.record(event);
    return true;
  } catch {
    // A diagnostics failure must never mask the orchestration result.
    return false;
  }
}

/**
 * Fan one event out to several recorders (e.g. the local JSONL file plus an
 * optional Langfuse export). Each sink fails independently and open: one
 * broken recorder never affects another, and none affects the run.
 */
export class CompositeDiagnosticRecorder implements DiagnosticRecorder {
  private readonly sinks: readonly DiagnosticRecorder[];

  constructor(sinks: readonly DiagnosticRecorder[]) {
    this.sinks = sinks.filter((sink) => sink !== undefined);
  }

  record(event: DiagnosticEventType): void {
    for (const sink of this.sinks) safeRecord(sink, event);
  }
}

/** Fixed fields every event from one emitter carries. */
export interface DiagnosticEmitterBase {
  taskId?: string;
  runId?: string;
  stage: string;
  redactRoots: readonly string[];
}

export type DiagnosticEmit = (
  event: Omit<EmitEventInput, 'redactRoots' | 'stage' | 'taskId' | 'runId'>,
) => void;

/**
 * Build the small emit function a stage uses: fixed correlation fields
 * (task, run, stage) plus the redaction roots, so call sites pass only what
 * varies. When the recorder is undefined the emitter still works — events
 * are simply not recorded anywhere.
 */
export function makeDiagnosticEmitter(
  recorder: DiagnosticRecorder | undefined,
  base: DiagnosticEmitterBase,
  now: () => Date = () => new Date(),
): DiagnosticEmit {
  return (event) => {
    emitEvent(
      recorder,
      {
        ...event,
        stage: base.stage,
        ...(base.taskId !== undefined ? { taskId: base.taskId } : {}),
        ...(base.runId !== undefined ? { runId: base.runId } : {}),
        redactRoots: base.redactRoots,
      },
      now,
    );
  };
}

export interface EmitEventInput extends Omit<DiagnosticEventType, 'formatVersion' | 'at'> {
  /** Absolute paths redacted from every string field. */
  redactRoots?: readonly string[];
}

/**
 * Build, sanitize, validate, and record one event. The `now` clock and the
 * recorder are the caller's; when the recorder is undefined nothing is
 * recorded (a stage without diagnostics configured runs silently).
 */
export function emitEvent(
  recorder: DiagnosticRecorder | undefined,
  input: EmitEventInput,
  now: () => Date = () => new Date(),
): boolean {
  if (recorder === undefined) return true;
  const { redactRoots, ...event } = input;
  return safeRecord(
    recorder,
    sanitizeEvent(
      {
        formatVersion: DIAGNOSTIC_EVENT_FORMAT_VERSION,
        at: now().toISOString(),
        ...event,
      } satisfies DiagnosticEventType,
      { redactRoots: redactRoots ?? [] },
    ),
  );
}

/** Read a saved events file back, validating every line (verified-reader rule). */
export function readDiagnosticEvents(root: string, relativePath: string): DiagnosticEventType[] {
  const bytes = readArtifactBytes(root, relativePath).toString('utf8');
  const events: DiagnosticEventType[] = [];
  for (const [index, line] of bytes.split('\n').entries()) {
    if (line.trim().length === 0) continue;
    const parsed = DiagnosticEvent.safeParse(JSON.parse(line) as unknown);
    if (!parsed.success) {
      throw new Error(
        `diagnostic event line ${index + 1} is not a valid diagnostic-event-1 record: ` +
          parsed.error.issues
            .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
            .join('; '),
      );
    }
    events.push(parsed.data);
  }
  return events;
}

/** Aggregated outcome counts of one trace. */
export type TraceStatusCounts = Record<string, number>;

export interface TraceFailure {
  code: string;
  executionId: string | undefined;
  stage: string | undefined;
  severity: string;
  retryable: boolean | undefined;
  suggestedAction: string | undefined;
  error: NormalizedErrorType | undefined;
}

export interface TraceSummary {
  total: number;
  byStatus: TraceStatusCounts;
  byCategory: TraceStatusCounts;
  failures: TraceFailure[];
  checkpoints: ArtifactRef[];
  /** At least one event could not be recorded (diagnostics degraded, run unaffected). */
  degraded: boolean;
  /** The failed stage's recovery action, when any failure was recorded. */
  recoveryAction: string | undefined;
}

/**
 * Summarize a trace: what ran, what failed, which checkpoints exist, and
 * what the recommended next action is. Ordering follows event order, which
 * follows emission order; correlation is by executionId, never by timestamp.
 */
export function summarizeTrace(events: readonly DiagnosticEventType[]): TraceSummary {
  const byStatus: TraceStatusCounts = {};
  const byCategory: TraceStatusCounts = {};
  const failures: TraceFailure[] = [];
  const checkpoints: ArtifactRef[] = [];
  for (const event of events) {
    byStatus[event.status] = (byStatus[event.status] ?? 0) + 1;
    byCategory[event.category] = (byCategory[event.category] ?? 0) + 1;
    if (event.checkpoint !== undefined) checkpoints.push(event.checkpoint);
    if (event.status === 'failed' || event.status === 'rejected' || event.status === 'denied') {
      failures.push({
        code: event.error?.code ?? event.code,
        executionId: event.executionId,
        stage: event.stage ?? event.error?.stage,
        severity: event.severity,
        retryable: event.error?.retryable,
        suggestedAction: event.error?.suggestedAction,
        error: event.error,
      });
    }
  }
  const lastFailure = failures[failures.length - 1];
  return {
    total: events.length,
    byStatus,
    byCategory,
    failures,
    checkpoints,
    degraded: events.some((event) => event.code === 'diagnostics.recorder-degraded'),
    recoveryAction: lastFailure?.suggestedAction,
  };
}
