/**
 * PB-041 (phase 2): act on the corrections an audit's reviews ask for, in
 * bounded rounds.
 *
 * A round builds the audit for a PB-038 record, has the evidence verifier and
 * the legal judge review it, and acts on what they found:
 *
 * - Both reviews pass: the loop is done.
 * - A review escalates: the loop stops; a person must decide.
 * - A `research` correction: PB-018 reopens the field (`retryField` with the
 *   audit correction recorded). New research needs a Lead run and a fresh
 *   PB-038 record, which happen outside this module, so the loop stops
 *   `awaiting-research`. Calling again with `continueFrom` and the new
 *   verification picks it up.
 * - Only `synthesis` corrections: the injected rewriter proposes new
 *   conclusions and the next round starts at once. Without a rewriter the
 *   loop stops `awaiting-synthesis`.
 *
 * Every round counts against `maxRounds`, across continuations. A loop
 * that runs out of rounds with corrections still open is `budget-limited`;
 * so is one whose retry PB-018 refused for lack of budget.
 *
 * Each call publishes one immutable `audit/correction-loop-<sha256>.json`
 * record. Nothing here writes to the evidence store or the verification
 * record; the only other writes are the audits and reviews PB-041 phase 1
 * already publishes and, for research corrections, PB-018's retry.
 */
import type { z } from 'zod';
import {
  buildEntitlementAudit,
  readAuditReview,
  readEntitlementAudit,
  reviewAuditEvidence,
  reviewAuditWithJudge,
  type AuditJudge,
  type RelatedJurisdiction,
} from './entitlement-audit.js';
import {
  ProposedConclusion,
  type AuditReview,
  type CorrectionRequest,
  type EntitlementAudit,
  type ReviewFinding,
} from '../schemas/entitlement-audit.js';
import {
  CORRECTION_LOOP_DIR,
  CORRECTION_LOOP_PATH,
  CorrectionLoopRecord,
  MAX_CORRECTION_ROUNDS,
  type CorrectionAction,
  type CorrectionLoopOutcome,
  type CorrectionRound,
  type LoopStopReason,
} from '../schemas/correction-loop.js';
import type { IsoDate } from '../schemas/project-input.js';
import type { BudgetLimits } from '../schemas/run-record.js';
import { retryField } from './lead-retry.js';
import {
  artifactHash,
  canonicalJson,
  describeError,
  publishArtifactOnce,
  readHashBoundArtifact,
  readTaskContext,
} from './task-artifacts.js';

export const DEFAULT_MAX_ROUNDS = 3;

/** A proposed conclusion after validation (defaults filled in). */
type ParsedConclusion = z.output<typeof ProposedConclusion>;

/** What the rewriter sees: the audit it is correcting and what to change. */
export interface ConclusionRevisionRequest {
  taskId: string;
  /** The round whose reviews asked for the changes. */
  round: number;
  audit: EntitlementAudit;
  /** The conclusions that audit was built from. */
  proposedConclusions: ProposedConclusion[];
  /** Every correction from that round, research and synthesis alike. */
  corrections: CorrectionRequest[];
  findings: ReviewFinding[];
  /** The PB-038 record the next audit will use. */
  verificationPath: string;
}

/**
 * Rewrites proposed conclusions (approval framing, paths, recommendations,
 * observations). Phase 2 ships no model-backed rewriter; tests inject a
 * fixed-rule one. Its output is validated like any proposed conclusion.
 */
export interface ConclusionReviser {
  name: string;
  version: string;
  revise(request: ConclusionRevisionRequest): unknown[] | Promise<unknown[]>;
}

export interface CorrectionLoopOptions {
  /** The PB-038 record to audit, `verification/claim-<sha256>.json`. */
  verificationPath: string;
  /** Used as every audit's `auditedOn`, every review's `reviewedOn`, and the record's date. */
  decidedOn: IsoDate;
  judge: AuditJudge;
  /**
   * The conclusions for the first new round. Defaults to the last round's
   * when continuing, and to none on a fresh loop.
   */
  proposedConclusions?: ProposedConclusion[];
  reviser?: ConclusionReviser;
  /** Rounds allowed across the whole loop, including continued ones. Default 3, at most 10. */
  maxRounds?: number;
  /** A `correction-loop-1` record to continue. */
  continueFrom?: string;
  relatedJurisdictions?: RelatedJurisdiction[];
  /** Passed to the legal judge review. */
  maxConclusions?: number;
  /** Passed to PB-018 for research retries. */
  retry?: { now?: () => Date; raiseLimits?: Partial<BudgetLimits> };
}

