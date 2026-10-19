/**
 * VerificationAssessment: the non-canonical record the Verification role
 * produces for one candidate packet. Verification re-runs deterministic
 * derivations and checks candidates against their cited sources and the
 * catalog rules; its assessment is advisory state under verification/ — the
 * Workspace Lead consumes it, and deterministic compilation owns anything
 * downstream. Writing canonical evidence or output through this record is
 * impossible by construction: it carries verdicts, not adopted facts.
 *
 * Application-owned schema. It never imports from the harness.
 */
import { z } from 'zod';
import { Id, IsoDate } from './project-input.js';

/** How a check was performed. Deterministic methods are re-runnable. */
export const VERIFICATION_METHODS = [
  'derivation-recomputed',
  'source-consistency',
  'catalog-rule',
  'passage-support',
] as const;
export const VerificationMethod = z.enum(VERIFICATION_METHODS);
export type VerificationMethod = z.infer<typeof VerificationMethod>;

/** One check the verification role ran against a candidate. */
export const VerificationCheck = z.strictObject({
  checkId: Id,
  /** How the check was performed. */
  method: VerificationMethod,
  /** The proposed fact checked, when the check targets one fact. */
  subjectFactId: Id.optional(),
  /** What the check found. */
  passed: z.boolean(),
  /** What was re-run or compared, at summary level (no document contents). */
  note: z.string().trim().min(1).max(2048).optional(),
});
export type VerificationCheck = z.infer<typeof VerificationCheck>;

export const VERIFICATION_VERDICTS = ['verified', 'rejected', 'needs-review'] as const;
export const VerificationVerdict = z.enum(VERIFICATION_VERDICTS);
export type VerificationVerdict = z.infer<typeof VerificationVerdict>;

/** The verification role's assessment of one candidate packet. */
export const VerificationAssessment = z.strictObject({
  recordVersion: z.literal(1),
  assessmentId: Id,
  taskId: Id,
  /** The Research Packet under review. */
  subjectPacketId: Id,
  verdict: VerificationVerdict,
  checks: z.array(VerificationCheck).min(1),
  /** The concrete role that produced the assessment (always "verification"). */
  assessedBy: z.string().trim().min(1).max(64),
  /** Free-text caveats for the Workspace Lead. */
  notes: z.string().trim().max(4096).optional(),
  createdAt: IsoDate,
});
export type VerificationAssessment = z.infer<typeof VerificationAssessment>;

/**
 * Cross-field validation: verdicts must agree with their checks.
 * - 'verified' requires every check to have passed.
 * - 'rejected' requires at least one failed check.
 * - 'needs-review' is unconstrained beyond carrying checks.
 */
export function validateVerificationAssessment(
  candidate: VerificationAssessment,
): VerificationAssessment {
  const failed = candidate.checks.filter((check) => !check.passed);
  if (candidate.verdict === 'verified' && failed.length > 0) {
    throw new Error(
      `verification assessment ${candidate.assessmentId} is 'verified' but ${failed.length} check(s) failed`,
    );
  }
  if (candidate.verdict === 'rejected' && failed.length === 0) {
    throw new Error(
      `verification assessment ${candidate.assessmentId} is 'rejected' but no check failed`,
    );
  }
  const checkIds = new Set(candidate.checks.map((check) => check.checkId));
  if (checkIds.size !== candidate.checks.length) {
    throw new Error(`verification assessment ${candidate.assessmentId} repeats a check id`);
  }
  return candidate;
}

/** Parse and validate a verification assessment from unknown JSON. */
export function parseVerificationAssessment(input: unknown): VerificationAssessment {
  return validateVerificationAssessment(VerificationAssessment.parse(input));
}
