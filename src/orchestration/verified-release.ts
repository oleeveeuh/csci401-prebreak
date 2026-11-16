/**
 * PB-042: assemble, validate, and release the verified response.
 *
 * One orchestration entry point that turns an eligible PB-021 evidence state
 * into a comparison-ready PB-019 response, and returns it ONLY after every
 * release gate passes: contract validation (PB-005/PB-019), response
 * invariants, requested-field completion (PB-040), claim verification
 * (PB-038), and the audited review boundary (PB-041). Anything else returns
 * a structured rejection that names the failed gate and preserves every
 * record — research, evidence, verification, candidate, and prior exports.
 *
 * Boundaries, by construction:
 *
 * - It re-reads persisted state through the existing verified readers
 *   (`readTaskContext`, the PB-021 transaction chain, `readFieldCoverage`,
 *   hash-bound artifact reads) and never trusts caller-supplied summaries of
 *   it. Requested fields come from the saved request, not the caller.
 * - It does not decide findings, verify claims, judge audits, assemble a
 *   canonical dossier, publish to Prebreak, or manage any task queue. The
 *   caller prepares findings explicitly (the established
 *   decideFindings -> prepareEvidenceOutput path); PB-042 checks them.
 * - Its only write is the PB-019 candidate snapshot — PB-019's own
 *   immutable, content-addressed publication, reused unchanged. Rejected or
 *   not, nothing is deleted, rewritten, or silently replaced; repeated
 *   attempts from identical inputs reproduce the same snapshot bytes at the
 *   same path.
 * - Verification is not inferred from schema validity. A response that
 *   parses is still checked against the PB-038 record's verdicts; PB-038's
 *   documented export rule — `verified` is the only claim worth carrying
 *   into a dossier patch — is the value-claim gate. Honest limitation
 *   statuses (which PB-038 never verifies, by design) release only when
 *   their recorded support form held, and their substantive honesty is the
 *   review gate's question.
 * - The PB-041 boundary is injected (`reviewReader`). The production default
 *   has NO reader: the release stops honestly at the review gate with an
 *   explicit `review-unavailable` outcome, candidate preserved, until the
 *   real PB-041 adapter lands. No fixture, no mock, and no default ever
 *   manufactures a passing verdict — seeded review bundles exist only in
 *   tests and demonstrations that inject them explicitly.
 *
 * Determinism: the release decision is a pure function of the persisted
 * state plus the injected reader's answer. Wall-clock time appears nowhere.
 *
 * Application-owned orchestration. It never imports from the harness.
 */
import { z } from 'zod';
import { resolve } from 'node:path';
import { OutputValidationError, type ResearchOutput } from '../schemas/output.js';
import {
  containsPath,
  emitEvent,
  normalizeFailure,
  type DiagnosticRecorder,
  type EmitEventInput,
} from './diagnostics.js';
import type { NormalizedErrorCode } from '../schemas/diagnostics.js';
import {
  AUDIT_ARTIFACT_PATTERN,
  RELEASE_REVIEW_BUNDLE_FORMAT_VERSION,
  REVIEW_ARTIFACT_PATTERN,
  VERIFICATION_ARTIFACT_PATTERN,
  parseReleaseReviewBundle,
  releaseVerdictFor,
  reviewBundlePasses,
  type ReleaseReviewBundle,
  type ReleaseReviewBundleFormatVersion,
} from '../schemas/release-review.js';
import type { parseResearchRequest } from '../schemas/research-request.js';
import { Finding } from '../schemas/finding.js';
import { parseClaimVerificationRecord } from '../schemas/verification.js';
import { readEvidenceStoreFromContext, type EvidenceState } from '../evidence/store.js';
import { readFieldCoverage } from './field-coverage.js';
import type { FieldCoverage } from '../schemas/field-coverage.js';
import { checkFieldCoverage } from './field-completion.js';
import {
  artifactHash,
  canonicalJson,
  describeError,
  readArtifactBytes,
  readHashBoundArtifact,
  readTaskContext,
} from './task-artifacts.js';
import { buildResearchResult, saveResearchResult } from '../output/research-result.js';

/** The gates a release passes in order; a rejection names exactly one. */
export const RELEASE_GATES = [
  'workspace-context',
  'release-eligibility',
  'contract-validation',
  'response-invariants',
  'claim-verification',
  'candidate-publication',
  'review-gate',
] as const;
export type ReleaseGate = (typeof RELEASE_GATES)[number];

/** An immutable candidate snapshot preserved across a rejected release. */
export type PreservedCandidate = {
  relativePath: string;
  path: string;
  sha256: string;
  responseSha256: string;
};

/** The review-gate outcome of a rejection, when the review gate rejected. */
export type ReviewGateOutcome =
  | { outcome: 'unavailable'; reason: string }
  | { outcome: 'invalid'; issues: string[] }
  | { outcome: 'mismatched'; issues: string[] }
  | { outcome: 'not-passing'; verdict: 'redo' | 'escalate' | 'budget-limited'; issues: string[] };

