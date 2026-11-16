/**
 * PB-041 (phase 2): the real `ReviewBundleReader` for PB-042's review gate.
 *
 * Maps one published correction-loop record into a `release-review-bundle-1`.
 * It reads the loop's final round, that round's audit and two reviews, and
 * the PB-038 record they rest on, all through their hash-bound readers.
 *
 * The reader reports what the records say and decides nothing. It never
 * picks a verdict, never upgrades a `redo`, and never fills in a missing
 * record: a loop record that is not there is `unavailable`, and an unreadable
 * or foreign one throws, which PB-042 reports as `review-reader-failed`. A
 * bundle for another task, request, evidence state, or verification is
 * returned as read, so PB-042's own identity checks reject it as
 * `review-mismatched` and name the difference.
 *
 * Mapping:
 * - `requestSha256`: the workspace's saved request, which the audit was
 *   built against (a request is fixed when its workspace is created).
 * - `evidenceStateSha256`: the PB-038 record's `stateSha256`. Every audit and
 *   review refuses to run unless the store still hashes to it.
 * - `budgetLimited`: false for both reviewers. Phase 1 reviews have no review
 *   budget; a judge over its conclusion limit escalates instead.
 * - `correctionLoop`: the loop record's outcome, unchanged.
 * - `escalation`: pending exactly when a final review escalated, with the
 *   escalating findings' details.
 * - `limitations`: the final audit's, then the loop's.
 * - `candidateOutputSha256`: omitted. PB-041 audits the evidence and the
 *   verification, not a prepared response.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { readAuditReview, readEntitlementAudit } from './entitlement-audit.js';
import { readCorrectionLoop } from './audit-correction-loop.js';
import type { ReviewBundleReader, ReviewBundleResult } from './verified-release.js';
import {
  artifactHash,
  canonicalJson,
  readHashBoundArtifact,
  readTaskContext,
} from './task-artifacts.js';
import {
  RELEASE_REVIEW_BUNDLE_FORMAT_VERSION,
  parseReleaseReviewBundle,
  releaseReviewBundleId,
  type ReleaseReviewBundle,
  type ReviewerOutcome,
} from '../schemas/release-review.js';
import type { AuditReview } from '../schemas/entitlement-audit.js';
import { parseClaimVerificationRecord } from '../schemas/verification.js';

const VERIFICATION_PATH = /^verification\/claim-([a-f0-9]{64})\.json$/;
const MAX_TEXT = 2048;

const clip = (text: string) => (text.length <= MAX_TEXT ? text : `${text.slice(0, MAX_TEXT - 1)}…`);

/** A one-line summary of a review's findings: counts by severity and code, never document text. */
function rationaleOf(review: AuditReview): string {
  if (review.findings.length === 0) return 'no findings';
  const counts = new Map<string, number>();
  for (const f of review.findings) {
    const key = `${f.severity} ${f.code}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const parts = [...counts.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, n]) => `${key} x${n}`);
  return clip(`findings: ${parts.join(', ')}`);
}

export interface ReviewBundleReaderOptions {
  /** The `audit/correction-loop-<sha256>.json` record to release from. */
  loopPath: string;
}

/** Build the PB-041 review reader for one task's correction loop. */
export function createReviewBundleReader(
  workspacePath: string,
  options: ReviewBundleReaderOptions,
): ReviewBundleReader {
  return {
    loadReviewBundle(query): ReviewBundleResult {
      const context = readTaskContext(workspacePath, query.taskId);
      if (!existsSync(join(context.root, options.loopPath)))
        return {
          kind: 'unavailable',
          reason: `no correction-loop record at ${options.loopPath}`,
        };
      const loop = readCorrectionLoop(workspacePath, query.taskId, options.loopPath);
      const last = loop.rounds[loop.rounds.length - 1]!;
      const audit = readEntitlementAudit(workspacePath, query.taskId, last.audit.path);
      const verification = parseClaimVerificationRecord(
        readHashBoundArtifact(context.root, audit.verificationPath, VERIFICATION_PATH, z.unknown()),
      );
      if (verification.verificationId !== audit.verificationId)
        throw new Error('the audit names a different verification record than the one at its path');

      const auditRef = { path: last.audit.path, sha256: last.audit.sha256 };
      const outcomeOf = (
        kind: ReviewerOutcome['reviewerKind'],
        ref: { path: string; sha256: string },
      ): { outcome: ReviewerOutcome; review: AuditReview } => {
        const review = readAuditReview(workspacePath, query.taskId, ref.path);
        if (review.reviewer.kind !== kind)
          throw new Error(`${ref.path} is a ${review.reviewer.kind} review, not ${kind}`);
        if (review.auditId !== audit.auditId) throw new Error(`${ref.path} reviews another audit`);
        return {
          review,
          outcome: {
            reviewerKind: kind,
            reviewer: { name: review.reviewer.name, version: review.reviewer.version },
            verdict: review.verdict,
            budgetLimited: false,
            review: { path: ref.path, sha256: ref.sha256 },
            audit: auditRef,
            rationale: rationaleOf(review),
          },
        };
      };
      const evidence = outcomeOf('evidence-verifier', last.evidenceReview);
      const legal = outcomeOf('legal-judge', last.legalReview);

      const escalations = [evidence.review, legal.review].flatMap((r) =>
        r.findings
          .filter((f) => f.severity === 'escalate')
          .map((f) => `${r.reviewer.kind} ${f.code}: ${f.detail}`),
      );
      const limitations = [...audit.limitations];
      for (const text of loop.limitations) if (!limitations.includes(text)) limitations.push(text);

      const draft: Omit<ReleaseReviewBundle, 'bundleId'> = {
        formatVersion: RELEASE_REVIEW_BUNDLE_FORMAT_VERSION,
        taskId: loop.taskId,
        requestSha256: artifactHash(canonicalJson(context.request)),
        evidenceStateSha256: verification.stateSha256,
        verificationId: verification.verificationId,
        verification: { path: audit.verificationPath, sha256: audit.verificationSha256 },
        evidenceVerifier: evidence.outcome,
        legalJudge: legal.outcome,
        correctionLoop: loop.outcome,
        limitations: limitations.map(clip),
        escalation:
          escalations.length > 0
            ? { pending: true, detail: clip(escalations.join('; ')) }
            : { pending: false },
      };
      const bundle = { ...draft, bundleId: '' } as ReleaseReviewBundle;
      bundle.bundleId = releaseReviewBundleId(bundle);
      return { kind: 'available', bundle: parseReleaseReviewBundle(bundle) };
    },
  };
}
