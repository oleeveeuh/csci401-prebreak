/** PB-049 part B: the real `ReviewBundleReader` over PB-041's published records.
 *
 * PB-042's verified-release stage stops honestly at `review-unavailable`
 * without an injected reader. This adapter is the real one: it reads PB-041
 * phase 1's published artifacts — the audit (`audit/audit-<sha256>.json`)
 * and its two reviewer verdicts (`audit/review-<sha256>.json`) — through
 * their hash-bound readers (`readEntitlementAudit`, `readAuditReview`,
 * `readVerification`), and maps them into a `ReleaseReviewBundle`
 * (`src/schemas/release-review.ts`). The release stage re-validates the
 * bundle contract and re-checks every referenced file's bytes on every run,
 * so a faulty or stale adapter can never wave a bundle through.
 *
 * Discovery and binding:
 *
 * - PB-041 phase 2 first: a correction loop writes one audit per round, so
 *   when a `correction-loop-1` record ends on the query's verification, the
 *   loop's final round names the audit and the two reviews, and the bundle
 *   carries the loop's outcome. A continued loop supersedes the record it
 *   continues. Several current loops, an unreadable loop record, or a final
 *   round whose records do not belong together are `unavailable`: a loop
 *   record is never skipped, since it may hold the outcome that blocks the
 *   release. With no loop record for the verification, the rules below
 *   apply unchanged.
 * - The adapter is constructed with the workspace path; the release query
 *   carries the task and the PB-038 verification identity. The audit is the
 *   published record whose verification identity matches the query exactly;
 *   zero or several matches are `unavailable` (fail closed), never a guess.
 * - The two reviews must be exactly one per PB-041 reviewer kind for that
 *   audit; a missing or duplicated reviewer is `unavailable`.
 * - `requestSha256` is recomputed here exactly the way the release stage
 *   does (the canonical saved request), so a bundle built over different
 *   evidence cannot release this candidate; `evidenceStateSha256` comes
 *   from the PB-038 record the audit names.
 *
 * Phase-1 gaps, implemented as documented policy (docs/verified-release.md,
 * "After PB-041 lands") and recorded in the module contract, not hidden:
 *
 * - `budgetLimited` is `false` on both reviewers: PB-041 phase 1 has no
 *   review-budget concept yet, so there is nothing to observe.
 * - Without a correction loop, `correctionLoop` is `not-required` when both
 *   reviewers pass and `open` otherwise; the release gate then refuses a
 *   non-passing bundle as its own outcome. With a loop, it is the loop's.
 * - `candidateOutputSha256` is omitted: phase 1 audits evidence and
 *   verification only, so binding falls back to the identity fields, which
 *   the release gate enforces.
 * - `rationale` is the joined finding details of that reviewer's review.
 *
 * Injected only — no default reader ships: the production path without this
 * adapter keeps stopping honestly at the review gate.
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { AUDIT_DIR, readAuditReview, readEntitlementAudit } from './entitlement-audit.js';
import {
  releaseReviewBundleId,
  VERIFICATION_ARTIFACT_PATTERN,
  type ReleaseReviewBundle,
  type ReviewerOutcome,
} from '../schemas/release-review.js';
import { type ReviewBundleReader, type ReviewBundleResult } from './verified-release.js';
import {
  artifactHash,
  canonicalJson,
  readHashBoundArtifact,
  readTaskContext,
} from './task-artifacts.js';
import { parseClaimVerificationRecord } from '../schemas/verification.js';
import { readCorrectionLoop } from './audit-correction-loop.js';
import type { CorrectionLoopOutcome, CorrectionLoopRecord } from '../schemas/correction-loop.js';

/** Where this adapter looks for PB-041's published records. */
const AUDIT_FILE = /^audit-([a-f0-9]{64})\.json$/;
const REVIEW_FILE = /^review-([a-f0-9]{64})\.json$/;
const LOOP_FILE = /^correction-loop-([a-f0-9]{64})\.json$/;

/** One review located on disk, with its content-addressed path. */
interface LocatedReview {
  review: ReturnType<typeof readAuditReview>;
  path: string;
  sha256: string;
}