/** A structured engine failure: which gate rejected, why, and what survives. */
export type ReleaseRejection = {
  status: 'rejected';
  /** The gate that rejected the release. */
  gate: ReleaseGate;
  /** Stable machine-readable reason, e.g. `review-unavailable`. */
  code: string;
  message: string;
  /** Per-item detail: affected field IDs, references, or rule violations. */
  issues: string[];
  /** The preserved candidate snapshot, exactly when one was published. */
  candidate: PreservedCandidate | null;
  /** The review outcome, exactly when the review gate rejected. */
  reviewOutcome: ReviewGateOutcome | null;
};

/** The released response plus the immutable references that make it auditable. */
export type ReleaseSuccess = {
  status: 'released';
  taskId: string;
  /** The wire response: PB-019's public output, exactly five properties. */
  response: ResearchOutput;
  /** The immutable `research-result-2` snapshot the response came from. */
  snapshot: { relativePath: string; path: string; sha256: string };
  /** SHA-256 of the canonical public response bytes. */
  responseSha256: string;
  /** The PB-038 record whose verdicts the claim gate checked. */
  verification: { verificationId: string; relativePath: string; sha256: string };
  /** The PB-041 bundle whose verdicts cleared the review gate. */
  reviewBundle: {
    bundleId: string;
    formatVersion: ReleaseReviewBundleFormatVersion;
  };
  /** SHA-256 of the canonical evidence state at release time. */
  evidenceStateSha256: string;
  /** True when an identical snapshot already existed (repeat-safe release). */
  repeated: boolean;
};

export type VerifiedReleaseOutcome = ReleaseSuccess | ReleaseRejection;

/**
 * INTEGRATION MARKER (PB-041) — the one place PB-041 connects.
 *
 * PB-041 is not available on this branch: its phase 1 is an unmerged PR, and
 * its final record shapes may still change. This interface is the entire
 * integration surface. After PB-041 lands, the follow-up is exactly:
 *
 *   1. implement `ReviewBundleReader` as a real adapter that reads the
 *      published PB-041 artifacts (audit + evidence-verifier review +
 *      legal-judge review + correction-loop state) through their hash-bound
 *      readers and maps them into a `ReleaseReviewBundle`
 *      (`src/schemas/release-review.ts`), updating the mapping if the final
 *      PB-041 schema renamed anything;
 *   2. inject that adapter at the call site(s) that build release options —
 *      no default reader ships here, and none may;
 *   3. add integration fixtures over real PB-041 records and rerun the
 *      release-gate suite (`tests/orchestration/verified-release.test.ts`,
 *      `tests/schemas/release-review.test.ts`) plus
 *      `pnpm verified-release:example`.
 *
 * Nothing else in PB-042 needs to change: every gate below already consumes
 * the bundle through this interface and fails closed without it.
 */
export interface ReviewBundleReader {
  /**
   * Load the review bundle for this release context, or report why none is
   * available. Implementations validate their own sources; the release
   * stage re-validates every identity binding and re-checks every referenced
   * artifact's content hash before trusting the verdicts.
   */
  loadReviewBundle(query: {
    taskId: string;
    requestSha256: string;
    evidenceStateSha256: string;
    verificationId: string;
    verificationSha256: string;
    /** The candidate's canonical output hash, exactly when one was published. */
    candidateOutputSha256: string | null;
  }): ReviewBundleResult;
}

/** What an injected reader returns: a bundle, or an explicit absence. */
export type ReviewBundleResult =
  { kind: 'available'; bundle: unknown } | { kind: 'unavailable'; reason: string };

/** Caller-supplied release options. Everything persisted is re-read here. */
export interface VerifiedReleaseOptions {
  /** Must match the saved request's taskId; anything else is a context rejection. */
  taskId: string;
  /**
   * The explicitly prepared findings (the established `PreparedResults`
   * shape: taskId, summary, dossierPatches, optional supportingPaths).
   * Prepared by the caller through the existing evidence-preparation path —
   * PB-042 never promotes a stored proposal into the response on its own.
   */
  prepared: unknown;
  /** The published PB-038 record this release must present: `verification/claim-<sha256>.json`. */
  verificationPath: string;
  /**
   * INTEGRATION MARKER (PB-041): the injected review-boundary reader. The
   * production default is undefined, and the release then stops honestly at
   * the review gate with `review-unavailable`. See `ReviewBundleReader` for
   * the exact post-PB-041 follow-up.
   */
  reviewReader?: ReviewBundleReader | undefined;
  /**
   * Diagnostic event recorder (PB-048). When set, every gate emits
   * started/completed events and every rejection emits a normalized
   * release-gate-failure event; a recorder failure never changes the
   * release outcome (diagnostics fail open).
   */
  diagnostics?: DiagnosticRecorder;
  /** Run identity carried on events for correlation. */
  runId?: string;
}

/** Finding statuses whose value claims must be PB-038-verified to export. */
const VALUE_STATUSES: ReadonlySet<Finding['status']> = new Set([
  'evidenced',
  'derived',
  'conflicting',
]);
/**
 * Honest limitation statuses: PB-038 never verifies a negative (by design),
 * so their gate is "the recorded support form held" — never
 * unsupported/contradicted — not a verified verdict.
 */
const LIMITATION_STATUSES: ReadonlySet<Finding['status']> = new Set([
  'not-found',
  'unavailable',
  'not-applicable',
  'requires-document',
]);

/**
 * Release-facing supporting-path stages: immutable evidence and extraction
 * artifacts a stakeholder may legitimately be pointed at. Audit, review,
 * verification, coverage, plan, input, and output-internal state are
 * internal workspace state; a supporting path into them is an invariant
 * violation, not a supporting reference.
 */
