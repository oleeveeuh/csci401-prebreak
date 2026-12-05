/**
 * VerificationAssessment: the non-canonical record the Verification role
 * produces for one candidate packet. Verification re-runs deterministic
 * derivations and checks candidates against their cited sources and the
 * catalog rules; its assessment is advisory state under verification/ — the
 * Workspace Lead consumes it, and deterministic compilation owns anything
 * downstream. Writing canonical evidence or output through this record is
 * impossible by construction: it carries verdicts, not adopted facts.
 *
 * PB-038 adds the deterministic claim-verification service contracts below:
 * `ClaimVerdict`, `ClaimVerificationRecord`, and the bridge
 * (`verificationVerdictFor` / `assessmentForSubject`) back onto this module's
 * advisory assessment shape, so consumers of the existing contract can read
 * PB-038 output without a new vocabulary.
 *
 * Application-owned schema. It never imports from the harness.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { Id, IsoDate } from './project-input.js';
import { RequestId } from './research-request.js';
import { FindingValue } from './finding.js';
import { ResolutionStatus } from './evidence.js';
import {
  ExtractionSnapshotPath,
  OcrSnapshotPath,
  identityHash,
  stableStringify,
} from './document-research.js';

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

// ---------------------------------------------------------------------------
// PB-038: deterministic research-claim verification.
//
// The advisory assessment above records what a verification ROLE concluded;
// the record below is what a deterministic SERVICE proves. The existing
// three-value verdict cannot say WHY a claim failed, so the service carries
// the finer-grained internal verdict required by PB-038 and bridges onto the
// advisory contract at the boundary. The stakeholder finding-status enum is
// deliberately untouched: a verification verdict is not a finding status.
// ---------------------------------------------------------------------------

/**
 * The service's internal verdict for one claim (a proposed fact, a conflict
 * candidate, or a packet's value claim):
 *
 * - `verified` — every required support is present: identities, hash-bound
 *   artifact retrieval, verbatim quotation, typed-value rules, and an
 *   explicit support review that asserts the passage supports the field —
 *   or, for a saved lookup record (PB-058), a re-derivation of the value
 *   from the hash-checked record by an injected record reader — or, for a
 *   value computed in code (PB-057), a re-run of its arithmetic from inputs
 *   an injected re-deriver confirmed in stored evidence.
 * - `unsupported` — the evidence was retrieved but does not carry the claim:
 *   the passage is not a verbatim quote of the cited locator, the value is
 *   not in the passage, a typed mapping disagrees, or the support review
 *   found the passage insufficient.
 * - `contradicted` — the evidence supports an incompatible value (per the
 *   support review). Never resolved into a winner.
 * - `unverifiable` — support could not be established: the source, artifact,
 *   or locator could not be retrieved reliably (hash mismatch, unknown
 *   document, non-document source, unresolvable locator), the text comes
 *   from a low-confidence OCR page, no support reviewer was configured, or
 *   the claim is outside the task's requested scope.
 */
export const CLAIM_VERIFICATION_VERDICTS = [
  'verified',
  'unsupported',
  'contradicted',
  'unverifiable',
] as const;
export const ClaimVerdict = z.enum(CLAIM_VERIFICATION_VERDICTS);
export type ClaimVerdict = z.infer<typeof ClaimVerdict>;

const Sha256Hex = z.string().regex(/^[a-f0-9]{64}$/, 'must be a lowercase hex sha256');

/** One explicit typed value a caller asks the service to check against evidence. */
export const TypedValueMapping = z.strictObject({
  evidenceId: Id,
  value: FindingValue,
});
export type TypedValueMapping = z.infer<typeof TypedValueMapping>;

/** Identity of the injected support reviewer, hashed into run identities. */
export const SupportReviewerIdentity = z.strictObject({
  name: z.string().trim().min(1).max(128),
  version: z.string().trim().min(1).max(64),
});
export type SupportReviewerIdentity = z.infer<typeof SupportReviewerIdentity>;

