/**
 * Diagnostic events and normalized errors: the shared observability contract
 * for orchestration runs (PB-048).
 *
 * Three record kinds stay separate by design:
 *
 * - **Diagnostic events** (this schema, one JSON line in
 *   `diagnostics/events.jsonl`) are operational information: what ran, what
 *   failed, where, and what should happen next. They are never evidence and
 *   never reconstruct research state.
 * - **Audit records** stay where they are today: denial records in
 *   `audit/denials.jsonl`, delegation rejections and retries in
 *   `plan/lead-plan.json`, entitlement audits under `audit/`. They are
 *   policy-relevant and immutable; nothing here replaces or rewrites them.
 * - **Domain artifacts** (packets, evidence transactions, verification
 *   records, released responses) keep their own contracts. No field on this
 *   schema may stand in for one.
 *
 * Determinism rule (the repository's own): wall-clock timestamps and usage
 * measurements appear on events because events are diagnostics — they never
 * enter content-addressed domain artifacts.
 *
 * Redaction rule (mirrors the denial-record policy): events carry IDs,
 * hashes, byte counts, statuses, tool names, and bounded messages. They
 * never carry credentials, credential-bearing URLs or headers, environment
 * values, absolute filesystem paths, full prompts or model responses,
 * private chain-of-thought, or unsanitized thrown objects. The recorder in
 * src/orchestration/diagnostics.ts enforces the bounds; this schema is the
 * shape those bounds produce.
 *
 * The format follows the one existing precedent, PB-043's evaluation
 * `events.jsonl` (`RunEvent` in src/schemas/evaluation-run.ts): one JSON
 * line per event, kebab-case names, strict objects, `detail` as a record of
 * JSON values.
 */
import { z } from 'zod';
import { Id, IsoDate } from './project-input.js';

export const DIAGNOSTIC_EVENT_FORMAT_VERSION = 'diagnostic-event-1';
export type DiagnosticEventFormatVersion = typeof DIAGNOSTIC_EVENT_FORMAT_VERSION;

/** How urgent an event is. `debug` is sampled first under pressure. */
export const DIAGNOSTIC_SEVERITIES = ['debug', 'info', 'warning', 'error'] as const;
export const DiagnosticSeverity = z.enum(DIAGNOSTIC_SEVERITIES);
export type DiagnosticSeverity = z.infer<typeof DiagnosticSeverity>;

/** What part of the pipeline the event came from. */
export const DIAGNOSTIC_CATEGORIES = [
  'lifecycle',
  'delegation',
  'budget',
  'permission',
  'tool',
  'validation',
  'artifact',
  'evidence',
  'verification',
  'review',
  'release',
  'checkpoint',
  'retry',
  'resume',
  'provider',
] as const;
export const DiagnosticCategory = z.enum(DIAGNOSTIC_CATEGORIES);
export type DiagnosticCategory = z.infer<typeof DiagnosticCategory>;

/** What happened at the reported boundary. */
export const DIAGNOSTIC_STATUSES = [
  'started',
  'completed',
  'limited',
  'failed',
  'cancelled',
  'checkpointed',
  'resumed',
  'denied',
  'refused',
  'rejected',
  'published',
] as const;
export const DiagnosticStatus = z.enum(DIAGNOSTIC_STATUSES);
export type DiagnosticStatus = z.infer<typeof DiagnosticStatus>;

/**
 * Stable machine-readable error codes. The list is deliberately closed so
 * callers can react to specific causes; a code's meaning is documented in
 * docs/diagnostics.md's troubleshooting table. Human-readable messages may
 * supplement a code but never replace it.
 */