const SUPPORTING_PATH_STAGES: ReadonlyArray<string> = ['evidence/', 'research/'];
const INTERNAL_PATH_STAGES: ReadonlyArray<string> = [
  'audit/',
  'verification/',
  'coverage/',
  'output/',
  'plan/',
  'inputs/',
];

const reject = (
  gate: ReleaseGate,
  code: string,
  message: string,
  issues: string[] = [],
  candidate: PreservedCandidate | null = null,
  reviewOutcome: ReviewGateOutcome | null = null,
): ReleaseRejection => ({
  status: 'rejected',
  gate,
  code,
  message,
  issues,
  candidate,
  reviewOutcome,
});

/**
 * Map a release rejection's stable code onto the shared normalized-error
 * taxonomy (PB-048), so release-gate failures speak the same codes as every
 * other boundary's diagnostics.
 */
function releaseGateErrorCode(rejectionCode: string): NormalizedErrorCode {
  switch (rejectionCode) {
    case 'task-mismatch':
    case 'context-invalid':
      return 'workspace-invalid';
    case 'coverage-incomplete':
    case 'scope-ineligible':
      return 'scope-violation';
    case 'contract-invalid':
    case 'invariant-violated':
      return 'contract-invalid';
    case 'verification-record-unreadable':
    case 'claims-not-verified':
      return 'verification-failed';
    case 'verification-mismatch':
      return 'stale-artifact';
    case 'snapshot-publication-failed':
    case 'snapshot-diverged':
      return 'publication-failed';
    default:
      // review-unavailable, review-reader-failed, review-malformed,
      // review-mismatched, review-not-passing.
      return 'review-gate-failed';
  }
}

/** One exported finding with its patch context, for per-field gate checks. */
interface ExportedFinding {
  patchId: string;
  finding: Finding;
}

function exportedFindingsOf(output: ResearchOutput): ExportedFinding[] {
  return output.dossierPatches.flatMap((patch) =>
    patch.facts.map((finding) => ({ patchId: patch.id, finding })),
  );
}

/**
 * Assemble, validate, and — only when every gate passes — release the
 * verified response for one saved stakeholder task.
 *
 * Expected gate failures are returned as structured rejections, never
 * thrown; only genuinely unexpected internal errors propagate.
 */
