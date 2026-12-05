/**
 * PB-041 (phase 1): build an entitlement audit from a PB-038 verification
 * record, then review it.
 *
 * - `buildEntitlementAudit` derives per-field evidence sufficiency and the
 *   deterministic conclusions (sufficiency, conflict warnings, open questions,
 *   verification limitations). Inferences (approval framing, paths,
 *   recommendations) are never generated here: a caller may propose them,
 *   flagged as judgment, and the reviewers check them.
 * - `reviewAuditEvidence` is the read-only evidence verifier: claim support,
 *   cited evidence, conflicts, parcel and jurisdiction identity, unknowns, and
 *   missing evidence.
 * - `reviewAuditWithJudge` sends the non-deterministic conclusions to an
 *   injected legal and calibration judge (no model ships here; tests use
 *   `scripts/fixture-audit-judge.mjs`) and validates every answer.
 *
 * Each review returns a structured `pass` / `redo` / `escalate` verdict with
 * schema-valid correction requests. Phase 2's `audit-correction-loop.ts`
 * acts on them in bounded rounds (PB-018 retries for research corrections).
 *
 * Nothing here writes to the evidence store, the verification record, or the
 * export. Audits and reviews are immutable, content-addressed artifacts under
 * `audit/`, and every date is caller-supplied, so identical inputs reproduce
 * identical bytes.
 */
import { z } from 'zod';
import { resolve } from 'node:path';
import { readEvidenceStoreFromContext, type EvidenceState } from '../evidence/store.js';
import {
  AuditConclusion,
  AuditReview,
  CorrectionRequest,
  EntitlementAudit,
  JUDGE_FINDING_CODES,
  JUDGMENT_SECTIONS,
  ProposedConclusion,
  ReviewFinding,
  reviewVerdictFor,
  STATEMENT_MAX,
  type AuditReviewer,
  type FieldSufficiency,
  type FieldSufficiencyLevel,
  type ReviewFindingCode,
} from '../schemas/entitlement-audit.js';
import type { SourceRecord } from '../schemas/evidence.js';
import type { FindingValue } from '../schemas/finding.js';
import { getField } from '../schemas/field-catalog.js';
import type { IsoDate } from '../schemas/project-input.js';
import {
  parseClaimVerificationRecord,
  type ClaimVerdict,
  type ClaimVerificationRecord,
} from '../schemas/verification.js';
import { sameApn, sameJurisdiction, type JurisdictionRef } from '../schemas/place-identity.js';
import {
  artifactHash,
  canonicalJson,
  describeError,
  publishArtifactOnce,
  readHashBoundArtifact,
  readTaskContext,
} from './task-artifacts.js';
import { writeCheckpointEmitting } from './checkpoints.js';
import { makeDiagnosticEmitter, type DiagnosticRecorder } from './diagnostics.js';

export const AUDIT_DIR = 'audit';
const VERIFICATION_PATH = /^verification\/claim-([a-f0-9]{64})\.json$/;
const AUDIT_PATH = /^audit\/audit-([a-f0-9]{64})\.json$/;
const REVIEW_PATH = /^audit\/review-([a-f0-9]{64})\.json$/;

const hashId = (prefix: string, identity: unknown) =>
  `${prefix}-${artifactHash(canonicalJson(identity))}`;