export const NORMALIZED_ERROR_CODES = [
  /** Configuration or caller options are unusable. */
  'config-error',
  /** A permission check refused the action (see also audit/denials.jsonl). */
  'permission-denied',
  /** The work was outside the assignment's or request's declared scope. */
  'scope-violation',
  /** A delegation rule (PB-017) was broken or a launch was refused by the guard. */
  'delegation-violated',
  /** A hard budget limit stopped or refused the work. */
  'budget-exhausted',
  /** The work exceeded its wall-clock bound. */
  'timeout',
  /** The work was cancelled before it completed. */
  'cancelled',
  /** The model provider or harness runtime failed (transport, 429, 5xx, crash). */
  'provider-failure',
  /** Credentials are missing or were refused (401/403). */
  'credential-missing',
  /** A tool call failed after it was allowed. */
  'tool-failure',
  /** An external source or network resource could not be reached. */
  'source-access-failure',
  /** A model reply was not the expected structure (not JSON, wrong shape). */
  'malformed-response',
  /** A value failed its schema validation. */
  'schema-validation-failed',
  /** An identity or hash binding did not hold (echoed hash, request baseline, batch id). */
  'identity-mismatch',
  /** A persisted artifact is stale relative to the state it must bind to. */
  'stale-artifact',
  /** An artifact could not be published atomically. */
  'publication-failed',
  /** A checkpoint could not be validated or persisted. */
  'checkpoint-failed',
  /** The PB-021 evidence store refused or failed a transaction. */
  'evidence-store-failed',
  /** The PB-038 verification stage failed or its record does not bind. */
  'verification-failed',
  /** The PB-041/PB-042 review boundary refused the release. */
  'review-gate-failed',
  /** The PB-019 output contract rejected the candidate. */
  'contract-invalid',
  /** The workspace is missing, mismatched, or inconsistent. */
  'workspace-invalid',
  /** The operation is not supported on this path or configuration. */
  'unsupported-operation',
  /** Anything else: an unexpected internal failure. */
  'internal-error',
] as const;
export const NormalizedErrorCode = z.enum(NORMALIZED_ERROR_CODES);
export type NormalizedErrorCode = (typeof NORMALIZED_ERROR_CODES)[number];

/** One link in a sanitized cause chain. */
export const NormalizedErrorCause = z.strictObject({
  code: NormalizedErrorCode,
  /** Bounded, sanitized text; never a raw thrown object. */
  message: z.string().max(1024),
});
export type NormalizedErrorCause = z.infer<typeof NormalizedErrorCause>;