export function releaseVerifiedResponse(
  workspacePath: string,
  options: VerifiedReleaseOptions,
): VerifiedReleaseOutcome {
  // ── Diagnostics (PB-048): gate-by-gate events, failures fail open ────────
  const redactRoots = [resolve(workspacePath)];
  const executionId = `release:${options.taskId}`;
  const emit = (input: Omit<EmitEventInput, 'redactRoots'>): void => {
    emitEvent(
      options.diagnostics,
      {
        ...input,
        redactRoots,
        taskId: options.taskId,
        executionId,
        stage: 'verified-release',
        ...(options.runId !== undefined ? { runId: options.runId } : {}),
      },
      () => new Date(),
    );
  };
  const emitGate = (gate: ReleaseGate, status: 'started' | 'completed'): void => {
    emit({
      severity: 'debug',
      category: 'release',
      code: status === 'started' ? 'release.gate.started' : 'release.gate.completed',
      status,
      operation: gate,
    });
  };
  const emitRejection = (gate: ReleaseGate, rejection: ReleaseRejection): ReleaseRejection => {
    emit({
      severity: 'warning',
      category: 'release',
      code: 'release.gate.rejected',
      status: 'rejected',
      operation: gate,
      ...(rejection.candidate !== null
        ? {
            artifact: {
              path: rejection.candidate.relativePath,
              sha256: rejection.candidate.sha256 || undefined,
            },
          }
        : {}),
      error: normalizeFailure({
        code: releaseGateErrorCode(rejection.code),
        cause:
          rejection.message +
          (rejection.issues.length > 0 ? ` (${rejection.issues.slice(0, 5).join('; ')})` : ''),
        stage: 'verified-release',
        operation: gate,
        // PB-042 never deletes: research, evidence, verification, and any
        // published candidate all survive a rejection.
        partialWorkPreserved: true,
        ...(rejection.candidate !== null
          ? {
              references: [
                {
                  path: rejection.candidate.relativePath,
                  ...(rejection.candidate.sha256 !== ''
                    ? { sha256: rejection.candidate.sha256 }
                    : {}),
                },
              ],
            }
          : {}),
        suggestedAction:
          gate === 'review-gate'
            ? 'follow the review verdict: redo the named work or escalate; the candidate is preserved'
            : `resolve the ${gate} gate's named issues and re-run the release`,
        redactRoots,
      }),
      detail: { rejectionCode: rejection.code, gate },
    });
    return rejection;
  };

  // ── Gate 1: workspace-context ────────────────────────────────────────────
  // Re-read and re-validate everything persisted, through the verified
  // readers. Caller-supplied summaries of workspace state are never trusted.
  emitGate('workspace-context', 'started');
  const context = readReleaseContext(workspacePath, options.taskId);
  if ('rejection' in context) return emitRejection('workspace-context', context.rejection);
  const { root, request, coverage, state, evidenceStateSha256, requestSha256 } = context;
  emitGate('workspace-context', 'completed');

  // ── Gate 2: release-eligibility ──────────────────────────────────────────
  // PB-040's completion check plus the explicit scope rules, required before
  // PB-019 is called: honest attempted/remaining coverage over the original
  // request, and no unrequested finding in the prepared patches.
  emitGate('release-eligibility', 'started');
  const eligibility = checkReleaseEligibility(
    coverage,
    request.requestedFieldIds,
    options.prepared,
  );
  if ('rejection' in eligibility)
    return emitRejection('release-eligibility', eligibility.rejection);
  emitGate('release-eligibility', 'completed');

  // ── Gate 3: contract-validation ──────────────────────────────────────────
  // Assemble through PB-019's public builder — never a second assembly path.
  // Its checks (task/catalog/coverage identity, finding/coverage agreement,
  // the finalized output rules, citations, duplicates) ARE this gate.
  emitGate('contract-validation', 'started');
  let output: ResearchOutput;
  try {
    output = buildResearchResult(request, coverage, options.prepared);
  } catch (cause) {
    const issues =
      cause instanceof OutputValidationError ? [...cause.issues] : [describeError(cause)];
    return emitRejection(
      'contract-validation',
      reject(
        'contract-validation',
        'contract-invalid',
        `PB-019 contract validation rejected the candidate: ${describeError(cause)}`,
        issues,
      ),
    );
  }
  emitGate('contract-validation', 'completed');

  // ── Gate 4: response-invariants ──────────────────────────────────────────
  emitGate('response-invariants', 'started');
  const invariants = checkResponseInvariants(
    output,
    request.requestedFieldIds,
    state,
    workspacePath,
    root,
  );
  if ('rejection' in invariants) return emitRejection('response-invariants', invariants.rejection);
  emitGate('response-invariants', 'completed');

  // ── Gate 5: claim-verification ───────────────────────────────────────────
  // (The request baseline is already proven by gate 1: readTaskContext
  // re-reads the saved request, and every PB-021 transaction re-checks its
  // requestSha256 on load. The record binds to task + evidence state.)
  emitGate('claim-verification', 'started');
  const claims = checkClaimVerification(
    root,
    options.verificationPath,
    { taskId: options.taskId, evidenceStateSha256 },
    exportedFindingsOf(output),
  );
  if ('rejection' in claims) return emitRejection('claim-verification', claims.rejection);
  emitGate('claim-verification', 'completed');

  // ── Gate 6: candidate-publication ────────────────────────────────────────
  // PB-019's own immutable, content-addressed snapshot. Identical inputs
  // reproduce identical bytes at the same path; earlier exports are never
  // overwritten (publishArtifact compares bytes on EEXIST). saveResearchResult
  // re-reads the workspace and rebuilds the response from the persisted
  // coverage — the guard below proves the published response is exactly the
  // one gates 3–5 validated, so concurrent state changes cannot publish an
  // unvalidated response.
  emitGate('candidate-publication', 'started');
  let published: ReturnType<typeof saveResearchResult>;
  try {
    published = saveResearchResult(workspacePath, options.prepared);
  } catch (cause) {
    return emitRejection(
      'candidate-publication',
      reject(
        'candidate-publication',
        'snapshot-publication-failed',
        `the candidate snapshot could not be published: ${describeError(cause)}`,
      ),
    );
  }
  if (canonicalJson(published.output) !== canonicalJson(output)) {
    return emitRejection(
      'candidate-publication',
      reject(
        'candidate-publication',
        'snapshot-diverged',
        'the published snapshot rebuilt from persisted state differs from the validated candidate; re-run the release on the current state',
      ),
    );
  }
  emitGate('candidate-publication', 'completed');
  const snapshotSha256 = /([a-f0-9]{64})\.json$/.exec(published.relativePath)?.[1] ?? '';
  const responseSha256 = artifactHash(canonicalJson(published.output));
  const candidate: PreservedCandidate = {
    relativePath: published.relativePath,
    path: published.path,
    sha256: snapshotSha256,
    responseSha256,
  };

  // ── Gate 7: review-gate (the PB-041 boundary) ────────────────────────────
  emitGate('review-gate', 'started');
  const review = checkReviewGate(options.reviewReader, {
    taskId: options.taskId,
    requestSha256,
    evidenceStateSha256,
    verificationId: claims.verificationId,
    verificationSha256: claims.verificationSha256,
    candidateOutputSha256: responseSha256,
    root,
    candidate,
  });
  if ('rejection' in review) return emitRejection('review-gate', review.rejection);
  emitGate('review-gate', 'completed');

  // Every gate passed: the response is released.
  emit({
    severity: 'info',
    category: 'release',
    code: 'release.completed',
    status: 'published',
    operation: 'releaseVerifiedResponse',
    ...(options.runId !== undefined ? { runId: options.runId } : {}),
    artifact: { path: candidate.relativePath, sha256: snapshotSha256 || undefined },
    detail: {
      responseSha256,
      verificationId: claims.verificationId,
      bundleId: review.bundle.bundleId,
      evidenceStateSha256,
      repeated: published.repeated,
    },
  });
  return {
    status: 'released',
    taskId: options.taskId,
    response: published.output,
    snapshot: candidate,
    responseSha256,
    verification: {
      verificationId: claims.verificationId,
      relativePath: options.verificationPath,
      sha256: claims.verificationSha256,
    },
    reviewBundle: {
      bundleId: review.bundle.bundleId,
      formatVersion: RELEASE_REVIEW_BUNDLE_FORMAT_VERSION,
    },
    evidenceStateSha256,
    repeated: published.repeated,
  };
}