const sorted = (ids: Iterable<string>) =>
  [...new Set(ids)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

// ─── Bounded narrative (PB-056) ──────────────────────────────────────────────
//
// A conclusion statement must fit STATEMENT_MAX, so its builders never quote
// a stored value whole: an adopted reading's evidence is a PB-029 quotation,
// and a whole quoted page is far past what a statement may carry. A value
// renders as the typed reading PB-038 checked when the statement asserts
// agreement and the verified items agree on that reading, otherwise as a
// bounded head of the stored value; the conclusion's `evidenceIds` remain
// the citation for the full text.

const VALUE_HEAD_MAX = 160;
const boundText = (text: string): string =>
  text.length > VALUE_HEAD_MAX ? `${text.slice(0, VALUE_HEAD_MAX - 1)}…` : text;

/** One-line form of a typed finding value (a `text` value stays verbatim). */
const typedValueText = (value: FindingValue): string => {
  switch (value.kind) {
    case 'text':
      return value.value;
    case 'number':
      return String(value.value);
    case 'boolean':
      return value.value ? 'true' : 'false';
    case 'date':
      return value.value;
    case 'list':
      return value.value.join(', ');
    case 'range':
      return `${value.value.min}-${value.value.max}`;
    case 'location':
      return `${value.value.lat},${value.value.lon}`;
  }
};

/**
 * `prefix` plus bounded pieces plus `suffix`, fitted to `STATEMENT_MAX`:
 * whole pieces are kept while they fit and the remainder is counted, never
 * dropped silently. Every piece and the prefix's label are bounded, and the
 * counting tail itself is reserved before the pieces are fitted, so the fit
 * only ever summarizes; it cannot overflow.
 */
function fittedStatement(
  prefix: string,
  pieces: string[],
  separator: string,
  suffix: string,
): string {
  const count = (hidden: number) => `… (${hidden} more value(s) not shown)`;
  const tail = (hidden: number) => `${separator}${count(hidden)}`;
  let joined = '';
  let taken = 0;
  for (const piece of pieces) {
    const hidden = pieces.length - taken - 1;
    const budget =
      STATEMENT_MAX - prefix.length - suffix.length - (hidden > 0 ? tail(hidden).length : 0);
    const candidate = taken === 0 ? piece : `${joined}${separator}${piece}`;
    if (candidate.length > budget) break;
    joined = candidate;
    taken += 1;
  }
  const hidden = pieces.length - taken;
  // With no piece taken the tail must not start with the separator: that
  // would read as a dangling list item after the prefix.
  const tailText = hidden > 0 ? (taken === 0 ? count(hidden) : tail(hidden)) : '';
  return `${prefix}${joined}${tailText}${suffix}`;
}

const labelOf = (fieldId: string) => boundText(getField(fieldId)?.label ?? fieldId);

// ─── Reads ───────────────────────────────────────────────────────────────────

type TaskContext = ReturnType<typeof readTaskContext>;

function readVerification(
  context: TaskContext,
  taskId: string,
  relativePath: string,
): ClaimVerificationRecord {
  const record = parseClaimVerificationRecord(
    readHashBoundArtifact(context.root, relativePath, VERIFICATION_PATH, z.unknown()),
  );
  if (record.taskId !== taskId) throw new Error('verification record belongs to another task');
  return record;
}

/** The store must be exactly what PB-038 verified; otherwise the audit would be stale. */
function readVerifiedState(
  context: TaskContext,
  taskId: string,
  record: ClaimVerificationRecord,
): EvidenceState {
  const state = readEvidenceStoreFromContext(context, taskId);
  if (artifactHash(canonicalJson(state)) !== record.stateSha256)
    throw new Error('evidence store changed since verification; verify again before auditing');
  return state;
}

/** Read a saved audit back, checking its content hash and task. */
export function readEntitlementAudit(
  workspacePath: string,
  taskId: string,
  relativePath: string,
): EntitlementAudit {
  const { root } = readTaskContext(workspacePath, taskId);
  const audit = readHashBoundArtifact(root, relativePath, AUDIT_PATH, EntitlementAudit);
  if (audit.taskId !== taskId) throw new Error('audit belongs to another task');
  return audit;
}

/** Read a saved review back, checking its content hash and task. */
export function readAuditReview(
  workspacePath: string,
  taskId: string,
  relativePath: string,
): AuditReview {
  const { root } = readTaskContext(workspacePath, taskId);
  const review = readHashBoundArtifact(root, relativePath, REVIEW_PATH, AuditReview);
  if (review.taskId !== taskId) throw new Error('review belongs to another task');
  return review;
}

// ─── Audit ───────────────────────────────────────────────────────────────────

export interface EntitlementAuditOptions {
  /** Published PB-038 record, `verification/claim-<sha256>.json`. */
  verificationPath: string;
  /** Required; never defaulted to the clock. */
  auditedOn: IsoDate;
  /** Diagnostic event recorder (PB-048); a recorder failure never changes the audit. */
  diagnostics?: DiagnosticRecorder;
  /** Run identity carried on events for correlation. */
  runId?: string;
  /**
   * Conclusions a synthesis step proposes (approval framing, paths,
   * recommendations, observations). Checked for form here and for support by
   * the reviewers; never generated by this module.
   */
  proposedConclusions?: ProposedConclusion[];
}

export interface EntitlementAuditOutcome {
  audit: EntitlementAudit;
  relativePath: string;
  path: string;
  repeated: boolean;
}

function fieldSufficiency(
  fieldId: string,
  record: ClaimVerificationRecord,
  state: EvidenceState,
): FieldSufficiency {
  const subject = record.subjects.find((s) => s.subjectId === fieldId);
  const evidence = state.evidence.filter((e) => e.subjectId === fieldId);
  const verifiedIds = sorted(
    (subject?.candidates ?? [])
      .filter((c) => c.verdict === 'verified' && c.evidenceId !== undefined)
      .map((c) => c.evidenceId!),
  );
  const conflictIds = sorted(
    state.conflicts.filter((c) => c.subjectId === fieldId).map((c) => c.conflictId),
  );
  const claimVerdict = subject?.verdict ?? null;
  const verifiedValues = new Set(
    evidence.filter((e) => verifiedIds.includes(e.evidenceId)).map((e) => e.fact.value),
  );
  let sufficiency: FieldSufficiencyLevel;
  let reason: string;
  if (evidence.length === 0 && claimVerdict === null) {
    sufficiency = 'no-evidence';
    reason = 'no evidence was stored for this field';
  } else if (conflictIds.length > 0 || claimVerdict === 'contradicted' || verifiedValues.size > 1) {
    sufficiency = 'conflicting';
    reason =
      conflictIds.length > 0
        ? `${conflictIds.length} recorded conflict(s); every value is kept and none is chosen`
        : claimVerdict === 'contradicted'
          ? 'PB-038 found the evidence supports an incompatible value'
          : `${verifiedValues.size} different verified values`;
  } else if (claimVerdict === 'verified' && verifiedIds.length > 0) {
    sufficiency = 'sufficient';
    reason = `${verifiedIds.length} verified evidence item(s) agree`;
  } else {
    sufficiency = 'insufficient';
    reason = `evidence is stored but PB-038's verdict is ${claimVerdict ?? 'missing'}`;
  }
  return {
    fieldId,
    sufficiency,
    claimVerdict,
    evidenceIds: sorted(evidence.map((e) => e.evidenceId)),
    verifiedEvidenceIds: verifiedIds,
    conflictIds,
    reason,
  };
}

/** The conclusions fixed rules can draw: no inference involved. */
function deterministicConclusions(
  field: FieldSufficiency,
  record: ClaimVerificationRecord,
  state: EvidenceState,
): ProposedConclusion[] {
  const label = labelOf(field.fieldId);
  const typed = new Map(record.typedValueMappings.map((m) => [m.evidenceId, m.value]));
  const verdicts = new Map<string, ClaimVerdict>();
  for (const subject of record.subjects)
    for (const c of subject.candidates) if (c.evidenceId) verdicts.set(c.evidenceId, c.verdict);
  // One piece per DISTINCT STORED VALUE, sorted like before (over the raw
  // text). Deduplicating over the raw value, never over the rendering, keeps
  // the sides of a disagreement distinct even when their renderings collide.
  // A value renders as the typed reading PB-038 checked only when every
  // verified item carrying it agrees on that reading; anything else is a
  // quotation, and only its bounded head belongs in a statement.
  const valuesOf = (ids: string[], useTypedReading: boolean) => {
    const items = new Map(state.evidence.map((e) => [e.evidenceId, e]));
    const carriers = new Map<string, string[]>();
    for (const id of ids) {
      const item = items.get(id);
      if (item === undefined) continue;
      const group = carriers.get(item.fact.value) ?? [];
      group.push(id);
      carriers.set(item.fact.value, group);
    }
    return sorted([...carriers.keys()]).map((raw) => {
      const group = carriers.get(raw)!;
      const checked = group.map((id) => typed.get(id));
      const agrees =
        useTypedReading &&
        group.every((id) => verdicts.get(id) === 'verified') &&
        checked[0] !== undefined &&
        checked.every((value) => canonicalJson(value) === canonicalJson(checked[0]));
      return agrees ? boundText(typedValueText(checked[0]!)) : boundText(raw);
    });
  };
  const base = { fieldIds: [field.fieldId] };
  switch (field.sufficiency) {
    case 'sufficient':
      return [
        {
          ...base,
          section: 'sufficiency',
          basis: 'observed',
          statement: fittedStatement(
            `${label}: `,
            valuesOf(field.verifiedEvidenceIds, true),
            '; ',
            ` (${field.verifiedEvidenceIds.length} verified evidence item(s)).`,
          ),
          evidenceIds: field.verifiedEvidenceIds,
        },
      ];
    case 'conflicting':
      // A dispute shows its sides as stored — bounded heads of the raw
      // values — never as readings that may agree where the sources do not.
      return [
        {
          ...base,
          section: 'warning',
          basis: 'deterministic',
          statement: fittedStatement(
            `Sources disagree on ${label}: `,
            valuesOf(field.evidenceIds, false),
            ' vs ',
            '. Every value is kept; none is chosen.',
          ),
          evidenceIds: field.evidenceIds,
        },
      ];
    case 'insufficient':
      return [
        {
          ...base,
          section: 'limitation',
          basis: 'deterministic',
          statement: `${label} has stored evidence that could not be verified (${field.reason}).`,
          evidenceIds: field.evidenceIds,
        },
        {
          ...base,
          section: 'question',
          basis: 'deterministic',
          statement: `Which source can confirm ${label}?`,
        },
      ];
    case 'no-evidence':
      return [
        {
          ...base,
          section: 'question',
          basis: 'deterministic',
          statement: `No evidence was found for ${label}. Which source would establish it?`,
        },
      ];
  }
}

function withId(conclusion: ProposedConclusion): AuditConclusion {
  const parsed = ProposedConclusion.parse(conclusion);
  const normalized = {
    ...parsed,
    fieldIds: sorted(parsed.fieldIds),
    evidenceIds: sorted(parsed.evidenceIds),
  };
  return AuditConclusion.parse({ conclusionId: hashId('conclusion', normalized), ...normalized });
}

/** Build and publish the audit for one PB-038 record. Throws on stale or foreign inputs. */
export function buildEntitlementAudit(
  workspacePath: string,
  taskId: string,
  options: EntitlementAuditOptions,
): EntitlementAuditOutcome {
  const context = readTaskContext(workspacePath, taskId);
  const record = readVerification(context, taskId, options.verificationPath);
  const state = readVerifiedState(context, taskId, record);

  const fields = context.request.requestedFieldIds.map((id) => fieldSufficiency(id, record, state));
  const proposed = (options.proposedConclusions ?? []).map((c, i) => {
    try {
      return withId(c);
    } catch (error) {
      throw new Error(`proposed conclusion ${i} is invalid: ${describeError(error)}`, {
        cause: error,
      });
    }
  });
  const conclusions = new Map<string, AuditConclusion>();
  for (const c of [
    ...fields.flatMap((f) => deterministicConclusions(f, record, state).map(withId)),
    ...proposed,
  ])
    conclusions.set(c.conclusionId, c);

  const limitations = [...record.limitations];
  if (record.unresolvedSourceIds.length > 0)
    limitations.push(
      `${record.unresolvedSourceIds.length} source(s) are outside the saved documents, so claims citing them stay unverifiable until PB-039.`,
    );
  if (proposed.length === 0)
    limitations.push(
      'No approval framing, paths, or recommendations were proposed; this audit holds only rule-derived conclusions.',
    );

  const verificationSha256 = VERIFICATION_PATH.exec(options.verificationPath)![1]!;
  const body = {
    formatVersion: 'entitlement-audit-1' as const,
    taskId,
    verificationId: record.verificationId,
    verificationPath: options.verificationPath,
    verificationSha256,
    auditedOn: options.auditedOn,
    fields,
    conclusions: [...conclusions.values()],
    limitations,
  };
  const audit = EntitlementAudit.parse({ ...body, auditId: hashId('audit', body) });
  const bytes = canonicalJson(audit);
  const relativePath = `${AUDIT_DIR}/audit-${artifactHash(bytes)}.json`;
  const { path, repeated } = publishArtifactOnce(context.root, relativePath, bytes);
  if (options.diagnostics !== undefined) {
    const emit = makeDiagnosticEmitter(options.diagnostics, {
      taskId,
      ...(options.runId !== undefined ? { runId: options.runId } : {}),
      stage: 'entitlement-audit',
      redactRoots: [resolve(workspacePath)],
    });
    const executionId = `audit:${audit.auditId.slice(0, 24)}`;
    writeCheckpointEmitting(
      resolve(workspacePath),
      {
        taskId,
        ...(options.runId !== undefined ? { runId: options.runId } : {}),
        createdAt: options.auditedOn,
        stage: 'review-completed',
        status: 'resumable',
        completedStages: ['verification-completed', 'review-completed'],
        pendingStages: [],
        artifactRefs: [{ path: relativePath, sha256: artifactHash(bytes) }],
      },
      emit,
      {
        codes: { published: 'audit.checkpoint.published', failed: 'audit.checkpoint.failed' },
        taskId,
        ...(options.runId !== undefined ? { runId: options.runId } : {}),
        stage: 'entitlement-audit',
        executionId,
      },
    );
  }
  return { audit, relativePath, path, repeated };
}

// ─── Reviews ─────────────────────────────────────────────────────────────────

export interface AuditReviewOutcome {
  review: AuditReview;
  relativePath: string;
  path: string;
  repeated: boolean;
}

interface DraftFinding {
  code: ReviewFindingCode;
  severity: 'note' | 'redo' | 'escalate';
  fieldIds?: string[];
  conclusionIds?: string[];
  evidenceIds?: string[];
  detail: string;
  /** Required for `redo`. */
  correction?: {
    target: 'research' | 'synthesis';
    fieldId: string;
    conclusionId?: string;
    instruction: string;
  };
}

function publishReview(
  root: string,
  taskId: string,
  audit: EntitlementAudit,
  reviewer: AuditReviewer,
  reviewedOn: IsoDate,
  drafts: DraftFinding[],
): AuditReviewOutcome {
  const findings = new Map<string, ReviewFinding>();
  const corrections = new Map<string, CorrectionRequest>();
  for (const d of drafts) {
    const identity = {
      code: d.code,
      severity: d.severity,
      fieldIds: sorted(d.fieldIds ?? []),
      conclusionIds: sorted(d.conclusionIds ?? []),
      evidenceIds: sorted(d.evidenceIds ?? []),
      detail: d.detail,
    };
    const finding = ReviewFinding.parse({ findingId: hashId('finding', identity), ...identity });
    findings.set(finding.findingId, finding);
    if (d.correction) {
      const c = { findingId: finding.findingId, ...d.correction };
      corrections.set(
        hashId('correction', c),
        CorrectionRequest.parse({ correctionId: hashId('correction', c), ...c }),
      );
    }
  }
  const sortById = <T>(m: Map<string, T>) =>
    [...m.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, v]) => v);
  const list = sortById(findings);
  const body = {
    formatVersion: 'audit-review-1' as const,
    taskId,
    auditId: audit.auditId,
    reviewer,
    reviewedOn,
    verdict: reviewVerdictFor(list),
    findings: list,
    corrections: sortById(corrections),
  };
  const review = AuditReview.parse({ ...body, reviewId: hashId('review', body) });
  const bytes = canonicalJson(review);
  const relativePath = `${AUDIT_DIR}/review-${artifactHash(bytes)}.json`;
  const { path, repeated } = publishArtifactOnce(root, relativePath, bytes);
  return { review, relativePath, path, repeated };
}