/**
 * What a candidate's verdict rests on (PB-058):
 *
 * - `document-passage` — a verbatim passage of a manifest-confirmed document,
 *   whose support for the field an injected reviewer judged.
 * - `saved-record` — a hash-checked lookup record saved before the run
 *   (a County or FEMA layer export). An injected record reader re-derived the
 *   value from that record; no reviewer judged it.
 * - `request` — the value was supplied by the request itself. It is checked
 *   against the request and is never verified by that alone.
 * - `derivation` (PB-057) — a value computed in code from cited inputs. An
 *   injected re-deriver re-ran its rule from inputs confirmed in stored
 *   evidence; no reviewer judged it, and no verbatim check applies.
 */
export const CLAIM_BASES = ['document-passage', 'saved-record', 'request', 'derivation'] as const;
export const ClaimBasis = z.enum(CLAIM_BASES);
export type ClaimBasis = z.infer<typeof ClaimBasis>;

/** The service's verdict for one proposed fact (one evidence item). */
export const CandidateVerification = z.strictObject({
  /** The evidence item carrying the fact, when one was stored. */
  evidenceId: Id.optional(),
  factId: Id,
  sourceId: Id,
  /** The cited locator, when the fact carried one. */
  locator: z.string().trim().max(512).optional(),
  /** True when the passage comes from a PB-023 page flagged low-confidence. */
  lowConfidenceOcr: z.boolean(),
  /** What the verdict rests on; absent on records written before PB-058. */
  basis: ClaimBasis.optional(),
  /**
   * PB-057: `false` on a quotation that states no value for the field (its
   * value is the whole quoted passage and no typed value was mapped to it)
   * and passed every deterministic check. It
   * was not sent for support review, its verdict is `unverifiable`, and it
   * does not set the subject's verdict. Absent on every other candidate,
   * including a quotation that failed a deterministic check: that one keeps
   * its verdict and counts as before.
   */
  claimsValue: z.literal(false).optional(),
  verdict: ClaimVerdict,
  checks: z.array(VerificationCheck).min(1),
});
export type CandidateVerification = z.infer<typeof CandidateVerification>;

/** The service's verdict for one conflict record. Conflicts are preserved, never won. */
export const ConflictVerification = z.strictObject({
  conflictId: Id,
  verdict: ClaimVerdict,
  checks: z.array(VerificationCheck).min(1),
});
export type ConflictVerification = z.infer<typeof ConflictVerification>;

/**
 * The service's verdict for one requested catalog field: every evidence item
 * proposed for it, every stored conflict on it, and — when a packet carries
 * the field — the packet's own value and status claims. Fields with no
 * stored claims produce no subject at all.
 */
export const SubjectVerification = z.strictObject({
  subjectId: Id,
  /** Packets covering this field, sorted; empty when only unpacked evidence exists. */
  packetIds: z.array(Id).default([]),
  /** The packet status whose rules were applied, when a packet carries one. */
  resolutionStatus: ResolutionStatus.optional(),
  verdict: ClaimVerdict,
  candidates: z.array(CandidateVerification).default([]),
  conflicts: z.array(ConflictVerification).default([]),
  /** Packet-level checks: status form, value anchoring, typed mappings. */
  checks: z.array(VerificationCheck).default([]),
  notes: z.array(z.string().max(2048)).default([]),
});
export type SubjectVerification = z.infer<typeof SubjectVerification>;

/** Per-verdict tally over subjects, for quick reading; derivable from `subjects`. */
export const ClaimVerificationCounts = z.strictObject({
  subjects: z.number().int().nonnegative(),
  verified: z.number().int().nonnegative(),
  unsupported: z.number().int().nonnegative(),
  contradicted: z.number().int().nonnegative(),
  unverifiable: z.number().int().nonnegative(),
});
export type ClaimVerificationCounts = z.infer<typeof ClaimVerificationCounts>;

/**
 * `claim-verification-1`: the immutable, content-addressed output of one
 * deterministic verification run. It reads PB-021 proposals and the reused
 * PB-020/PB-023 artifacts; it never rewrites, deletes, or upgrades either,
 * and it never touches PB-019 exports. Runtime measurements (duration, token
 * usage) are absent by construction so repeated verification of unchanged
 * inputs reproduces the same record bytes, the same `verificationId`, and the
 * same artifact path.
 */