// ─── Gate 1: revalidate the release context ──────────────────────────────────

type ReleaseContext = {
  root: string;
  request: ReturnType<typeof parseResearchRequest>;
  coverage: FieldCoverage;
  state: EvidenceState;
  evidenceStateSha256: string;
  requestSha256: string;
};

/** Everything the release depends on, re-read and re-validated, or a rejection. */
function readReleaseContext(
  workspacePath: string,
  taskId: string,
): ReleaseContext | { rejection: ReleaseRejection } {
  try {
    // The PB-010 workspace, saved request, and manifest, validated together.
    // readTaskContext already refuses a task mismatch: the workspace
    // inspector derives its taskId from the saved request and cross-checks
    // workspace.json, the manifest, the context, and the research state
    // against it, so `request.taskId === taskId` holds on every return.
    const { root, request } = readTaskContext(workspacePath, taskId);
    // Requested-field completion state: the PB-011 file, validated against
    // the saved request and the catalog (order, metadata, catalog version).
    const coverage = readFieldCoverage(workspacePath);
    // The eligible PB-021 evidence snapshot, through its hash-bound
    // transaction chain; every transaction identity and request baseline is
    // re-proven on load, so changed or tampered evidence fails here.
    const state = readEvidenceStoreFromContext({ root, request }, taskId);
    return {
      root,
      request,
      coverage,
      state,
      evidenceStateSha256: artifactHash(canonicalJson(state)),
      requestSha256: artifactHash(canonicalJson(request)),
    };
  } catch (cause) {
    return {
      rejection: reject(
        'workspace-context',
        'context-invalid',
        `the persisted release context is missing, mismatched, or inconsistent: ${describeError(cause)}`,
      ),
    };
  }
}

// ─── Gate 2: release eligibility ─────────────────────────────────────────────

/**
 * Eligibility before PB-019: PB-040's terminal-coverage check (every
 * requested field honestly completed or remaining), the explicit scope
 * rules (attempted/remaining are disjoint subsets of the request), and the
 * finding-scope rule (no unrequested field enters through a patch).
 */
function checkReleaseEligibility(
  coverage: FieldCoverage,
  requestedFieldIds: readonly string[],
  prepared: unknown,
): { rejection: ReleaseRejection } | { ok: true } {
  const completion = checkFieldCoverage(coverage, requestedFieldIds);
  if (!completion.ok) {
    return {
      rejection: reject(
        'release-eligibility',
        'coverage-incomplete',
        'requested-field coverage is not a final, honest attempted/remaining split (PB-040 checkFieldCoverage)',
        completion.violations,
      ),
    };
  }

  const issues: string[] = [];
  const requested = new Set(requestedFieldIds);
  const remaining = new Set(completion.remainingFieldIds);
  for (const fieldId of completion.attemptedFieldIds) {
    if (!requested.has(fieldId)) issues.push(`attempted field ${fieldId} was not requested`);
    if (remaining.has(fieldId)) issues.push(`field ${fieldId} is both attempted and remaining`);
  }
  for (const fieldId of completion.remainingFieldIds) {
    if (!requested.has(fieldId)) issues.push(`remaining field ${fieldId} was not requested`);
  }

  // No unrequested field may enter the response through a prepared finding.
  // Shape errors are left to the contract gate, which names them precisely.
  for (const patch of preparedPatches(prepared)) {
    for (const fact of patch.facts) {
      const finding = Finding.safeParse(fact);
      if (!finding.success) continue;
      if (!requested.has(finding.data.fieldId)) {
        issues.push(`patch ${patch.id} carries unrequested finding ${finding.data.fieldId}`);
      }
    }
  }
  if (issues.length > 0) {
    return {
      rejection: reject(
        'release-eligibility',
        'scope-ineligible',
        'the release candidate is outside the requested scope or disagrees with completion state',
        issues,
      ),
    };
  }
  return { ok: true };
}

interface PreparedPatchShape {
  id: string;
  facts: unknown[];
}

/** Best-effort patch scan for the scope rule; PB-019 validates real shape. */
function preparedPatches(prepared: unknown): PreparedPatchShape[] {
  // Non-strict on purpose: this scan only reads the patch list; the
  // contract gate names any shape problem precisely.
  const parsed = z.object({ dossierPatches: z.array(z.unknown()) }).safeParse(prepared);
  if (!parsed.success) return [];
  const patches: PreparedPatchShape[] = [];
  for (const patch of parsed.data.dossierPatches) {
    const shape = z.object({ id: z.string(), facts: z.array(z.unknown()) }).safeParse(patch);
    if (shape.success) patches.push(shape.data);
  }
  return patches;
}

// ─── Gate 4: response invariants ─────────────────────────────────────────────

/**
 * The PB-042-specific invariants, kept distinguishable from PB-019's
 * contract validation: store-level reference resolvability, honest finding
 * provenance (no proposal promoted from nothing), explicit list coverage,
 * task-scoped supporting paths, and absence of internal filesystem state in
 * the payload.
 */