/** The audit and reviews a bundle is mapped from, and the loop that chose them. */
interface Selection {
  audit: ReturnType<typeof readEntitlementAudit>;
  auditPath: string;
  auditSha256: string;
  byKind: Map<string, LocatedReview>;
  /** The PB-041 phase-2 correction loop's outcome, when a loop chose this round. */
  correctionLoop: CorrectionLoopOutcome | null;
  loopLimitations: string[];
}

/**
 * PB-041 phase 2: the current correction loop for this verification, if any.
 *
 * A loop writes one audit per round, so when loop records exist they, not
 * the audit files, say which round is final. Returns null when the task has
 * no loop record for this verification (the phase-1 path then applies), the
 * selection when exactly one current loop matches, and a reason (fail
 * closed) when a loop record cannot be read, several current loops match,
 * or the final round's records do not hold together.
 */
function locateCorrectionLoop(
  workspacePath: string,
  query: { taskId: string; verificationId: string; verificationSha256: string },
): Selection | { reason: string } | null {
  let names: string[];
  try {
    names = readdirSync(join(workspacePath, AUDIT_DIR)).filter((name) => LOOP_FILE.test(name));
  } catch {
    return null; // No audit directory: the phase-1 path reports it.
  }
  const loops: { record: CorrectionLoopRecord; path: string }[] = [];
  for (const name of names) {
    const path = `${AUDIT_DIR}/${name}`;
    try {
      loops.push({ record: readCorrectionLoop(workspacePath, query.taskId, path), path });
    } catch (cause) {
      // Unlike a stray audit, an unreadable loop record could hide the
      // outcome that should block this release, so it is never skipped.
      return {
        reason: `the correction-loop record ${path} is not readable: ${String(cause)}`,
      };
    }
  }
  const finalRound = (loop: CorrectionLoopRecord) => loop.rounds[loop.rounds.length - 1]!;
  const matching = loops.filter(
    ({ record }) => finalRound(record).verification.sha256 === query.verificationSha256,
  );
  // A continued loop supersedes the record it continues.
  const superseded = new Set(loops.flatMap(({ record }) => record.continuesFrom?.path ?? []));
  const current = matching.filter(({ path }) => !superseded.has(path));
  if (current.length === 0) return null;
  if (current.length > 1)
    return {
      reason: `${current.length} correction loops end on this verification; the release refuses to choose between them`,
    };
  const { record, path } = current[0]!;
  const last = finalRound(record);
  let audit: ReturnType<typeof readEntitlementAudit>;
  try {
    audit = readEntitlementAudit(workspacePath, query.taskId, last.audit.path);
  } catch (cause) {
    return { reason: `the final audit of ${path} is not readable: ${String(cause)}` };
  }
  if (
    audit.auditId !== last.audit.auditId ||
    audit.verificationId !== query.verificationId ||
    audit.verificationSha256 !== query.verificationSha256
  )
    return { reason: `the final audit of ${path} does not match this verification identity` };
  const byKind = new Map<string, LocatedReview>();
  for (const [kind, ref] of [
    ['evidence-verifier', last.evidenceReview],
    ['legal-judge', last.legalReview],
  ] as const) {
    let review: ReturnType<typeof readAuditReview>;
    try {
      review = readAuditReview(workspacePath, query.taskId, ref.path);
    } catch (cause) {
      return { reason: `the ${kind} review named by ${path} is not readable: ${String(cause)}` };
    }
    if (review.reviewer.kind !== kind || review.auditId !== audit.auditId)
      return { reason: `${path} names a ${kind} review that does not belong to its final audit` };
    byKind.set(kind, { review, path: ref.path, sha256: ref.sha256 });
  }
  return {
    audit,
    auditPath: last.audit.path,
    auditSha256: last.audit.sha256,
    byKind,
    correctionLoop: record.outcome,
    loopLimitations: record.limitations,
  };
}

/**
 * The real PB-041 phase-1 reader. Constructed per workspace; injected as the
 * release options' `reviewReader`.
 */
export class EntitlementReviewBundleReader implements ReviewBundleReader {
  constructor(private readonly workspacePath: string) {}