export const ClaimVerificationRecord = z.strictObject({
  formatVersion: z.literal('claim-verification-1'),
  recordVersion: z.literal(1),
  /** Deterministic function of the run inputs below, never of the wall clock. */
  verificationId: Id,
  taskId: RequestId,
  /** SHA-256 of the canonical evidence-store state the run read. */
  stateSha256: Sha256Hex,
  /** The hash-bound PB-020 snapshot every document locator was resolved against. */
  extractionPath: ExtractionSnapshotPath,
  /** The hash-bound PB-023 snapshot, exactly when OCR ran for this task. */
  ocrPath: OcrSnapshotPath.nullable(),
  /** Explicit typed values the caller asked the service to check, sorted by evidence ID. */
  typedValueMappings: z.array(TypedValueMapping).default([]),
  /** The injected support reviewer, or null: support is never asserted without one. */
  reviewer: SupportReviewerIdentity.nullable(),
  /**
   * The injected saved-record reader (PB-058), when one was configured. Without one, a claim
   * citing a lookup record stays unverifiable.
   */
  recordReader: SupportReviewerIdentity.optional(),
  /**
   * The injected derivation re-deriver (PB-057), when one was configured.
   * Without one, a value computed in code stays unverifiable.
   */
  rederiver: SupportReviewerIdentity.optional(),
  /**
   * Packets the caller declared replaced by a later attempt at the same
   * field (a Lead retry), sorted. They and their facts were set aside, not
   * verified; present only when the caller named any.
   */
  supersededPacketIds: z.array(Id).optional(),
  /** The run's date, caller-supplied; never defaulted from the wall clock. */
  verifiedOn: IsoDate,
  subjects: z.array(SubjectVerification).default([]),
  counts: ClaimVerificationCounts,
  /**
   * Stored source IDs that no confirmed workspace document backs — external
   * databases, scout-proposed sources, or stale citations. Claims citing
   * them are unverifiable here; retrieving and judging those sources is
   * PB-039's job, never PB-038's.
   */
  unresolvedSourceIds: z.array(Id).default([]),
  limitations: z.array(z.string().max(2048)).default([]),
});
export type ClaimVerificationRecord = z.infer<typeof ClaimVerificationRecord>;

/**
 * The deterministic verification ID: a pure function of everything the
 * verdict depends on. Same task, state, artifacts, mappings, reviewer, and
 * date => same ID; any change => a different record, never an overwrite.
 *
 * The hash covers the FULL recursive structure of the inputs (stable
 * key-order-insensitive JSON), so nested identity — the reviewer's name and
 * version, every typed mapping's value — participates. A whitelisting
 * replacer such as `identityHash` would flatten nested objects to `{}` and
 * make different reviewers collide.
 */
export function claimVerificationId(inputs: {
  taskId: string;
  stateSha256: string;
  extractionPath: string;
  ocrPath: string | null;
  typedValueMappings: TypedValueMapping[];
  reviewer: SupportReviewerIdentity | null;
  recordReader?: SupportReviewerIdentity | null;
  rederiver?: SupportReviewerIdentity | null;
  supersededPacketIds?: readonly string[];
  verifiedOn: string;
}): string {
  const digest = createHash('sha256')
    .update(
      stableStringify({
        taskId: inputs.taskId,
        stateSha256: inputs.stateSha256,
        extractionPath: inputs.extractionPath,
        ocrPath: inputs.ocrPath,
        typedValueMappings: inputs.typedValueMappings,
        reviewer: inputs.reviewer,
        // Only present when injected, so records without a reader keep their IDs.
        ...(inputs.recordReader ? { recordReader: inputs.recordReader } : {}),
        // Likewise for the re-deriver (PB-057).
        ...(inputs.rederiver ? { rederiver: inputs.rederiver } : {}),
        // Likewise for superseded packets: only when the caller named any.
        ...(inputs.supersededPacketIds !== undefined && inputs.supersededPacketIds.length > 0
          ? { supersededPacketIds: inputs.supersededPacketIds }
          : {}),
        verifiedOn: inputs.verifiedOn,
      }),
    )
    .digest('hex');
  return `claim-verify-${digest.slice(0, 16)}`;
}

