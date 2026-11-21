/**
 * PB-041 (phase 1): the entitlement audit and its reviews.
 *
 * An `EntitlementAudit` turns a PB-038 claim-verification record into
 * per-field evidence sufficiency and a list of conclusions. Every conclusion
 * says how it was reached (`basis`):
 *
 * - `deterministic`: derived by fixed rules from the verification record
 *   (sufficiency, conflicts, missing evidence). No judgment involved.
 * - `observed`: states what verified evidence says. It must cite evidence,
 *   and only evidence PB-038 verified.
 * - `flagged-judgment`: an inference (approval framing, a path, a
 *   recommendation). It must say what the judgment is, so it is never read
 *   as fact.
 *
 * An `AuditReview` is one reviewer's structured verdict on an audit: `pass`,
 * `redo` (with schema-valid correction requests), or `escalate` (needs a
 * person). The verdict is derived from the findings, never chosen freely.
 *
 * The sponsor's output contract has no slot for any of this; these records
 * are internal artifacts under `audit/`. Application-owned schema. It never
 * imports from the harness.
 */
import { z } from 'zod';
import { Id, IsoDate } from './project-input.js';
import { RequestId } from './research-request.js';
import { ClaimVerdict } from './verification.js';

const Sha256Hex = z.string().regex(/^[a-f0-9]{64}$/, 'must be a lowercase hex sha256');
const Text = (max: number) => z.string().trim().min(1).max(max);
const sortedUnique = (ids: readonly string[]) => ids.every((id, i) => i === 0 || ids[i - 1]! < id);

/**
 * Narrative cap shared by a conclusion's statement and each audit limitation
 * (PB-056). Builders of that narrative must fit it themselves: a verified
 * adopted reading's evidence is a PB-029 quotation, so joining whole quoted
 * passages into a statement overflows this cap and stops the audit.
 */
export const STATEMENT_MAX = 2048;

// ─── Audit ───────────────────────────────────────────────────────────────────

export const CONCLUSION_BASES = ['deterministic', 'observed', 'flagged-judgment'] as const;
export const ConclusionBasis = z.enum(CONCLUSION_BASES);
export type ConclusionBasis = z.infer<typeof ConclusionBasis>;

export const AUDIT_SECTIONS = [
  'sufficiency',
  'limitation',
  'approval-framing',
  'path',
  'question',
  'warning',
  'recommendation',
] as const;
export const AuditSection = z.enum(AUDIT_SECTIONS);
export type AuditSection = z.infer<typeof AuditSection>;

/** Sections that are inference by nature: never `deterministic`. */
export const JUDGMENT_SECTIONS: ReadonlySet<AuditSection> = new Set([
  'approval-framing',
  'path',
  'recommendation',
]);

export const FIELD_SUFFICIENCY = [
  'sufficient',
  'conflicting',
  'insufficient',
  'no-evidence',
] as const;
export const FieldSufficiencyLevel = z.enum(FIELD_SUFFICIENCY);
export type FieldSufficiencyLevel = z.infer<typeof FieldSufficiencyLevel>;

/** How well the stored, verified evidence answers one requested field. */
export const FieldSufficiency = z
  .strictObject({
    fieldId: Id,
    sufficiency: FieldSufficiencyLevel,
    /** PB-038's subject verdict, or null when nothing was stored for the field. */
    claimVerdict: ClaimVerdict.nullable(),
    /** Every stored evidence item for the field, sorted. */
    evidenceIds: z.array(Id),
    /** The subset PB-038 verified, sorted. */
    verifiedEvidenceIds: z.array(Id),
    /** Stored conflict records on the field, sorted. */
    conflictIds: z.array(Id),
    reason: Text(1024),
  })
  .superRefine((field, ctx) => {
    for (const key of ['evidenceIds', 'verifiedEvidenceIds', 'conflictIds'] as const) {
      if (!sortedUnique(field[key]))
        ctx.addIssue({ code: 'custom', path: [key], message: 'must be sorted and unique' });
    }
    const all = new Set(field.evidenceIds);
    if (field.verifiedEvidenceIds.some((id) => !all.has(id)))
      ctx.addIssue({
        code: 'custom',
        path: ['verifiedEvidenceIds'],
        message: 'must be stored evidence',
      });
    const verifiedAndClean =
      field.claimVerdict === 'verified' &&
      field.verifiedEvidenceIds.length > 0 &&
      field.conflictIds.length === 0;
    const rule: Record<FieldSufficiencyLevel, boolean> = {
      sufficient: verifiedAndClean,
      conflicting:
        field.conflictIds.length > 0 ||
        field.claimVerdict === 'contradicted' ||
        field.verifiedEvidenceIds.length >= 2,
      insufficient:
        !verifiedAndClean && (field.evidenceIds.length > 0 || field.claimVerdict !== null),
      'no-evidence': field.evidenceIds.length === 0 && field.claimVerdict === null,
    };
    if (!rule[field.sufficiency])
      ctx.addIssue({
        code: 'custom',
        path: ['sufficiency'],
        message: `${field.sufficiency} does not match the field's evidence`,
      });
  });
