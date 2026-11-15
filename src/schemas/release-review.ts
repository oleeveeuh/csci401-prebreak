/**
 * PB-042: the provisional review-gate contract for the PB-041 audit boundary.
 *
 * PB-041 (audited review and correction loop) is NOT available on this
 * branch: its phase 1 lives on an unmerged branch, and its final record
 * shapes may still change. This module is the smallest typed boundary the
 * verified-release stage needs, so PB-042 can be finished now and the real
 * PB-041 reader can replace the injected adapter later without touching the
 * release gates.
 *
 * A `ReleaseReviewBundle` carries the release decision for one candidate:
 * task/request/evidence/verification identity, the two reviewer verdicts
 * PB-041 produces (evidence verifier, legal and calibration judge), the
 * correction-loop outcome, and immutable references to the artifacts the
 * verdicts rest on. The vocabulary deliberately mirrors PB-041 phase 1:
 * reviewer kinds `evidence-verifier` / `legal-judge`, review verdicts
 * `pass` / `redo` / `escalate`.
 *
 * Fail-closed by construction:
 *
 * - Every identity field is required and hash-bound; a bundle that names a
 *   different task, request, evidence state, verification record, or
 *   candidate is rejected before it can influence a release.
 * - A bundle's artifact references must name exactly the stage patterns
 *   PB-041 publishes, and each reference's path-embedded hash must equal its
 *   recorded content hash — a reference that names one artifact and hashes
 *   another does not parse.
 * - `budget-limited` marks a review run that stopped early on its review
 *   budget: it is never a pass, and PB-042 reports it as its own outcome.
 * - There is no "absent means fine" anywhere: a reader that finds no bundle
 *   returns the explicit `review-unavailable` outcome, and PB-042's
 *   production default has no reader at all.
 *
 * This schema validates the BUNDLE only. The PB-041 artifacts it references
 * are bound by content hash; interpreting those records is the real
 * adapter's job after PB-041 lands (see docs/verified-release.md).
 *
 * Application-owned schema. It never imports from the harness.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { RequestId } from './research-request.js';
import { Id } from './project-input.js';
import { SupportReviewerIdentity } from './verification.js';
import { stableStringify } from './document-research.js';

const Sha256Hex = z.string().regex(/^[a-f0-9]{64}$/, 'must be a lowercase hex sha256');
const Text = (max: number) => z.string().trim().min(1).max(max);

/** Artifact paths must name exactly the stage patterns PB-041 publishes. */
export const VERIFICATION_ARTIFACT_PATTERN = /^verification\/claim-([a-f0-9]{64})\.json$/;
export const AUDIT_ARTIFACT_PATTERN = /^audit\/audit-([a-f0-9]{64})\.json$/;
export const REVIEW_ARTIFACT_PATTERN = /^audit\/review-([a-f0-9]{64})\.json$/;

/** One immutable artifact a verdict rests on: stage-shaped path + content hash. */
const ArtifactReference = (pattern: RegExp, label: string) =>
  z.strictObject({
    /** Workspace-relative artifact path whose embedded hash binds its bytes. */
    path: z.string().refine((value) => pattern.test(value), {
      message: `${label} must match ${pattern.source}`,
    }),
    /** SHA-256 of the referenced artifact's bytes; re-checked against the file at release time. */
    sha256: Sha256Hex,
  });
type ArtifactReference = z.infer<ReturnType<typeof ArtifactReference>>;

export const REVIEWER_KINDS = ['evidence-verifier', 'legal-judge'] as const;

/**
 * The verdict one PB-041 reviewer reached, with the immutable references it
 * rests on. `budgetLimited` marks a review run that stopped early on its
 * review budget (a PB-041 phase-2 concern kept in the contract now): a
 * budget-limited review is never a pass.
 */