/**
 * Cross-validation for a verification record: counts must match the
 * subjects, `verified` requires every check to have passed, every other
 * verdict requires at least one failed check (so a verdict always names its
 * evidence), check IDs never repeat inside a subject, and candidate IDs are
 * unique per subject.
 */
export function validateClaimVerificationRecord(
  candidate: ClaimVerificationRecord,
): ClaimVerificationRecord {
  const issues: string[] = [];
  const counts: ClaimVerificationCounts = {
    subjects: candidate.subjects.length,
    verified: 0,
    unsupported: 0,
    contradicted: 0,
    unverifiable: 0,
  };
  const tally = (verdict: ClaimVerdict): void => {
    counts[verdict] += 1;
  };
  for (const subject of candidate.subjects) {
    tally(subject.verdict);
    const checks = [
      ...subject.checks,
      ...subject.candidates.flatMap((candidate_) => candidate_.checks),
      ...subject.conflicts.flatMap((conflict) => conflict.checks),
    ];
    if (checks.length === 0) issues.push(`subject ${subject.subjectId} carries no checks`);
    const checkIds = new Set<string>();
    for (const check of checks) {
      if (checkIds.has(check.checkId)) {
        issues.push(`subject ${subject.subjectId} repeats check ${check.checkId}`);
      }
      checkIds.add(check.checkId);
    }
    // A request value restating a verified value (PB-058) and a quotation that
    // claims no value (PB-057) are set aside: their own failed checks do not
    // set the field's verdict.
    const setAside = setAsideCandidates(subject);
    const failed = [
      ...subject.checks,
      ...subject.candidates
        .filter((candidate_) => !setAside.has(candidate_))
        .flatMap((candidate_) => candidate_.checks),
      ...subject.conflicts.flatMap((conflict) => conflict.checks),
    ].filter((check) => !check.passed);
    if (subject.verdict === 'verified' && failed.length > 0) {
      issues.push(`subject ${subject.subjectId} is verified but ${failed.length} check(s) failed`);
    }
    if (subject.verdict !== 'verified' && checks.length > 0 && failed.length === 0) {
      issues.push(`subject ${subject.subjectId} is ${subject.verdict} but no check failed`);
    }
    const factIds = new Set<string>();
    const conflictIds = new Set<string>();
    for (const candidateVerdict of subject.candidates) {
      if (factIds.has(candidateVerdict.factId)) {
        issues.push(`subject ${subject.subjectId} repeats fact ${candidateVerdict.factId}`);
      }
      factIds.add(candidateVerdict.factId);
      if (candidateVerdict.claimsValue === false && candidateVerdict.verdict !== 'unverifiable') {
        issues.push(
          `candidate ${candidateVerdict.factId} claims no value but is ${candidateVerdict.verdict}`,
        );
      }
      const candidateFailed = candidateVerdict.checks.filter((check) => !check.passed);
      if (candidateVerdict.verdict === 'verified' && candidateFailed.length > 0) {
        issues.push(`candidate ${candidateVerdict.factId} is verified but has failed checks`);
      }
      if (candidateVerdict.verdict !== 'verified' && candidateFailed.length === 0) {
        issues.push(
          `candidate ${candidateVerdict.factId} is ${candidateVerdict.verdict} but no check failed`,
        );
      }
    }
    for (const conflict of subject.conflicts) {
      if (conflictIds.has(conflict.conflictId)) {
        issues.push(`subject ${subject.subjectId} repeats conflict ${conflict.conflictId}`);
      }
      conflictIds.add(conflict.conflictId);
      const conflictFailed = conflict.checks.filter((check) => !check.passed);
      if (conflict.verdict === 'verified' && conflictFailed.length > 0) {
        issues.push(`conflict ${conflict.conflictId} is verified but has failed checks`);
      }
      if (conflict.verdict !== 'verified' && conflictFailed.length === 0) {
        issues.push(`conflict ${conflict.conflictId} is ${conflict.verdict} but no check failed`);
      }
    }
  }
  if (
    counts.verified + counts.unsupported + counts.contradicted + counts.unverifiable !==
    counts.subjects
  ) {
    issues.push('verdict counts do not add up to the subject count');
  }
  for (const key of ['verified', 'unsupported', 'contradicted', 'unverifiable'] as const) {
    if (candidate.counts[key] !== counts[key]) {
      issues.push(`counts.${key} is ${candidate.counts[key]}, expected ${counts[key]}`);
    }
  }
  if (candidate.counts.subjects !== counts.subjects) {
    issues.push(`counts.subjects is ${candidate.counts.subjects}, expected ${counts.subjects}`);
  }
  if (issues.length > 0) {
    throw new Error(
      `claim verification record ${candidate.verificationId} is inconsistent: ${issues.join('; ')}`,
    );
  }
  return candidate;
}