function checkResponseInvariants(
  output: ResearchOutput,
  requestedFieldIds: readonly string[],
  state: EvidenceState,
  givenWorkspacePath: string,
  root: string,
): { rejection: ReleaseRejection } | { ok: true } {
  const issues: string[] = [];

  // Every exported fact, conflict, limitation, and calculation reference
  // must resolve: each patch source must exist in the PB-021 export
  // registry with byte-identical public metadata. PB-019 checks patch-local
  // citations; this re-proves them against the store.
  const exportSources = new Map(state.exportSources.map((source) => [source.sourceId, source]));
  const evidenceFields = new Set(state.evidence.map((item) => item.subjectId));
  for (const patch of output.dossierPatches) {
    for (const source of patch.sources) {
      const metadata = exportSources.get(source.id);
      if (metadata === undefined) {
        issues.push(`patch ${patch.id} cites source ${source.id} with no stored export record`);
      } else if (canonicalJson(metadata.output) !== canonicalJson(source)) {
        issues.push(
          `patch ${patch.id} source ${source.id} disagrees with the stored export record`,
        );
      }
    }
    // No proposal is promoted merely because it exists in PB-021: a
    // value-bearing finding must rest on evidence actually stored for its
    // field (its verification is the claim gate's question, not this one).
    for (const fact of patch.facts) {
      if (VALUE_STATUSES.has(fact.status) && !evidenceFields.has(fact.fieldId)) {
        issues.push(`finding ${fact.fieldId} asserts a value with no stored evidence behind it`);
      }
    }
  }

  // Attempted/remaining uniqueness and complete, disjoint coverage of the
  // original request, restated here so a violation is attributable to this
  // gate even if upstream rules change.
  const attemptedIds = new Set<string>();
  for (const fieldId of output.attemptedFieldIds) {
    if (attemptedIds.has(fieldId)) issues.push(`attemptedFieldIds repeats ${fieldId}`);
    attemptedIds.add(fieldId);
  }
  const remainingIds = new Set<string>();
  for (const fieldId of output.remainingFieldIds) {
    if (remainingIds.has(fieldId)) issues.push(`remainingFieldIds repeats ${fieldId}`);
    if (attemptedIds.has(fieldId)) issues.push(`field ${fieldId} is both attempted and remaining`);
    remainingIds.add(fieldId);
  }
  if (attemptedIds.size + remainingIds.size !== requestedFieldIds.length) {
    issues.push(
      `attempted + remaining (${attemptedIds.size + remainingIds.size}) does not cover the ${requestedFieldIds.length} requested fields exactly`,
    );
  }

  // Safe, task-scoped supporting paths.
  for (const path of output.supportingPaths) {
    const problem = supportingPathProblem(path, root);
    if (problem !== null) issues.push(problem);
  }

  // No internal filesystem state in the payload: no exported string may
  // carry the workspace's location, in the caller's spelling or the
  // resolved real path (these differ on symlinked temporary directories).
  if (internalPathLeak(output, [givenWorkspacePath, root])) {
    issues.push('an exported string contains the workspace root path');
  }

  if (issues.length > 0) {
    return {
      rejection: reject(
        'response-invariants',
        'invariant-violated',
        'the assembled response violates release invariants',
        issues,
      ),
    };
  }
  return { ok: true };
}

/** Null when `path` is a safe task-scoped artifact; a violation message otherwise. */
function supportingPathProblem(path: string, root: string): string | null {
  if (INTERNAL_PATH_STAGES.some((stage) => path.startsWith(stage))) {
    return `supporting path ${path} points at internal workspace state`;
  }
  if (!SUPPORTING_PATH_STAGES.some((stage) => path.startsWith(stage))) {
    return `supporting path ${path} is outside the task-scoped evidence/research artifacts`;
  }
  try {
    // The repository's path-safety boundary: relative, no traversal
    // segments, no links, a regular file, inside this workspace, readable.
    readArtifactBytes(root, path);
  } catch (cause) {
    return `supporting path ${path} is not a readable workspace artifact: ${describeError(cause)}`;
  }
  return null;
}

/** True when any exported string carries the workspace's absolute path. */
function internalPathLeak(output: ResearchOutput, workspacePaths: readonly string[]): boolean {
  const strings: string[] = [output.summary];
  for (const patch of output.dossierPatches) {
    for (const source of patch.sources) {
      strings.push(source.sourceType, source.publisher, source.title, source.locator);
    }
    for (const fact of patch.facts) {
      // Stringify typed values so any value kind is scanned, not just text:
      // the finding's own value, every conflicting candidate's value, and a
      // derived finding's method prose are all exported strings.
      if (fact.status === 'evidenced' || fact.status === 'derived') {
        strings.push(JSON.stringify(fact.value));
      }
      if (fact.status === 'derived') strings.push(fact.method);
      for (const candidate of fact.candidates) {
        strings.push(JSON.stringify(candidate.value));
      }
      if (fact.status === 'conflicting') strings.push(fact.note ?? '');
      if (fact.status === 'unavailable') strings.push(fact.reason);
      if (fact.status === 'not-applicable') strings.push(fact.reason);
      if (fact.status === 'requires-document') strings.push(fact.reason);
      if (fact.status === 'not-found') strings.push(fact.searchNotes ?? '');
    }
  }
  // A stringified value doubles a Windows path's backslashes, so a Windows
  // root is matched in any separator spelling.
  return strings.some(
    (text) =>
      text.length > 0 && workspacePaths.some((workspacePath) => containsPath(text, workspacePath)),
  );
}