  loadReviewBundle(query: {
    taskId: string;
    requestSha256: string;
    evidenceStateSha256: string;
    verificationId: string;
    verificationSha256: string;
    candidateOutputSha256: string | null;
  }): ReviewBundleResult {
    const unavailable = (reason: string): ReviewBundleResult => ({ kind: 'unavailable', reason });
    // ── PB-041 phase 2: when a correction loop ends on this verification,
    // its final round is the one to release from. ──
    const looped = locateCorrectionLoop(this.workspacePath, query);
    if (looped !== null) {
      if ('reason' in looped) return unavailable(looped.reason);
      return this.bundleFrom(query, looped);
    }
    // ── Locate the audit whose verification identity matches the query. ──
    // Content-addressed names; the hash-bound reader re-proves each file's
    // bytes against its path before the record is trusted.
    let auditFiles: string[];
    try {
      auditFiles = readdirSync(join(this.workspacePath, AUDIT_DIR)).filter((name) =>
        AUDIT_FILE.test(name),
      );
    } catch {
      return unavailable(
        'no audit directory exists in this workspace: the PB-041 audit has not been run',
      );
    }
    const audits: {
      audit: ReturnType<typeof readEntitlementAudit>;
      path: string;
      sha256: string;
    }[] = [];
    for (const name of auditFiles) {
      const relativePath = `${AUDIT_DIR}/${name}`;
      const sha256 = AUDIT_FILE.exec(name)?.[1] ?? '';
      try {
        const audit = readEntitlementAudit(this.workspacePath, query.taskId, relativePath);
        if (
          audit.verificationId === query.verificationId &&
          audit.verificationSha256 === query.verificationSha256
        ) {
          audits.push({ audit, path: relativePath, sha256 });
        }
      } catch {
        // A foreign or unreadable audit file is not this candidate's audit;
        // the release stage's own reference re-check covers the rest.
      }
    }
    if (audits.length === 0) {
      return unavailable(
        'no published PB-041 audit matches this task and PB-038 verification identity',
      );
    }
    if (audits.length > 1) {
      return unavailable(
        `${audits.length} audits match this verification identity; the release refuses to choose between them`,
      );
    }
    const { audit, path: auditPath, sha256: auditSha256 } = audits[0]!;

    // ── Locate exactly one review per reviewer kind for this audit. ──
    let reviewFiles: string[];
    try {
      reviewFiles = readdirSync(join(this.workspacePath, AUDIT_DIR)).filter((name) =>
        REVIEW_FILE.test(name),
      );
    } catch (cause) {
      return unavailable(`the audit directory is not readable: ${String(cause)}`);
    }
    const byKind = new Map<string, LocatedReview>();
    for (const name of reviewFiles) {
      const relativePath = `${AUDIT_DIR}/${name}`;
      const sha256 = REVIEW_FILE.exec(name)?.[1] ?? '';
      let review: ReturnType<typeof readAuditReview>;
      try {
        review = readAuditReview(this.workspacePath, query.taskId, relativePath);
      } catch {
        continue; // Not this task's review, or its bytes no longer match its name.
      }
      if (review.auditId !== audit.auditId) continue;
      const kind = review.reviewer.kind;
      if (byKind.has(kind)) {
        return unavailable(
          `${kind} published ${byKind.size + 1} reviews for audit ${audit.auditId}; the release refuses to choose`,
        );
      }
      byKind.set(kind, { review, path: relativePath, sha256 });
    }
    const missing = (['evidence-verifier', 'legal-judge'] as const).filter(
      (kind) => !byKind.has(kind),
    );
    if (missing.length > 0) {
      return unavailable(
        `no ${missing.join(' and ')} review has been published for audit ${audit.auditId}`,
      );
    }

    return this.bundleFrom(query, {
      audit,
      auditPath,
      auditSha256,
      byKind,
      correctionLoop: null,
      loopLimitations: [],
    });
  }