export interface CorrectionLoopResult {
  record: CorrectionLoopRecord;
  relativePath: string;
  path: string;
  repeated: boolean;
}

const hashId = (prefix: string, identity: unknown) =>
  `${prefix}-${artifactHash(canonicalJson(identity))}`;
const hashOf = (pattern: RegExp, path: string) => pattern.exec(path)![1]!;
const VERIFICATION_PATH = /^verification\/claim-([a-f0-9]{64})\.json$/;
const AUDIT_PATH = /^audit\/audit-([a-f0-9]{64})\.json$/;
const REVIEW_PATH = /^audit\/review-([a-f0-9]{64})\.json$/;

/** Read a saved loop record back, checking its content hash and task. */
export function readCorrectionLoop(
  workspacePath: string,
  taskId: string,
  relativePath: string,
): CorrectionLoopRecord {
  const { root } = readTaskContext(workspacePath, taskId);
  const record = readHashBoundArtifact(
    root,
    relativePath,
    CORRECTION_LOOP_PATH,
    CorrectionLoopRecord,
  );
  if (record.taskId !== taskId) throw new Error('correction loop belongs to another task');
  return record;
}

/** Error thrown when a loop cannot start or continue; nothing is published. */
export class CorrectionLoopRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CorrectionLoopRefused';
  }
}

function parseProposals(raw: readonly unknown[], source: string): ParsedConclusion[] {
  return raw.map((c, i) => {
    try {
      return ProposedConclusion.parse(c);
    } catch (error) {
      throw new Error(`${source} conclusion ${i} is invalid: ${describeError(error)}`, {
        cause: error,
      });
    }
  });
}