export const ReviewerOutcome = z.strictObject({
  reviewerKind: z.enum(REVIEWER_KINDS),
  reviewer: SupportReviewerIdentity,
  verdict: z.enum(['pass', 'redo', 'escalate']),
  budgetLimited: z.boolean().default(false),
  /** The PB-041 review artifact that carries this verdict. */
  review: ArtifactReference(REVIEW_ARTIFACT_PATTERN, 'review path'),
  /** The audit the review judged. */
  audit: ArtifactReference(AUDIT_ARTIFACT_PATTERN, 'audit path'),
  /** Stated reason for the verdict, at summary level (no document contents). */
  rationale: Text(2048),
});
export type ReviewerOutcome = z.infer<typeof ReviewerOutcome>;

/**
 * Where the correction loop stands (PB-041 phase 2 routes redo corrections
 * through bounded retries). Release requires `complete`; `open` means
 * corrections were produced but not yet resolved; `budget-limited` means the
 * loop stopped on its retry budget; `not-required` means every review passed
 * and no corrections existed.
 */
export const CORRECTION_LOOP_OUTCOMES = [
  'complete',
  'open',
  'budget-limited',
  'not-required',
] as const;
export const CorrectionLoopOutcome = z.enum(CORRECTION_LOOP_OUTCOMES);
export type CorrectionLoopOutcome = z.infer<typeof CorrectionLoopOutcome>;

/**
 * `release-review-bundle-1`: the provisional PB-041 release-decision record.
 * The format version is deliberately PB-042's own: when PB-041 lands, the
 * real adapter maps its final records INTO this shape (or a successor
 * version registered exactly here), so the release gates never read PB-041
 * files directly.
 */
export const RELEASE_REVIEW_BUNDLE_FORMAT_VERSION = 'release-review-bundle-1';
export type ReleaseReviewBundleFormatVersion = typeof RELEASE_REVIEW_BUNDLE_FORMAT_VERSION;

export const ReleaseReviewBundle = z
  .strictObject({
    formatVersion: z.literal(RELEASE_REVIEW_BUNDLE_FORMAT_VERSION),
    /** Deterministic identity of the bundle (see releaseReviewBundleId). */
    bundleId: Id,
    taskId: RequestId,
    /** SHA-256 of the canonical request the reviewed run used. */
    requestSha256: Sha256Hex,
    /** SHA-256 of the canonical evidence-store state the reviews judged. */
    evidenceStateSha256: Sha256Hex,
    /** The PB-038 record the audit was built from. */
    verificationId: Id,
    verification: ArtifactReference(VERIFICATION_ARTIFACT_PATTERN, 'verification path'),
    /**
     * The candidate this verdict applies to, when the audit judged a prepared
     * response: the SHA-256 of the candidate's canonical public output. When
     * absent, binding falls back to the evidence/verification identity above;
     * PB-041 phase 1 audits evidence and verification only, so phase-1-derived
     * bundles legitimately omit it.
     */
    candidateOutputSha256: Sha256Hex.optional(),
    evidenceVerifier: ReviewerOutcome,
    legalJudge: ReviewerOutcome,
    correctionLoop: CorrectionLoopOutcome,
    /** Remaining limitations the reviewers recorded, carried verbatim. */
    limitations: z.array(Text(2048)).default([]),
    /** Pending human escalation, with its stated reason, when a reviewer escalated. */
    escalation: z
      .strictObject({ pending: z.boolean(), detail: Text(2048).optional() })
      .default({ pending: false }),
  })
  .superRefine((bundle, ctx) => {
    // Exactly one outcome per PB-041 reviewer role, in their fixed slots.
    if (
      bundle.evidenceVerifier.reviewerKind !== 'evidence-verifier' ||
      bundle.legalJudge.reviewerKind !== 'legal-judge'
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['evidenceVerifier'],
        message:
          'evidenceVerifier must carry the evidence-verifier outcome and legalJudge the legal-judge outcome',
      });
    }
    // Every artifact reference's path-embedded hash must equal the recorded
    // content hash, so no reference can name one artifact and hash another.
    for (const binding of REFERENCE_BINDINGS) {
      const reference = binding.reference(bundle);
      const embedded = /([a-f0-9]{64})\.json$/.exec(reference.path)?.[1];
      if (embedded !== reference.sha256) {
        ctx.addIssue({
          code: 'custom',
          path: [binding.at],
          message: `${binding.label} path hash does not match its recorded sha256`,
        });
      }
    }
    // Escalation is exactly the reviewers' escalate verdicts.
    const escalated =
      bundle.evidenceVerifier.verdict === 'escalate' || bundle.legalJudge.verdict === 'escalate';
    if (bundle.escalation.pending !== escalated) {
      ctx.addIssue({
        code: 'custom',
        path: ['escalation'],
        message: 'escalation.pending must be true exactly when a reviewer escalated',
      });
    }
    if (bundle.escalation.pending && bundle.escalation.detail === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['escalation'],
        message: 'a pending escalation must say what needs a person',
      });
    }
    // `not-required` means nothing needed correction, which contradicts any
    // non-passing review.
    if (bundle.correctionLoop === 'not-required' && !reviewerVerdictsPass(bundle)) {
      ctx.addIssue({
        code: 'custom',
        path: ['correctionLoop'],
        message: 'correctionLoop not-required is inconsistent with non-passing reviews',
      });
    }
    // A redo always needs a correction loop that is still working or finished.
    if (
      bundle.correctionLoop === 'not-required' &&
      (bundle.evidenceVerifier.budgetLimited || bundle.legalJudge.budgetLimited)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['correctionLoop'],
        message: 'a budget-limited review cannot leave the correction loop not-required',
      });
    }
    if (bundle.bundleId !== releaseReviewBundleId(bundle)) {
      ctx.addIssue({
        code: 'custom',
        path: ['bundleId'],
        message: 'bundleId is not the deterministic identity of this bundle',
      });
    }
  });