// ─── Gate 5: PB-038 claim verification ───────────────────────────────────────

/**
 * The claim-verification gate: read the published PB-038 record through its
 * hash-bound pattern, prove it belongs to this task, request, and evidence
 * state (a record whose evidence changed after verification is stale and
 * fails closed), then apply the export-eligibility policy to every exported
 * finding.
 */
function checkClaimVerification(
  root: string,
  verificationPath: string,
  identity: { taskId: string; evidenceStateSha256: string },
  findings: ExportedFinding[],
): { rejection: ReleaseRejection } | { verificationId: string; verificationSha256: string } {
  let record;
  try {
    record = parseClaimVerificationRecord(
      readHashBoundArtifact(root, verificationPath, VERIFICATION_ARTIFACT_PATTERN, z.unknown()),
    );
  } catch (cause) {
    return {
      rejection: reject(
        'claim-verification',
        'verification-record-unreadable',
        `the PB-038 verification record could not be read or validated: ${describeError(cause)}`,
      ),
    };
  }
  // The pattern's capture group is a 64-hex content hash by construction:
  // a successful hash-bound read guarantees the path and its bytes agree.
  const verificationSha256 = VERIFICATION_ARTIFACT_PATTERN.exec(verificationPath)?.[1] ?? '';

  const binding: string[] = [];
  if (record.taskId !== identity.taskId) {
    binding.push(`verification record belongs to task ${record.taskId}, not ${identity.taskId}`);
  }
  if (record.stateSha256 !== identity.evidenceStateSha256) {
    binding.push(
      'the evidence store changed after verification; re-verify before releasing (stale verification record)',
    );
  }
  if (binding.length > 0) {
    return {
      rejection: reject(
        'claim-verification',
        'verification-mismatch',
        'the PB-038 verification record does not bind this release context',
        binding,
      ),
    };
  }

  const subjects = new Map(record.subjects.map((subject) => [subject.subjectId, subject]));
  const unresolved = new Set(record.unresolvedSourceIds);
  const issues: string[] = [];
  for (const { finding } of findings) {
    const fieldId = finding.fieldId;
    const subject = subjects.get(fieldId);
    if (subject === undefined) {
      issues.push(
        `finding ${fieldId} has no PB-038 verification subject; its claim was never verified`,
      );
      continue;
    }
    const citedSources = () => [
      ...finding.sourceIds,
      ...finding.candidates.flatMap((candidate) => candidate.sourceIds),
    ];
    if (VALUE_STATUSES.has(finding.status)) {
      // PB-038's documented export rule: `verified` is the only claim worth
      // carrying into a dossier patch. A conflict releases only as a
      // preserved conflict whose every side verified; derived claims stay
      // unreleasable until PB-038 can re-run derivations (its named
      // limitation) — failing closed here is deliberate, not an oversight.
      if (subject.verdict !== 'verified') {
        issues.push(
          `finding ${fieldId} (${finding.status}) is ${subject.verdict}; only PB-038-verified claims may export as values`,
        );
      }
      for (const sourceId of new Set(citedSources())) {
        if (unresolved.has(sourceId)) {
          issues.push(
            `finding ${fieldId} cites unresolved source ${sourceId}; source retrieval (PB-039) must resolve it first`,
          );
        }
      }
    } else if (LIMITATION_STATUSES.has(finding.status)) {
      // Honest limitations are unverifiable BY DESIGN (supplied records
      // cannot prove a negative); they release only when their recorded
      // support form held — never unsupported or contradicted. Whether the
      // limitation is honest is the review gate's question.
      if (subject.verdict === 'unsupported' || subject.verdict === 'contradicted') {
        issues.push(
          `finding ${fieldId} (${finding.status}) is ${subject.verdict}; its recorded support does not hold`,
        );
      }
    } else {
      issues.push(`finding ${fieldId} carries release-unknown status ${finding.status}`);
    }
  }
  if (issues.length > 0) {
    return {
      rejection: reject(
        'claim-verification',
        'claims-not-verified',
        'PB-038 verdicts do not support the candidate as stated',
        issues,
      ),
    };
  }
  return {
    verificationId: record.verificationId,
    verificationSha256,
  };
}

// ─── Gate 7: the PB-041 review gate ──────────────────────────────────────────

/**
 * The audited-review gate. Reads only through the injected boundary;
 * validates the bundle contract, every identity binding, and every
 * referenced artifact's bytes; fails closed on unavailable, malformed,
 * mismatched, or non-passing bundles. Never manufactures or upgrades a
 * verdict.
 */