/** Run, or continue, the correction loop for one task. */
export async function runCorrectionLoop(
  workspacePath: string,
  taskId: string,
  options: CorrectionLoopOptions,
): Promise<CorrectionLoopResult> {
  const context = readTaskContext(workspacePath, taskId);
  const maxRounds = options.maxRounds ?? DEFAULT_MAX_ROUNDS;
  if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > MAX_CORRECTION_ROUNDS)
    throw new CorrectionLoopRefused(
      `maxRounds must be an integer from 1 to ${MAX_CORRECTION_ROUNDS}`,
    );
  if (!VERIFICATION_PATH.test(options.verificationPath))
    throw new CorrectionLoopRefused('verificationPath must name a published PB-038 record');

  const rounds: CorrectionRound[] = [];
  const limitations: string[] = [];
  let continuesFrom: CorrectionLoopRecord['continuesFrom'] = null;
  let proposed: readonly unknown[] = options.proposedConclusions ?? [];

  if (options.continueFrom !== undefined) {
    const prior = readCorrectionLoop(workspacePath, taskId, options.continueFrom);
    if (prior.stopReason === 'all-passed')
      throw new CorrectionLoopRefused('the loop already passed; nothing is left to correct');
    if (prior.stopReason === 'escalated')
      throw new CorrectionLoopRefused(
        'the loop stopped on an escalation, which a person must resolve before it can continue',
      );
    const last = prior.rounds[prior.rounds.length - 1]!;
    if (
      prior.stopReason === 'awaiting-research' &&
      last.verification.path === options.verificationPath
    )
      throw new CorrectionLoopRefused(
        'the loop is waiting for research: run the Lead and PB-038 again, then continue with the new verification record',
      );
    if (prior.rounds.length >= maxRounds)
      throw new CorrectionLoopRefused(
        `the loop has used ${prior.rounds.length} of ${maxRounds} rounds; pass a larger maxRounds to continue`,
      );
    if (maxRounds !== prior.maxRounds)
      limitations.push(`maxRounds changed from ${prior.maxRounds} to ${maxRounds} on continuing.`);
    rounds.push(...prior.rounds);
    limitations.push(...prior.limitations.filter((text) => !limitations.includes(text)));
    continuesFrom = {
      path: options.continueFrom,
      sha256: hashOf(CORRECTION_LOOP_PATH, options.continueFrom),
    };
    if (options.proposedConclusions === undefined) {
      proposed = last.proposedConclusions;
      // The previous round's corrections still apply to the new evidence:
      // give the rewriter its chance before the next audit is built.
      if (options.reviser !== undefined && last.actions.length > 0) {
        const audit = readEntitlementAudit(workspacePath, taskId, last.audit.path);
        const reviews = [last.evidenceReview, last.legalReview].map((r) =>
          readAuditReview(workspacePath, taskId, r.path),
        );
        proposed = parseProposals(
          await options.reviser.revise({
            taskId,
            round: last.round,
            audit,
            proposedConclusions: last.proposedConclusions,
            corrections: reviews.flatMap((r) => r.corrections),
            findings: reviews.flatMap((r) => r.findings),
            verificationPath: options.verificationPath,
          }),
          `reviser ${options.reviser.name}`,
        );
      }
    }
  }
  let current = parseProposals(proposed, 'proposed');

  let stopReason: LoopStopReason;
  for (;;) {
    const roundNo = rounds.length + 1;
    const audit = buildEntitlementAudit(workspacePath, taskId, {
      verificationPath: options.verificationPath,
      auditedOn: options.decidedOn,
      proposedConclusions: current,
    });
    const evidence = reviewAuditEvidence(workspacePath, taskId, {
      auditPath: audit.relativePath,
      reviewedOn: options.decidedOn,
      ...(options.relatedJurisdictions !== undefined
        ? { relatedJurisdictions: options.relatedJurisdictions }
        : {}),
    });
    const legal = await reviewAuditWithJudge(workspacePath, taskId, {
      auditPath: audit.relativePath,
      reviewedOn: options.decidedOn,
      judge: options.judge,
      ...(options.maxConclusions !== undefined ? { maxConclusions: options.maxConclusions } : {}),
    });
    const reviews: Array<{ review: AuditReview; relativePath: string }> = [evidence, legal];
    const ref = (r: { review: AuditReview; relativePath: string }) => ({
      path: r.relativePath,
      sha256: hashOf(REVIEW_PATH, r.relativePath),
      reviewId: r.review.reviewId,
      verdict: r.review.verdict,
    });
    const round: CorrectionRound = {
      round: roundNo,
      verification: {
        path: options.verificationPath,
        sha256: hashOf(VERIFICATION_PATH, options.verificationPath),
      },
      proposedConclusions: current,
      audit: {
        path: audit.relativePath,
        sha256: hashOf(AUDIT_PATH, audit.relativePath),
        auditId: audit.audit.auditId,
      },
      evidenceReview: ref(evidence),
      legalReview: ref(legal),
      actions: [],
    };
    rounds.push(round);

    const corrections = reviews.flatMap((r) =>
      r.review.corrections.map((correction) => ({ correction, reviewId: r.review.reviewId })),
    );
    const action = (
      c: (typeof corrections)[number],
      kind: CorrectionAction['action'],
      detail: string,
      refusal?: CorrectionAction['refusal'],
    ): CorrectionAction => ({
      correctionId: c.correction.correctionId,
      reviewId: c.reviewId,
      target: c.correction.target,
      fieldId: c.correction.fieldId,
      ...(c.correction.conclusionId !== undefined
        ? { conclusionId: c.correction.conclusionId }
        : {}),
      action: kind,
      ...(refusal !== undefined ? { refusal } : {}),
      detail,
    });

    if (reviews.some((r) => r.review.verdict === 'escalate')) {
      stopReason = 'escalated';
      break;
    }
    if (reviews.every((r) => r.review.verdict === 'pass')) {
      stopReason = 'all-passed';
      break;
    }
    if (roundNo >= maxRounds) {
      round.actions = corrections.map((c) =>
        action(c, 'not-attempted', `round ${roundNo} is the last of ${maxRounds}`),
      );
      stopReason = 'round-limit';
      break;
    }

    const research = corrections.filter((c) => c.correction.target === 'research');
    const synthesis = corrections.filter((c) => c.correction.target === 'synthesis');
    if (research.length > 0) {
      // One retry per field and review, carrying every correction it answers.
      const groups = new Map<string, typeof research>();
      for (const c of research) {
        const key = `${c.correction.fieldId}\u0000${c.reviewId}`;
        groups.set(key, [...(groups.get(key) ?? []), c]);
      }
      const actions: CorrectionAction[] = [];
      const refusals = new Set<string>();
      for (const group of groups.values()) {
        const first = group[0]!;
        const result = retryField(workspacePath, first.correction.fieldId, {
          reason: `PB-041 round ${roundNo}: ${first.correction.instruction}`.slice(0, 1024),
          auditCorrection: {
            auditId: audit.audit.auditId,
            reviewId: first.reviewId,
            correctionIds: group.map((c) => c.correction.correctionId),
          },
          ...(options.retry?.now !== undefined ? { now: options.retry.now } : {}),
          ...(options.retry?.raiseLimits !== undefined
            ? { raiseLimits: options.retry.raiseLimits }
            : {}),
        });
        for (const c of group) {
          if (result.ok) {
            actions.push(
              action(
                c,
                'retry-scheduled',
                `PB-018 reopened ${c.correction.fieldId} (attempt limit ${result.retry.newMaxAttempts})`,
              ),
            );
          } else {
            const error = result.errors[0]!;
            refusals.add(error.code);
            actions.push(
              action(c, 'retry-refused', `PB-018 refused the retry: ${error.code}`, {
                code: error.code,
                message: error.message.slice(0, 1024),
              }),
            );
          }
        }
      }
      for (const c of synthesis)
        actions.push(action(c, 'deferred', 'revisited once the retried research is verified'));
      round.actions = actions;
      stopReason = refusals.has('budget-exhausted')
        ? 'retry-budget-exhausted'
        : refusals.size > 0
          ? 'retry-refused'
          : 'awaiting-research';
      break;
    }

    if (options.reviser === undefined) {
      round.actions = synthesis.map((c) =>
        action(c, 'awaiting-reviser', 'no conclusion rewriter was given'),
      );
      stopReason = 'awaiting-synthesis';
      break;
    }
    const revised = parseProposals(
      await options.reviser.revise({
        taskId,
        round: roundNo,
        audit: audit.audit,
        proposedConclusions: current,
        corrections: reviews.flatMap((r) => r.review.corrections),
        findings: reviews.flatMap((r) => r.review.findings),
        verificationPath: options.verificationPath,
      }),
      `reviser ${options.reviser.name}`,
    );
    if (canonicalJson(revised) === canonicalJson(current)) {
      round.actions = synthesis.map((c) =>
        action(c, 'awaiting-reviser', `${options.reviser!.name} returned the same conclusions`),
      );
      stopReason = 'no-progress';
      break;
    }
    round.actions = synthesis.map((c) =>
      action(c, 'revised', `${options.reviser!.name} ${options.reviser!.version} rewrote it`),
    );
    current = revised;
  }

  const outcome: CorrectionLoopOutcome =
    stopReason === 'all-passed'
      ? rounds.length === 1
        ? 'not-required'
        : 'complete'
      : stopReason === 'round-limit' || stopReason === 'retry-budget-exhausted'
        ? 'budget-limited'
        : 'open';
  if (stopReason === 'awaiting-synthesis')
    pushOnce(limitations, 'Synthesis corrections need a conclusion rewriter; none was given.');

  const body = {
    formatVersion: 'correction-loop-1' as const,
    taskId,
    decidedOn: options.decidedOn,
    maxRounds,
    continuesFrom,
    rounds,
    outcome,
    stopReason,
    limitations,
  };
  const record = CorrectionLoopRecord.parse({ ...body, loopId: hashId('loop', body) });
  const bytes = canonicalJson(record);
  const relativePath = `${CORRECTION_LOOP_DIR}/correction-loop-${artifactHash(bytes)}.json`;
  const { path, repeated } = publishArtifactOnce(context.root, relativePath, bytes);
  return { record, relativePath, path, repeated };
}

function pushOnce(list: string[], text: string): void {
  if (!list.includes(text)) list.push(text);
}

/** Parse a loop record from unknown JSON (for tools that read it directly). */
export const parseCorrectionLoopRecord = (input: unknown): CorrectionLoopRecord =>
  CorrectionLoopRecord.parse(input);