export type ReleaseReviewBundle = z.infer<typeof ReleaseReviewBundle>;

/**
 * Every artifact reference the bundle carries, with the path to report
 * issues against. Getters (evaluated lazily at parse time) so each entry
 * resolves to the reference itself — including the top-level `verification`
 * reference, which is not nested under a holder object.
 */
const REFERENCE_BINDINGS: ReadonlyArray<{
  reference: (bundle: ReleaseReviewBundle) => ArtifactReference;
  at: 'verification' | 'evidenceVerifier' | 'legalJudge';
  label: string;
}> = [
  { reference: (bundle) => bundle.verification, at: 'verification', label: 'verification' },
  {
    reference: (bundle) => bundle.evidenceVerifier.review,
    at: 'evidenceVerifier',
    label: 'evidence-verifier review',
  },
  {
    reference: (bundle) => bundle.evidenceVerifier.audit,
    at: 'evidenceVerifier',
    label: 'evidence-verifier audit',
  },
  {
    reference: (bundle) => bundle.legalJudge.review,
    at: 'legalJudge',
    label: 'legal-judge review',
  },
  {
    reference: (bundle) => bundle.legalJudge.audit,
    at: 'legalJudge',
    label: 'legal-judge audit',
  },
];

function reviewerVerdictsPass(bundle: ReleaseReviewBundle): boolean {
  return (
    bundle.evidenceVerifier.verdict === 'pass' &&
    !bundle.evidenceVerifier.budgetLimited &&
    bundle.legalJudge.verdict === 'pass' &&
    !bundle.legalJudge.budgetLimited
  );
}

/**
 * The bundle's deterministic identity: a pure function of everything the
 * release decision depends on. Same reviews over the same artifacts => the
 * same `bundleId` => byte-identical bundles; any changed verdict, reference,
 * limitation, or identity => a different bundle. Dates appear nowhere: the
 * PB-024 rule — never default to, or hash, the wall clock.
 */