/** A reference to a workspace artifact named by an error or event. */
export const ArtifactRef = z.strictObject({
  /** Workspace-relative POSIX path (never absolute). */
  path: z
    .string()
    .regex(/^[^~\\/][^\\]*$/, 'must be a workspace-relative path without backslashes or ~'),
  /** Content hash when known; never fabricated. */
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
export type ArtifactRef = z.infer<typeof ArtifactRef>;

/**
 * `normalized-error-1`: one failure, normalized at a boundary. Carries what
 * happened, whether it is safe to retry, whether earlier work survived, and
 * what to do next — enough to debug without exposing sensitive data.
 */
export const NormalizedError = z.strictObject({
  code: NormalizedErrorCode,
  /** Bounded, sanitized summary (control characters removed, length-capped). */
  message: z.string().min(1).max(1024),
  /** The orchestration stage that failed, e.g. "lead-step", "release-gate". */
  stage: z.string().trim().min(1).max(64),
  /** The specific operation within the stage, when known. */
  operation: z.string().trim().min(1).max(128).optional(),
  /** True when retrying the same operation may succeed. */
  retryable: z.boolean(),
  /** True when earlier completed work is preserved (checkpoints, artifacts). */
  partialWorkPreserved: z.boolean(),
  /** Artifacts that hold the preserved work, when there are any. */
  references: z.array(ArtifactRef).max(8).default([]),
  /** The checkpoint to resume from, when one was preserved. */
  checkpoint: ArtifactRef.optional(),
  /** The assignment or field the error belongs to, when known. */
  assignmentId: z.string().trim().min(1).max(256).optional(),
  fieldId: Id.optional(),
  /** Bounded sanitized cause chain (deepest last, at most three links). */
  causeChain: z.array(NormalizedErrorCause).max(3).default([]),
  /** The recommended next action, as bounded text. */
  suggestedAction: z.string().max(512),
});
export type NormalizedError = z.infer<typeof NormalizedError>;

/** Usage as measured at one boundary. Token counts are absent when unreported. */
export const DiagnosticUsage = z.strictObject({
  toolCalls: z.number().int().nonnegative(),
  elapsedMs: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  estimatedCostUsd: z.number().nonnegative().optional(),
});
export type DiagnosticUsage = z.infer<typeof DiagnosticUsage>;

/**
 * Stable event codes follow `<area>.<subject>.<outcome>` in kebab-case —
 * the area prefixes and every code emitted today are cataloged in
 * DIAGNOSTIC_EVENT_CODES and docs/diagnostics.md. The regex admits new
 * codes without a schema change; the catalog test pins the ones this
 * repository actually emits.
 */
const DIAGNOSTIC_EVENT_CODE = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/;

/** Budget state at emit time, per consumable limit. Keys are BudgetLimitName values. */
const BudgetRemainingState = z.record(z.string(), z.number().nonnegative());

/**
 * `diagnostic-event-1`: one line of `diagnostics/events.jsonl`. Fields a
 * stage cannot honestly know are simply absent — missing is meaningful, and
 * nothing is fabricated. Every child execution carries parentExecutionId;
 * parallel children have distinct executionIds derived from assignment
 * identity or input index, never from timestamps.
 */
export const DiagnosticEvent = z.strictObject({
  formatVersion: z.literal(DIAGNOSTIC_EVENT_FORMAT_VERSION),
  /** Wall-clock emit time; diagnostics only, never an artifact identity input. */
  at: IsoDate,
  severity: DiagnosticSeverity,
  category: DiagnosticCategory,
  /** Stable dotted code, e.g. "lead.step.delegation-failed". */
  code: z.string().regex(DIAGNOSTIC_EVENT_CODE),
  /** The run this event belongs to, when the caller gave the stage one. */
  runId: z.string().trim().min(1).max(128).optional(),
  taskId: Id.optional(),
  /** The request ID when the stage has one distinct from the task. */
  requestId: z.string().trim().min(1).max(128).optional(),
  /**
   * One execution: one lead step-call, one specialist run, one scout
   * delegation. Deterministic per boundary (assignment- or index-stable).
   */
  executionId: z.string().trim().min(1).max(256).optional(),
  /** The execution this one was launched by; links child to parent. */
  parentExecutionId: z.string().trim().min(1).max(256).optional(),
  /** The assignment hash, when the delegation carries one (scouts, specialists). */
  assignmentSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  /** Role as launched or checked, when the boundary has a role. */
  role: z.string().trim().min(1).max(64).optional(),
  delegationDepth: z.number().int().nonnegative().optional(),
  /** Orchestration stage, e.g. "lead-step", "case-scout", "release-gate". */
  stage: z.string().trim().min(1).max(64).optional(),
  /** The specific operation inside the stage, when known. */
  operation: z.string().trim().min(1).max(128).optional(),
  /** 1-based attempt number for retried work; absent when not retried work. */
  attempt: z.number().int().nonnegative().optional(),
  status: DiagnosticStatus,
  elapsedMs: z.number().int().nonnegative().optional(),
  usage: DiagnosticUsage.optional(),
  /** Remaining budget per consumable limit at emit time. */
  budgetRemaining: BudgetRemainingState.optional(),
  /** Tool or adapter involved, when the boundary has one. */
  tool: z.string().trim().min(1).max(64).optional(),
  /** Harness session that executed the work, when one exists. */
  sessionId: z.string().trim().min(1).max(256).optional(),
  childSessionIds: z.array(z.string().trim().min(1).max(256)).max(16).optional(),
  /** The artifact the event is about (published, rejected, unreadable…). */
  artifact: ArtifactRef.optional(),
  /** The checkpoint the event took or resumed from. */
  checkpoint: ArtifactRef.optional(),
  /** The normalized failure, exactly when status is a failure or refusal. */
  error: NormalizedError.optional(),
  /** Extra structured context; bounded and sanitized by the recorder. */
  detail: z.record(z.string(), z.json()).optional(),
});
export type DiagnosticEvent = z.infer<typeof DiagnosticEvent>;

/**
 * Every event code the repository emits today, with the stage that owns it.
 * New stages add their codes here and to docs/diagnostics.md; the catalog
 * test in tests/schemas/diagnostics.test.ts keeps the table honest.
 */
export const DIAGNOSTIC_EVENT_CODES: Readonly<Record<string, string>> = {
  // lead-step (runLeadStep / retryField) — the workspace Lead loop
  'lead.step.started': 'lead-step',
  'lead.step.resumed': 'lead-step',
  'lead.step.delegation-started': 'lead-step',
  'lead.step.delegation-failed': 'lead-step',
  'lead.step.delegation-rejected': 'lead-step',
  'lead.step.reply-received': 'lead-step',
  'lead.step.reply-rejected': 'lead-step',
  'lead.step.packet-published': 'lead-step',
  'lead.step.completed': 'lead-step',
  'lead.step.budget-exhausted': 'lead-step',
  'lead.step.finished': 'lead-step',
  'lead.step.write-failed': 'lead-step',
  'lead.checkpoint.published': 'lead-step',
  'lead.checkpoint.failed': 'lead-step',
  'lead.recovery.applied': 'lead-step',
  // the Lead command's traced tool loop (PB-074)
  'lead.launch.turn-started': 'lead-command',
  'lead.launch.turn-completed': 'lead-command',
  'lead.launch.turn-failed': 'lead-command',
  'lead.launch.tool-call-started': 'lead-command',
  'lead.launch.tool-call-completed': 'lead-command',
  // case scouts (PB-037)
  'scout.run.started': 'case-scout',
  'scout.run.budget-limited': 'case-scout',
  'scout.run.delegation-failed': 'case-scout',
  'scout.run.reply-rejected': 'case-scout',
  'scout.run.completed': 'case-scout',
  'scout.run.failed': 'case-scout',
  'scout.checkpoint.published': 'case-scout',
  'scout.checkpoint.failed': 'case-scout',
  'scout.handoff.prepared': 'case-scout',
  // specialist runners (PB-035/031/036/032/034)
  'specialist.run.started': 'specialist-runner',
  'specialist.run.not-launched': 'specialist-runner',
  'specialist.run.delegation-failed': 'specialist-runner',
  'specialist.run.reply-rejected': 'specialist-runner',
  'specialist.run.completed': 'specialist-runner',
  'specialist.run.failed': 'specialist-runner',
  'specialist.checkpoint.published': 'specialist-runner',
  'specialist.checkpoint.failed': 'specialist-runner',
  'synthesis.field.completed': 'synthesis-runner',
  'synthesis.field.failed': 'synthesis-runner',
  'synthesis.field.not-launched': 'synthesis-runner',
  'synthesis.checkpoint.published': 'synthesis-runner',
  'synthesis.checkpoint.failed': 'synthesis-runner',
  // entitlement audit and reviews (PB-041)
  'audit.build.started': 'entitlement-audit',
  'audit.build.completed': 'entitlement-audit',
  'audit.review.started': 'entitlement-audit',
  'audit.review.completed': 'entitlement-audit',
  'audit.review.failed': 'entitlement-audit',
  'audit.checkpoint.published': 'entitlement-audit',
  'audit.checkpoint.failed': 'entitlement-audit',
  // evidence store (PB-021)
  'evidence.append.started': 'evidence-store',
  'evidence.append.completed': 'evidence-store',
  'evidence.append.repeated': 'evidence-store',
  'evidence.append.failed': 'evidence-store',
  // claim verification (PB-038)
  'verification.run.started': 'verify-claims',
  'verification.run.completed': 'verify-claims',
  'verification.run.failed': 'verify-claims',
  // verified release (PB-042)
  'release.gate.started': 'verified-release',
  'release.gate.completed': 'verified-release',
  'release.gate.rejected': 'verified-release',
  'release.completed': 'verified-release',
};