/** A jurisdiction whose sources legitimately apply (PB-029's shape). */
export interface RelatedJurisdiction {
  name: string;
  reason: string;
}

export interface AuditEvidenceReviewOptions {
  auditPath: string;
  reviewedOn: IsoDate;
  /** Diagnostic event recorder (PB-048); a recorder failure never changes the review. */
  diagnostics?: DiagnosticRecorder;
  /** Run identity carried on events for correlation. */
  runId?: string;
  /** Jurisdictions beyond the subject's own whose sources may apply, each with a reason. */
  relatedJurisdictions?: RelatedJurisdiction[];
}

export const EVIDENCE_VERIFIER: AuditReviewer = {
  kind: 'evidence-verifier',
  name: 'pb041-evidence-verifier',
  version: '1',
};

/** The read-only evidence verifier. Reads the audit, PB-038 record, and store; writes only its review. */
export function reviewAuditEvidence(
  workspacePath: string,
  taskId: string,
  options: AuditEvidenceReviewOptions,
): AuditReviewOutcome {
  const context = readTaskContext(workspacePath, taskId);
  const audit = readEntitlementAudit(workspacePath, taskId, options.auditPath);
  const record = readVerification(context, taskId, audit.verificationPath);
  const state = readVerifiedState(context, taskId, record);
  if (options.diagnostics !== undefined) {
    const emit = makeDiagnosticEmitter(options.diagnostics, {
      taskId,
      ...(options.runId !== undefined ? { runId: options.runId } : {}),
      stage: 'entitlement-audit',
      redactRoots: [resolve(workspacePath)],
    });
    emit({
      severity: 'debug',
      category: 'review',
      code: 'audit.review.started',
      status: 'started',
      executionId: `audit-review:${audit.auditId.slice(0, 24)}`,
      detail: { reviewer: EVIDENCE_VERIFIER.name },
    });
  }

  const fields = new Map(audit.fields.map((f) => [f.fieldId, f]));
  const evidence = new Map(state.evidence.map((e) => [e.evidenceId, e]));
  const verdicts = new Map<string, ClaimVerdict>();
  for (const subject of record.subjects)
    for (const c of subject.candidates) if (c.evidenceId) verdicts.set(c.evidenceId, c.verdict);
  const drafts: DraftFinding[] = [];

  for (const c of audit.conclusions) {
    // Deterministic conclusions cite evidence as their subject (a conflict
    // warning cites both sides), not as support, so only the others are checked.
    if (c.basis === 'deterministic') continue;
    for (const id of c.evidenceIds) {
      const verdict = verdicts.get(id) ?? 'unverifiable';
      const fieldId = evidence.get(id)?.subjectId ?? c.fieldIds[0]!;
      if (verdict === 'unsupported' || verdict === 'contradicted') {
        drafts.push({
          code: verdict === 'unsupported' ? 'unsupported-claim' : 'contradicted-claim',
          severity: 'redo',
          fieldIds: [fieldId],
          conclusionIds: [c.conclusionId],
          evidenceIds: [id],
          detail: `the conclusion relies on evidence PB-038 found ${verdict}`,
          correction: {
            target: 'research',
            fieldId,
            conclusionId: c.conclusionId,
            instruction: `Re-research ${labelOf(fieldId)}: the cited evidence is ${verdict} by its own source.`,
          },
        });
      } else if (verdict === 'unverifiable' && c.basis === 'observed') {
        drafts.push({
          code: 'unverified-evidence-cited',
          severity: 'redo',
          fieldIds: [fieldId],
          conclusionIds: [c.conclusionId],
          evidenceIds: [id],
          detail: 'an observed conclusion may rely only on verified evidence',
          correction: {
            target: 'synthesis',
            fieldId,
            conclusionId: c.conclusionId,
            instruction:
              'Cite verified evidence only, or restate the conclusion as a flagged judgment.',
          },
        });
      }
    }
    if (
      JUDGMENT_SECTIONS.has(c.section) &&
      !c.evidenceIds.some((id) => verdicts.get(id) === 'verified')
    ) {
      drafts.push({
        code: 'unsupported-recommendation',
        severity: 'redo',
        fieldIds: c.fieldIds,
        conclusionIds: [c.conclusionId],
        detail: `a ${c.section} conclusion must rest on at least one verified evidence item`,
        correction: {
          target: 'synthesis',
          fieldId: c.fieldIds[0]!,
          conclusionId: c.conclusionId,
          instruction: 'Support the conclusion with verified evidence, or drop it.',
        },
      });
    }
    for (const fieldId of c.fieldIds) {
      const field = fields.get(fieldId)!;
      const cited = field.evidenceIds.filter((id) => c.evidenceIds.includes(id));
      if (
        field.sufficiency === 'conflicting' &&
        cited.length > 0 &&
        cited.length < field.evidenceIds.length
      ) {
        drafts.push({
          code: 'picked-conflict-winner',
          severity: 'redo',
          fieldIds: [fieldId],
          conclusionIds: [c.conclusionId],
          evidenceIds: cited,
          detail: `${labelOf(fieldId)} is conflicting, but the conclusion cites only one side`,
          correction: {
            target: 'synthesis',
            fieldId,
            conclusionId: c.conclusionId,
            instruction: 'Present every conflicting value with its source; do not choose one.',
          },
        });
      }
    }
  }

  // Parcel identity: a parcel number that is not the subject's is the wrong parcel.
  const subjectApn = context.request.subject.apn;
  if (subjectApn) {
    for (const e of state.evidence) {
      if (
        e.subjectId === 'parcel.apn' &&
        fields.has('parcel.apn') &&
        !sameApn(e.fact.value, subjectApn)
      )
        drafts.push({
          code: 'parcel-identity-mismatch',
          severity: 'escalate',
          fieldIds: ['parcel.apn'],
          evidenceIds: [e.evidenceId],
          // Both sides are bounded: a stored value is a quotation and the
          // request's APN carries no schema cap, and the detail must fit
          // ReviewFinding's cap (PB-056).
          detail: `evidence names parcel ${boundText(e.fact.value)}, but the subject is ${boundText(subjectApn)}`,
        });
    }
  }

  // Jurisdiction identity: a source governing somewhere else needs a person.
  // Compared by the shared jurisdiction rule, so "County of Fresno" on a
  // source is the subject's county "Fresno County" and "City of Sanger" is
  // "Sanger" — not a false escalation (code review fix). The state stays a
  // plain text match.
  const subject = context.request.subject;
  const present = (name: string | null | undefined): name is string =>
    typeof name === 'string' && name.trim() !== '';
  const allowed: JurisdictionRef[] = [
    ...(present(subject.jurisdiction) ? [subject.jurisdiction] : []),
    ...(present(subject.county) ? [{ name: subject.county, level: 'county' as const }] : []),
    ...(options.relatedJurisdictions ?? []).filter((r) => present(r.name)),
  ];
  const allowedState = present(subject.state) ? subject.state.trim().toLowerCase() : null;
  const isAllowed = (name: string): boolean =>
    name.trim().toLowerCase() === allowedState ||
    allowed.some((ref) => sameJurisdiction(name, ref));
  const sources = new Map<string, SourceRecord>(state.sources.map((s) => [s.sourceId, s]));
  for (const field of audit.fields) {
    for (const id of field.evidenceIds) {
      const source = sources.get(evidence.get(id)!.fact.sourceId);
      if (
        source?.jurisdiction &&
        (allowed.length > 0 || allowedState !== null) &&
        !isAllowed(source.jurisdiction)
      )
        drafts.push({
          code: 'jurisdiction-mismatch',
          severity: 'escalate',
          fieldIds: [field.fieldId],
          evidenceIds: [id],
          detail: `source ${source.sourceId} governs ${source.jurisdiction}, which is not the subject's jurisdiction or a named related one`,
        });
    }
  }

  // Unknowns and missing evidence: honest outcomes, reported, never forced.
  const missing = audit.fields.filter((f) => f.sufficiency === 'no-evidence').map((f) => f.fieldId);
  if (missing.length > 0)
    drafts.push({
      code: 'missing-evidence',
      severity: 'note',
      fieldIds: missing,
      detail: `${missing.length} requested field(s) have no evidence`,
    });
  const unverified = audit.fields
    .filter((f) => f.sufficiency === 'insufficient')
    .map((f) => f.fieldId);
  if (unverified.length > 0)
    drafts.push({
      code: 'missing-evidence',
      severity: 'note',
      fieldIds: unverified,
      detail: `${unverified.length} requested field(s) have stored evidence that is not verified`,
    });

  const outcome = publishReview(
    context.root,
    taskId,
    audit,
    EVIDENCE_VERIFIER,
    options.reviewedOn,
    drafts,
  );
  if (options.diagnostics !== undefined) {
    const emit = makeDiagnosticEmitter(options.diagnostics, {
      taskId,
      ...(options.runId !== undefined ? { runId: options.runId } : {}),
      stage: 'entitlement-audit',
      redactRoots: [resolve(workspacePath)],
    });
    const executionId = `audit-review:${audit.auditId.slice(0, 24)}`;
    emit({
      severity: 'info',
      category: 'review',
      code: 'audit.review.completed',
      status: outcome.repeated ? 'completed' : 'published',
      executionId,
      artifact: { path: outcome.relativePath },
      detail: { verdict: outcome.review.verdict, reviewer: EVIDENCE_VERIFIER },
    });
    writeCheckpointEmitting(
      resolve(workspacePath),
      {
        taskId,
        ...(options.runId !== undefined ? { runId: options.runId } : {}),
        createdAt: options.reviewedOn,
        stage: 'review-completed',
        status: 'resumable',
        completedStages: ['verification-completed', 'review-completed'],
        pendingStages: [],
        artifactRefs: [{ path: outcome.relativePath }],
      },
      emit,
      {
        codes: { published: 'audit.checkpoint.published', failed: 'audit.checkpoint.failed' },
        taskId,
        ...(options.runId !== undefined ? { runId: options.runId } : {}),
        stage: 'entitlement-audit',
        executionId,
      },
    );
  }
  return outcome;
}