  /** Map a selected audit and its two reviews into the release bundle. */
  private bundleFrom(query: { taskId: string }, selection: Selection): ReviewBundleResult {
    const unavailable = (reason: string): ReviewBundleResult => ({ kind: 'unavailable', reason });
    const { audit, auditPath, auditSha256, byKind } = selection;
    // ── Identity: recompute the request hash the way the release stage does,
    // and take the evidence-state hash from the PB-038 record the audit names. ──
    let requestSha256: string;
    let evidenceStateSha256: string;
    try {
      const { root, request } = readTaskContext(this.workspacePath, query.taskId);
      requestSha256 = artifactHash(canonicalJson(request));
      const verification = parseClaimVerificationRecord(
        readHashBoundArtifact(
          root,
          audit.verificationPath,
          VERIFICATION_ARTIFACT_PATTERN,
          z.unknown(),
        ),
      );
      if (verification.verificationId !== audit.verificationId) {
        return unavailable('the audit names a verification record whose identity does not match');
      }
      evidenceStateSha256 = verification.stateSha256;
    } catch (cause) {
      return unavailable(`the audit's verification record is not readable: ${String(cause)}`);
    }

    // ── Map the two reviews into the bundle's fixed slots. ──
    const evidenceVerifier = reviewerOutcome(
      byKind.get('evidence-verifier')!,
      auditPath,
      auditSha256,
    );
    const legalJudge = reviewerOutcome(byKind.get('legal-judge')!, auditPath, auditSha256);
    const bothPass = evidenceVerifier.verdict === 'pass' && legalJudge.verdict === 'pass';

    const bundle: ReleaseReviewBundle = {
      formatVersion: 'release-review-bundle-1',
      bundleId: '',
      taskId: audit.taskId,
      requestSha256,
      evidenceStateSha256,
      verificationId: audit.verificationId,
      verification: { path: audit.verificationPath, sha256: audit.verificationSha256 },
      // Phase 1 audits evidence and verification only, so the candidate hash
      // is omitted and binding falls back to the identity fields.
      evidenceVerifier,
      legalJudge,
      // A phase-2 loop's outcome is carried unchanged. Without one, the
      // phase-1 policy: reviews that passed need no corrections; anything
      // else leaves the loop open (the gate reports it as its own outcome).
      correctionLoop: selection.correctionLoop ?? (bothPass ? 'not-required' : 'open'),
      // The audit's recorded limitations, then the loop's, carried verbatim.
      limitations: [
        ...audit.limitations,
        ...selection.loopLimitations.filter((text) => !audit.limitations.includes(text)),
      ],
      escalation: escalationOf(evidenceVerifier, legalJudge, byKind),
    };
    return {
      kind: 'available',
      bundle: { ...bundle, bundleId: releaseReviewBundleId(bundle) },
    };
  }
}

/** Map one review into its fixed reviewer slot, with the phase-1 policy. */
function reviewerOutcome(
  located: LocatedReview,
  auditPath: string,
  auditSha256: string,
): ReviewerOutcome {
  const { review, path, sha256 } = located;
  const rationale = rationaleOf(review);
  return {
    reviewerKind: review.reviewer.kind,
    reviewer: { name: review.reviewer.name, version: review.reviewer.version },
    verdict: review.verdict,
    // Phase-1 policy: no review-budget concept exists yet, so there is
    // nothing to observe; a phase-2 budget maps here when it lands.
    budgetLimited: false,
    review: { path, sha256 },
    audit: { path: auditPath, sha256: auditSha256 },
    rationale,
  };
}

/** The reviewer's stated reason: the joined finding details, at summary level. */
function rationaleOf(review: ReturnType<typeof readAuditReview>): string {
  if (review.findings.length === 0) return 'no findings; the review found the audit sound.';
  const joined = review.findings.map((finding) => `${finding.code}: ${finding.detail}`).join(' | ');
  return joined.length > 2048 ? `${joined.slice(0, 2045)}...` : joined;
}

/** Escalation is exactly the reviewers' escalate verdicts, with their reasons. */
function escalationOf(
  evidenceVerifier: ReviewerOutcome,
  legalJudge: ReviewerOutcome,
  byKind: Map<string, LocatedReview>,
): { pending: boolean; detail?: string } {
  const escalating = [evidenceVerifier, legalJudge].filter(
    (outcome) => outcome.verdict === 'escalate',
  );
  if (escalating.length === 0) return { pending: false };
  const details = escalating
    .map((outcome) => {
      const findings = byKind
        .get(outcome.reviewerKind)!
        .review.findings.filter((finding) => finding.severity === 'escalate')
        .map((finding) => `${finding.code}: ${finding.detail}`);
      return `${outcome.reviewerKind}: ${findings.join(' | ') || outcome.rationale}`;
    })
    .join(' | ');
  return {
    pending: true,
    detail: details.length > 2048 ? `${details.slice(0, 2045)}...` : details,
  };
}