export type FieldSufficiency = z.infer<typeof FieldSufficiency>;

const conclusionShape = {
  section: AuditSection,
  basis: ConclusionBasis,
  statement: Text(STATEMENT_MAX),
  /** The requested fields the conclusion is about. */
  fieldIds: z.array(Id).min(1),
  /** Evidence the conclusion relies on. */
  evidenceIds: z.array(Id).default([]),
  /** Required for `flagged-judgment`: what is being inferred, and from what. */
  judgmentNote: Text(1024).optional(),
};

function conclusionRules(
  c: {
    section: AuditSection;
    basis: ConclusionBasis;
    evidenceIds: string[];
    judgmentNote?: string | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  if (c.basis === 'observed' && c.evidenceIds.length === 0)
    ctx.addIssue({
      code: 'custom',
      path: ['evidenceIds'],
      message: 'an observed conclusion must cite evidence',
    });
  if (c.basis === 'flagged-judgment' && c.judgmentNote === undefined)
    ctx.addIssue({
      code: 'custom',
      path: ['judgmentNote'],
      message: 'a flagged judgment must say what it infers',
    });
  if (c.basis !== 'flagged-judgment' && c.judgmentNote !== undefined)
    ctx.addIssue({
      code: 'custom',
      path: ['judgmentNote'],
      message: 'only a flagged judgment carries a judgment note',
    });
  if (c.basis === 'deterministic' && JUDGMENT_SECTIONS.has(c.section))
    ctx.addIssue({
      code: 'custom',
      path: ['basis'],
      message: `a ${c.section} conclusion is never deterministic`,
    });
}

/** One audit conclusion, before an ID is assigned (what a synthesis step proposes). */
export const ProposedConclusion = z.strictObject(conclusionShape).superRefine(conclusionRules);
export type ProposedConclusion = z.input<typeof ProposedConclusion>;

export const AuditConclusion = z
  .strictObject({ conclusionId: Id, ...conclusionShape })
  .superRefine(conclusionRules);
export type AuditConclusion = z.output<typeof AuditConclusion>;

/** `entitlement-audit-1`: immutable, content-addressed, one per verification record. */
export const EntitlementAudit = z
  .strictObject({
    formatVersion: z.literal('entitlement-audit-1'),
    auditId: Id,
    taskId: RequestId,
    /** The PB-038 record this audit was built from. */
    verificationId: Id,
    verificationPath: Text(512),
    verificationSha256: Sha256Hex,
    /** Caller-supplied; never defaulted to the wall clock. */
    auditedOn: IsoDate,
    /** One entry per requested field, in request order. */
    fields: z.array(FieldSufficiency),
    conclusions: z.array(AuditConclusion),
    limitations: z.array(Text(STATEMENT_MAX)),
  })
  .superRefine((audit, ctx) => {
    const fields = new Map(audit.fields.map((f) => [f.fieldId, f]));
    if (fields.size !== audit.fields.length)
      ctx.addIssue({ code: 'custom', path: ['fields'], message: 'a field appears twice' });
    const ids = new Set<string>();
    audit.conclusions.forEach((c, i) => {
      if (ids.has(c.conclusionId))
        ctx.addIssue({
          code: 'custom',
          path: ['conclusions', i],
          message: 'duplicate conclusionId',
        });
      ids.add(c.conclusionId);
      // Form only: a conclusion cites evidence stored for its own fields.
      // Whether that evidence supports it is the reviewers' job, not the
      // schema's, so an unsupported conclusion can be saved and then caught.
      const stored = new Set<string>();
      for (const fieldId of c.fieldIds) {
        const field = fields.get(fieldId);
        if (field === undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['conclusions', i, 'fieldIds'],
            message: `${fieldId} is not an audited field`,
          });
          continue;
        }
        field.evidenceIds.forEach((id) => stored.add(id));
      }
      for (const id of c.evidenceIds) {
        if (!stored.has(id))
          ctx.addIssue({
            code: 'custom',
            path: ['conclusions', i, 'evidenceIds'],
            message: `${id} is not stored evidence for the conclusion's fields`,
          });
      }
    });
  });