function checkReviewGate(
  reader: ReviewBundleReader | undefined,
  query: {
    taskId: string;
    requestSha256: string;
    evidenceStateSha256: string;
    verificationId: string;
    verificationSha256: string;
    candidateOutputSha256: string;
    root: string;
    candidate: PreservedCandidate;
  },
): { rejection: ReleaseRejection } | { bundle: ReleaseReviewBundle } {
  const { candidate, root, ...readerQuery } = query;
  if (reader === undefined) {
    // The production default: PB-041 has not been integrated, so the release
    // stops here — honestly, structurally, and with the candidate preserved.
    return {
      rejection: reject(
        'review-gate',
        'review-unavailable',
        'the audited review boundary (PB-041) is not integrated: no review bundle reader is configured, so the response cannot be released',
        [
          'PB-042 assembled and validated the candidate; release stops at the PB-041 review gate until a real ReviewBundleReader is injected (docs/verified-release.md).',
        ],
        candidate,
        {
          outcome: 'unavailable',
          reason: 'no ReviewBundleReader is configured (production default; PB-041 not integrated)',
        },
      ),
    };
  }

  let result: ReviewBundleResult;
  try {
    result = reader.loadReviewBundle(readerQuery);
  } catch (cause) {
    return {
      rejection: reject(
        'review-gate',
        'review-reader-failed',
        `the review bundle reader failed: ${describeError(cause)}`,
        [],
        candidate,
        { outcome: 'unavailable', reason: describeError(cause) },
      ),
    };
  }
  if (result.kind === 'unavailable') {
    return {
      rejection: reject(
        'review-gate',
        'review-unavailable',
        'the review boundary found no release bundle for this candidate',
        [result.reason],
        candidate,
        { outcome: 'unavailable', reason: result.reason },
      ),
    };
  }

  // Malformed bundles fail closed: re-validate the bundle contract here, so
  // even a faulty reader cannot wave an invalid bundle through.
  let bundle: ReleaseReviewBundle;
  try {
    bundle = parseReleaseReviewBundle(result.bundle);
  } catch (cause) {
    const issues =
      cause instanceof z.ZodError
        ? cause.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        : [describeError(cause)];
    return {
      rejection: reject(
        'review-gate',
        'review-malformed',
        'the review bundle does not satisfy the release-review contract',
        issues,
        candidate,
        { outcome: 'invalid', issues },
      ),
    };
  }

  // Identity and hash binding: a bundle for another task, request, evidence
  // state, verification record, or candidate must never release this one.
  const mismatch: string[] = [];
  if (bundle.taskId !== query.taskId) mismatch.push(`bundle belongs to task ${bundle.taskId}`);
  if (bundle.requestSha256 !== query.requestSha256)
    mismatch.push('bundle request hash differs from this release');
  if (bundle.evidenceStateSha256 !== query.evidenceStateSha256)
    mismatch.push('bundle evidence-state hash differs from this release');
  if (bundle.verificationId !== query.verificationId)
    mismatch.push(`bundle verifies ${bundle.verificationId}, not ${query.verificationId}`);
  if (bundle.verification.sha256 !== query.verificationSha256)
    mismatch.push('bundle verification content hash differs from this release');
  if (
    bundle.candidateOutputSha256 !== undefined &&
    bundle.candidateOutputSha256 !== query.candidateOutputSha256
  ) {
    mismatch.push('bundle candidate hash differs from the published candidate');
  }
  for (const [role, outcome] of [
    ['evidence-verifier', bundle.evidenceVerifier],
    ['legal-judge', bundle.legalJudge],
  ] as const) {
    for (const reference of [outcome.review, outcome.audit]) {
      const problem = referenceProblem(root, reference.path, reference.sha256);
      if (problem !== null) mismatch.push(`${role} ${problem}`);
    }
  }
  const verificationProblem = referenceProblem(
    root,
    bundle.verification.path,
    bundle.verification.sha256,
  );
  if (verificationProblem !== null) mismatch.push(`verification ${verificationProblem}`);
  if (mismatch.length > 0) {
    return {
      rejection: reject(
        'review-gate',
        'review-mismatched',
        'the review bundle is not bound to this release context',
        mismatch,
        candidate,
        { outcome: 'mismatched', issues: mismatch },
      ),
    };
  }

  // The verdict itself: only a fully passing bundle releases. A bundle that
  // fails reviewBundlePasses can never derive `pass` (releaseVerdictFor
  // returns 'pass' only from that same check), so the narrowing below is
  // for the type, not an extra safeguard.
  const derived = releaseVerdictFor(bundle);
  if (!reviewBundlePasses(bundle)) {
    const verdict = derived.verdict === 'pass' ? ('redo' as const) : derived.verdict;
    return {
      rejection: reject(
        'review-gate',
        'review-not-passing',
        `the audited review did not pass: ${verdict}`,
        derived.issues,
        candidate,
        { outcome: 'not-passing', verdict, issues: derived.issues },
      ),
    };
  }
  return { bundle };
}

/** Null when the referenced audit artifact exists and hashes to `sha256`. */
function referenceProblem(root: string, path: string, sha256: string): string | null {
  const recognized =
    VERIFICATION_ARTIFACT_PATTERN.test(path) ||
    AUDIT_ARTIFACT_PATTERN.test(path) ||
    REVIEW_ARTIFACT_PATTERN.test(path);
  if (!recognized) return `reference ${path} is not a recognized verification/audit artifact`;
  try {
    if (artifactHash(readArtifactBytes(root, path)) !== sha256) {
      return `reference ${path} does not hash to its recorded sha256`;
    }
  } catch (cause) {
    return `reference ${path} is not readable: ${describeError(cause)}`;
  }
  return null;
}