export function releaseReviewBundleId(bundle: ReleaseReviewBundle): string {
  const digest = createHash('sha256')
    .update(
      stableStringify({
        taskId: bundle.taskId,
        requestSha256: bundle.requestSha256,
        evidenceStateSha256: bundle.evidenceStateSha256,
        verificationId: bundle.verificationId,
        verification: bundle.verification,
        candidateOutputSha256: bundle.candidateOutputSha256 ?? null,
        evidenceVerifier: {
          reviewerKind: bundle.evidenceVerifier.reviewerKind,
          reviewer: bundle.evidenceVerifier.reviewer,
          verdict: bundle.evidenceVerifier.verdict,
          budgetLimited: bundle.evidenceVerifier.budgetLimited ?? false,
          review: bundle.evidenceVerifier.review,
          audit: bundle.evidenceVerifier.audit,
        },
        legalJudge: {
          reviewerKind: bundle.legalJudge.reviewerKind,
          reviewer: bundle.legalJudge.reviewer,
          verdict: bundle.legalJudge.verdict,
          budgetLimited: bundle.legalJudge.budgetLimited ?? false,
          review: bundle.legalJudge.review,
          audit: bundle.legalJudge.audit,
        },
        correctionLoop: bundle.correctionLoop,
        limitations: bundle.limitations,
      }),
    )
    .digest('hex');
  return `release-review-${digest.slice(0, 16)}`;
}

/** True when the bundle clears every PB-041 requirement PB-042 enforces. */
export function reviewBundlePasses(bundle: ReleaseReviewBundle): boolean {
  const loopPass = bundle.correctionLoop === 'complete' || bundle.correctionLoop === 'not-required';
  return reviewerVerdictsPass(bundle) && loopPass && !bundle.escalation.pending;
}

/**
 * The release-facing summary of one bundle: the most specific blocking
 * outcome (`escalate`, `budget-limited`, or `redo`) or `pass`, with one
 * human-readable issue per blocking fact.
 */
export function releaseVerdictFor(bundle: ReleaseReviewBundle): {
  verdict: 'pass' | 'redo' | 'escalate' | 'budget-limited';
  issues: string[];
} {
  const issues: string[] = [];
  for (const outcome of [bundle.evidenceVerifier, bundle.legalJudge]) {
    if (outcome.verdict !== 'pass')
      issues.push(`${outcome.reviewerKind} verdict: ${outcome.verdict} (${outcome.rationale})`);
    if (outcome.budgetLimited)
      issues.push(`${outcome.reviewerKind} review stopped on its review budget`);
  }
  if (bundle.correctionLoop === 'open')
    issues.push('the correction loop has unresolved corrections');
  if (bundle.correctionLoop === 'budget-limited')
    issues.push('the correction loop stopped on its retry budget');
  if (bundle.escalation.pending)
    issues.push(`escalation pending: ${bundle.escalation.detail ?? 'a reviewer escalated'}`);
  const budgetLimited =
    bundle.evidenceVerifier.budgetLimited ||
    bundle.legalJudge.budgetLimited ||
    bundle.correctionLoop === 'budget-limited';
  const escalated =
    bundle.escalation.pending ||
    bundle.evidenceVerifier.verdict === 'escalate' ||
    bundle.legalJudge.verdict === 'escalate';
  // Escalation is the most severe outcome and must not be masked by a
  // budget limit; both block release, and the issues list names every fact.
  const verdict: 'pass' | 'redo' | 'escalate' | 'budget-limited' = escalated
    ? 'escalate'
    : budgetLimited
      ? 'budget-limited'
      : reviewBundlePasses(bundle)
        ? 'pass'
        : 'redo';
  return { verdict, issues };
}

/**
 * Parse and validate a review bundle from unknown JSON. Malformed bundles
 * throw; the release stage converts that into a structured rejection.
 */
export function parseReleaseReviewBundle(input: unknown): ReleaseReviewBundle {
  return ReleaseReviewBundle.parse(input);
}