export type EntitlementAudit = z.infer<typeof EntitlementAudit>;

// ─── Review ──────────────────────────────────────────────────────────────────

export const REVIEW_VERDICTS = ['pass', 'redo', 'escalate'] as const;
export const ReviewVerdict = z.enum(REVIEW_VERDICTS);
export type ReviewVerdict = z.infer<typeof ReviewVerdict>;

/** Checks the read-only evidence verifier runs. */
export const EVIDENCE_FINDING_CODES = [
  'unsupported-claim',
  'contradicted-claim',
  'unverified-evidence-cited',
  'unsupported-recommendation',
  'picked-conflict-winner',
  'parcel-identity-mismatch',
  'jurisdiction-mismatch',
  'missing-evidence',
] as const;
/** Checks the legal and calibration judge runs. */
export const JUDGE_FINDING_CODES = [
  'authority-level',
  'effective-date',
  'approval-reasoning',
  'environmental-reasoning',
  'fact-inference-boundary',
  'timeline-calibration',
  'judge-failed',
] as const;
export const ReviewFindingCode = z.enum([...EVIDENCE_FINDING_CODES, ...JUDGE_FINDING_CODES]);
export type ReviewFindingCode = z.infer<typeof ReviewFindingCode>;

/** `note` is informational; `redo` needs a correction; `escalate` needs a person. */
export const FindingSeverity = z.enum(['note', 'redo', 'escalate']);
export type FindingSeverity = z.infer<typeof FindingSeverity>;

export const ReviewFinding = z.strictObject({
  findingId: Id,
  code: ReviewFindingCode,
  severity: FindingSeverity,
  fieldIds: z.array(Id).default([]),
  conclusionIds: z.array(Id).default([]),
  evidenceIds: z.array(Id).default([]),
  detail: Text(2048),
});
export type ReviewFinding = z.infer<typeof ReviewFinding>;

/**
 * What to redo, for whom. `research` goes back to the field's research
 * (a bounded retry of that field); `synthesis` rewrites the audit conclusion.
 */
export const CorrectionRequest = z.strictObject({
  correctionId: Id,
  findingId: Id,
  target: z.enum(['research', 'synthesis']),
  fieldId: Id,
  conclusionId: Id.optional(),
  instruction: Text(1024),
});
export type CorrectionRequest = z.infer<typeof CorrectionRequest>;

export const AuditReviewer = z.strictObject({
  kind: z.enum(['evidence-verifier', 'legal-judge']),
  name: Text(128),
  version: Text(64),
});
export type AuditReviewer = z.infer<typeof AuditReviewer>;

/** The verdict a set of findings implies: any escalate wins, then any redo. */
export function reviewVerdictFor(
  findings: readonly { severity: FindingSeverity }[],
): ReviewVerdict {
  if (findings.some((f) => f.severity === 'escalate')) return 'escalate';
  if (findings.some((f) => f.severity === 'redo')) return 'redo';
  return 'pass';
}

/** `audit-review-1`: one reviewer's verdict on one audit. */
export const AuditReview = z
  .strictObject({
    formatVersion: z.literal('audit-review-1'),
    reviewId: Id,
    taskId: RequestId,
    auditId: Id,
    reviewer: AuditReviewer,
    reviewedOn: IsoDate,
    verdict: ReviewVerdict,
    findings: z.array(ReviewFinding),
    corrections: z.array(CorrectionRequest),
  })
  .superRefine((review, ctx) => {
    if (review.verdict !== reviewVerdictFor(review.findings))
      ctx.addIssue({
        code: 'custom',
        path: ['verdict'],
        message: `verdict must be ${reviewVerdictFor(review.findings)} for these findings`,
      });
    const findings = new Map(review.findings.map((f) => [f.findingId, f]));
    if (findings.size !== review.findings.length)
      ctx.addIssue({ code: 'custom', path: ['findings'], message: 'duplicate findingId' });
    const corrected = new Set<string>();
    review.corrections.forEach((c, i) => {
      const finding = findings.get(c.findingId);
      if (finding === undefined || finding.severity !== 'redo')
        ctx.addIssue({
          code: 'custom',
          path: ['corrections', i, 'findingId'],
          message: 'a correction must answer a redo finding',
        });
      corrected.add(c.findingId);
    });
    review.findings.forEach((f, i) => {
      if (f.severity === 'redo' && !corrected.has(f.findingId))
        ctx.addIssue({
          code: 'custom',
          path: ['findings', i],
          message: 'a redo finding needs at least one correction request',
        });
    });
  });
export type AuditReview = z.infer<typeof AuditReview>;