/**
 * The candidates that do not set a subject's verdict:
 *
 * - PB-058: the request-basis candidates of a verified subject whose value
 *   another, non-request candidate verified (none unless the subject is
 *   verified);
 * - PB-057: every quotation marked `claimsValue: false`, which states no value
 *   for the field and was checked for source and wording only.
 */
export function setAsideCandidates(
  subject: SubjectVerification,
): ReadonlySet<CandidateVerification> {
  const setAside = new Set(subject.candidates.filter((entry) => entry.claimsValue === false));
  if (subject.verdict !== 'verified') return setAside;
  const verifiedFacts = subject.candidates.filter(
    (entry) => entry.verdict === 'verified' && entry.basis !== 'request',
  );
  if (verifiedFacts.length === 0) return setAside;
  for (const entry of subject.candidates) {
    if (entry.basis === 'request' && entry.verdict !== 'verified') setAside.add(entry);
  }
  return setAside;
}

/** Parse and validate a claim verification record from unknown JSON. */
export function parseClaimVerificationRecord(input: unknown): ClaimVerificationRecord {
  return validateClaimVerificationRecord(ClaimVerificationRecord.parse(input));
}

/**
 * Bridge onto the advisory assessment verdict: `verified` stays verified;
 * `unsupported` and `contradicted` are rejections; `unverifiable` needs
 * review. The advisory vocabulary keeps its meaning — the internal verdict
 * carries the detail.
 */
export function verificationVerdictFor(claim: ClaimVerdict): VerificationVerdict {
  switch (claim) {
    case 'verified':
      return 'verified';
    case 'unverifiable':
      return 'needs-review';
    default:
      return 'rejected';
  }
}

/**
 * The advisory `VerificationAssessment` for one packet-backed subject, so
 * the Workspace Lead can consume PB-038 output through the existing contract.
 * Returns undefined for subjects with no packet: the assessment shape is
 * defined by the packet it reviews, and unpacked evidence has none.
 */
export function assessmentForSubject(
  record: ClaimVerificationRecord,
  subject: SubjectVerification,
): VerificationAssessment | undefined {
  const packetId = subject.packetIds[0];
  if (packetId === undefined) return undefined;
  const setAside = setAsideCandidates(subject);
  const checks: VerificationCheck[] = [
    ...subject.checks,
    ...subject.candidates
      .filter((entry) => !setAside.has(entry))
      .flatMap((candidateVerdict) =>
        candidateVerdict.checks.map((check) => ({
          ...check,
          subjectFactId: candidateVerdict.factId,
        })),
      ),
    ...subject.conflicts.flatMap((conflict) => conflict.checks),
  ];
  return validateVerificationAssessment({
    recordVersion: 1,
    assessmentId: `assessment-${identityHash({ verificationId: record.verificationId, subjectId: subject.subjectId })}`,
    taskId: record.taskId,
    subjectPacketId: packetId,
    verdict: verificationVerdictFor(subject.verdict),
    checks,
    assessedBy: 'verification',
    ...(subject.notes.length > 0
      ? // The advisory notes field is capped at 4096 chars; long verification
        // notes are truncated, never dropped, so the bridge always parses.
        { notes: subject.notes.join(' ').slice(0, 4096) }
      : {}),
    createdAt: record.verifiedOn,
  });
}