// ─── Legal and calibration judge ─────────────────────────────────────────────

/** What the judge sees for one conclusion: the conclusion and its cited evidence, nothing else. */
export interface AuditJudgeRequest {
  conclusion: AuditConclusion;
  auditedOn: IsoDate;
  evidence: {
    evidenceId: string;
    fieldId: string;
    value: string;
    passage: string;
    verdict: ClaimVerdict;
    source: Pick<SourceRecord, 'authority' | 'publisher'> &
      Partial<Pick<SourceRecord, 'publishedOn' | 'asOf' | 'jurisdiction'>>;
  }[];
}

/**
 * The injected judge. It returns raw JSON, validated here, so a model-backed
 * judge can be added later without changing this module. It gets no tools,
 * filesystem, or network.
 */
export interface AuditJudge {
  readonly name: string;
  readonly version: string;
  reviewConclusion(request: AuditJudgeRequest): unknown;
}

const JudgeCode = z.enum(
  JUDGE_FINDING_CODES.filter((c) => c !== 'judge-failed') as [string, ...string[]],
);

export const AuditJudgeOutput = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('sound'), rationale: z.string().trim().min(1).max(2048) }),
  z.strictObject({
    outcome: z.literal('redo'),
    code: JudgeCode,
    rationale: z.string().trim().min(1).max(2048),
    target: z.enum(['research', 'synthesis']).default('synthesis'),
    instruction: z.string().trim().min(1).max(1024),
  }),
  z.strictObject({
    outcome: z.literal('escalate'),
    code: JudgeCode,
    rationale: z.string().trim().min(1).max(2048),
  }),
]);

export interface AuditJudgeReviewOptions {
  auditPath: string;
  reviewedOn: IsoDate;
  judge: AuditJudge;
  /** Diagnostic event recorder (PB-048); a recorder failure never changes the review. */
  diagnostics?: DiagnosticRecorder;
  /** Run identity carried on events for correlation. */
  runId?: string;
  /** Upper bound on judged conclusions; any beyond it are escalated unreviewed. Default 20. */
  maxConclusions?: number;
}

/** Judge every non-deterministic conclusion; a failed or malformed answer escalates. */
export async function reviewAuditWithJudge(
  workspacePath: string,
  taskId: string,
  options: AuditJudgeReviewOptions,
): Promise<AuditReviewOutcome> {
  const context = readTaskContext(workspacePath, taskId);
  const audit = readEntitlementAudit(workspacePath, taskId, options.auditPath);
  const record = readVerification(context, taskId, audit.verificationPath);
  const state = readVerifiedState(context, taskId, record);
  if (options.diagnostics !== undefined) {
    const emit = makeDiagnosticEmitter(options.diagnostics, {
      taskId,
      ...(options.runId !== undefined ? { runId: options.runId } : {}),
      stage: 'entitlement-audit',
      redactRoots: [resolve(workspacePath)],
    });
    emit({
      severity: 'debug',
      category: 'review',
      code: 'audit.review.started',
      status: 'started',
      executionId: `audit-review:${audit.auditId.slice(0, 24)}`,
      detail: { reviewer: options.judge.name },
    });
  }

  const evidence = new Map(state.evidence.map((e) => [e.evidenceId, e]));
  const sources = new Map(state.sources.map((s) => [s.sourceId, s]));
  const verdicts = new Map<string, ClaimVerdict>();
  for (const subject of record.subjects)
    for (const c of subject.candidates) if (c.evidenceId) verdicts.set(c.evidenceId, c.verdict);

  const judged = audit.conclusions.filter((c) => c.basis !== 'deterministic');
  const limit = options.maxConclusions ?? 20;
  const drafts: DraftFinding[] = [];
  for (const c of judged.slice(0, limit)) {
    const request: AuditJudgeRequest = {
      conclusion: c,
      auditedOn: audit.auditedOn,
      evidence: c.evidenceIds.map((id) => {
        const e = evidence.get(id)!;
        const s = sources.get(e.fact.sourceId)!;
        return {
          evidenceId: id,
          fieldId: e.subjectId,
          value: e.fact.value,
          passage: e.fact.supportingPassage,
          verdict: verdicts.get(id) ?? 'unverifiable',
          source: {
            authority: s.authority,
            publisher: s.publisher,
            ...(s.publishedOn ? { publishedOn: s.publishedOn } : {}),
            ...(s.asOf ? { asOf: s.asOf } : {}),
            ...(s.jurisdiction ? { jurisdiction: s.jurisdiction } : {}),
          },
        };
      }),
    };
    let raw: unknown;
    try {
      raw = await options.judge.reviewConclusion(request);
    } catch (error) {
      drafts.push({
        code: 'judge-failed',
        severity: 'escalate',
        fieldIds: c.fieldIds,
        conclusionIds: [c.conclusionId],
        detail: `the judge failed: ${describeError(error)}`.slice(0, 2048),
      });
      continue;
    }
    const parsed = AuditJudgeOutput.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      drafts.push({
        code: 'judge-failed',
        severity: 'escalate',
        fieldIds: c.fieldIds,
        conclusionIds: [c.conclusionId],
        detail: `the judge's answer failed validation: ${issue ? `${issue.path.join('.')}: ${issue.message}` : 'unknown'}`,
      });
      continue;
    }
    const answer = parsed.data;
    if (answer.outcome === 'sound') continue;
    drafts.push({
      code: answer.code as ReviewFindingCode,
      severity: answer.outcome,
      fieldIds: c.fieldIds,
      conclusionIds: [c.conclusionId],
      evidenceIds: c.evidenceIds,
      detail: answer.rationale,
      ...(answer.outcome === 'redo'
        ? {
            correction: {
              target: answer.target,
              fieldId: c.fieldIds[0]!,
              conclusionId: c.conclusionId,
              instruction: answer.instruction,
            },
          }
        : {}),
    });
  }
  const skipped = judged.slice(limit);
  if (skipped.length > 0)
    drafts.push({
      code: 'judge-failed',
      severity: 'escalate',
      conclusionIds: skipped.map((c) => c.conclusionId),
      fieldIds: sorted(skipped.flatMap((c) => c.fieldIds)),
      detail: `${skipped.length} conclusion(s) were over the review limit of ${limit} and were not judged`,
    });

  const reviewer: AuditReviewer = {
    kind: 'legal-judge',
    name: options.judge.name,
    version: options.judge.version,
  };
  const outcome = publishReview(context.root, taskId, audit, reviewer, options.reviewedOn, drafts);
  if (options.diagnostics !== undefined) {
    const emit = makeDiagnosticEmitter(options.diagnostics, {
      taskId,
      ...(options.runId !== undefined ? { runId: options.runId } : {}),
      stage: 'entitlement-audit',
      redactRoots: [resolve(workspacePath)],
    });
    const executionId = `audit-review:${audit.auditId.slice(0, 24)}`;
    emit({
      severity: 'info',
      category: 'review',
      code: 'audit.review.completed',
      status: outcome.repeated ? 'completed' : 'published',
      executionId,
      artifact: { path: outcome.relativePath },
      detail: { verdict: outcome.review.verdict, reviewer: reviewer.name },
    });
    writeCheckpointEmitting(
      resolve(workspacePath),
      {
        taskId,
        ...(options.runId !== undefined ? { runId: options.runId } : {}),
        createdAt: options.reviewedOn,
        stage: 'review-completed',
        status: 'resumable',
        completedStages: ['verification-completed', 'review-completed'],
        pendingStages: [],
        artifactRefs: [{ path: outcome.relativePath }],
      },
      emit,
      {
        codes: { published: 'audit.checkpoint.published', failed: 'audit.checkpoint.failed' },
        taskId,
        ...(options.runId !== undefined ? { runId: options.runId } : {}),
        stage: 'entitlement-audit',
        executionId,
      },
    );
  }
  return outcome;
}
