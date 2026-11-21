/**
 * PB-041 (phase 2): the correction-loop record.
 *
 * One `correction-loop-1` record says where the loop over one task's audit
 * stands: every round so far (an audit plus its two reviews), what was done
 * about each correction those reviews asked for, the outcome, and why the
 * loop stopped. A loop continued later carries every earlier round forward,
 * so the newest record is self-contained.
 *
 * The outcome vocabulary is PB-042's (`CORRECTION_LOOP_OUTCOMES`), so the
 * review-bundle reader maps it across without translation.
 */
import { z } from 'zod';
import { CORRECTION_LOOP_OUTCOMES } from './release-review.js';
import { ProposedConclusion, ReviewVerdict, STATEMENT_MAX } from './entitlement-audit.js';
import { Id, IsoDate } from './project-input.js';
import { RequestId } from './research-request.js';

const Sha256Hex = z.string().regex(/^[a-f0-9]{64}$/, 'must be a lowercase hex sha256');
const Text = (max: number) => z.string().trim().min(1).max(max);

export const CORRECTION_LOOP_DIR = 'audit';
export const CORRECTION_LOOP_PATH = /^audit\/correction-loop-([a-f0-9]{64})\.json$/;

/** The most rounds one loop may run, across every continuation. */
export const MAX_CORRECTION_ROUNDS = 10;

/**
 * Why the loop stopped. Each maps to exactly one outcome:
 *
 * | stop reason              | outcome                        |
 * | ------------------------ | ------------------------------ |
 * | `all-passed`             | `not-required` or `complete`   |
 * | `escalated`              | `open` (a person must decide)  |
 * | `awaiting-research`      | `open` (retries are scheduled) |
 * | `awaiting-synthesis`     | `open` (no rewriter was given) |
 * | `no-progress`            | `open` (the rewrite changed nothing) |
 * | `retry-refused`          | `open`                         |
 * | `round-limit`            | `budget-limited`               |
 * | `retry-budget-exhausted` | `budget-limited`               |
 */
export const LOOP_STOP_REASONS = [
  'all-passed',
  'escalated',
  'awaiting-research',
  'awaiting-synthesis',
  'no-progress',
  'retry-refused',
  'round-limit',
  'retry-budget-exhausted',
] as const;
export const LoopStopReason = z.enum(LOOP_STOP_REASONS);
export type LoopStopReason = z.infer<typeof LoopStopReason>;

export const CorrectionLoopOutcome = z.enum(CORRECTION_LOOP_OUTCOMES);
export type CorrectionLoopOutcome = z.infer<typeof CorrectionLoopOutcome>;

const OUTCOME_FOR: Record<LoopStopReason, readonly CorrectionLoopOutcome[]> = {
  'all-passed': ['not-required', 'complete'],
  escalated: ['open'],
  'awaiting-research': ['open'],
  'awaiting-synthesis': ['open'],
  'no-progress': ['open'],
  'retry-refused': ['open'],
  'round-limit': ['budget-limited'],
  'retry-budget-exhausted': ['budget-limited'],
};

/**
 * What the loop did about one correction.
 *
 * - `retry-scheduled`: PB-018 reopened the field; the next `runLeadStep`
 *   researches it again.
 * - `retry-refused`: PB-018 refused the retry; `refusal` says why.
 * - `revised`: the rewriter returned new proposed conclusions.
 * - `awaiting-reviser`: a synthesis correction, and no rewriter was given.
 * - `deferred`: a synthesis correction in a round that also needs research;
 *   the rewriter sees it again once the research is back.
 * - `not-attempted`: the round limit left no round to check a fix in.
 */
export const CORRECTION_ACTIONS = [
  'retry-scheduled',
  'retry-refused',
  'revised',
  'awaiting-reviser',
  'deferred',
  'not-attempted',
] as const;

export const CorrectionAction = z.strictObject({
  correctionId: Id,
  /** The review that asked for the correction. */
  reviewId: Id,
  target: z.enum(['research', 'synthesis']),
  fieldId: Id,
  conclusionId: Id.optional(),
  action: z.enum(CORRECTION_ACTIONS),
  /** PB-018's refusal, when `action` is `retry-refused`. */
  refusal: z.strictObject({ code: Text(64), message: Text(1024) }).optional(),
  detail: Text(1024),
});
export type CorrectionAction = z.infer<typeof CorrectionAction>;

const ArtifactRef = (pattern: RegExp) =>
  z
    .strictObject({ path: z.string().regex(pattern), sha256: Sha256Hex })
    .refine((ref) => pattern.exec(ref.path)?.[1] === ref.sha256, {
      message: 'the path hash must equal the recorded sha256',
    });

const ReviewRef = z.strictObject({
  path: z.string().regex(/^audit\/review-[a-f0-9]{64}\.json$/),
  sha256: Sha256Hex,
  reviewId: Id,
  verdict: ReviewVerdict,
});

/** One round: an audit, its evidence-verifier and legal-judge reviews, and the actions taken. */
export const CorrectionRound = z.strictObject({
  round: z.number().int().positive(),
  verification: ArtifactRef(/^verification\/claim-([a-f0-9]{64})\.json$/),
  /** The conclusions a synthesis step proposed for this round's audit. */
  proposedConclusions: z.array(ProposedConclusion),
  audit: z.strictObject({
    path: z.string().regex(/^audit\/audit-[a-f0-9]{64}\.json$/),
    sha256: Sha256Hex,
    auditId: Id,
  }),
  evidenceReview: ReviewRef,
  legalReview: ReviewRef,
  actions: z.array(CorrectionAction),
});
export type CorrectionRound = z.infer<typeof CorrectionRound>;

export const CorrectionLoopRecord = z
  .strictObject({
    formatVersion: z.literal('correction-loop-1'),
    loopId: Id,
    taskId: RequestId,
    /** Caller-supplied; never defaulted to the clock. */
    decidedOn: IsoDate,
    maxRounds: z.number().int().positive().max(MAX_CORRECTION_ROUNDS),
    /** The record this one continues, whose rounds it carries forward. */
    continuesFrom: ArtifactRef(CORRECTION_LOOP_PATH).nullable(),
    rounds: z.array(CorrectionRound).min(1),
    outcome: CorrectionLoopOutcome,
    stopReason: LoopStopReason,
    limitations: z.array(Text(STATEMENT_MAX)),
  })
  .superRefine((loop, ctx) => {
    loop.rounds.forEach((round, i) => {
      if (round.round !== i + 1)
        ctx.addIssue({
          code: 'custom',
          path: ['rounds', i, 'round'],
          message: `rounds are numbered from 1; expected ${i + 1}`,
        });
    });
    if (loop.rounds.length > loop.maxRounds)
      ctx.addIssue({
        code: 'custom',
        path: ['rounds'],
        message: `${loop.rounds.length} rounds exceed maxRounds ${loop.maxRounds}`,
      });
    if (!OUTCOME_FOR[loop.stopReason].includes(loop.outcome))
      ctx.addIssue({
        code: 'custom',
        path: ['outcome'],
        message: `stop reason ${loop.stopReason} cannot give outcome ${loop.outcome}`,
      });
    const last = loop.rounds[loop.rounds.length - 1]!;
    const passed = last.evidenceReview.verdict === 'pass' && last.legalReview.verdict === 'pass';
    if ((loop.stopReason === 'all-passed') !== passed)
      ctx.addIssue({
        code: 'custom',
        path: ['stopReason'],
        message: 'the loop stops as all-passed exactly when both final reviews pass',
      });
    const escalated =
      last.evidenceReview.verdict === 'escalate' || last.legalReview.verdict === 'escalate';
    if ((loop.stopReason === 'escalated') !== escalated)
      ctx.addIssue({
        code: 'custom',
        path: ['stopReason'],
        message: 'the loop stops as escalated exactly when a final review escalated',
      });
    // Nothing needed correcting only if the very first round passed.
    if (loop.outcome === 'not-required' && loop.rounds.length !== 1)
      ctx.addIssue({
        code: 'custom',
        path: ['outcome'],
        message: 'not-required means the first round passed; later passes are complete',
      });
    if (loop.outcome === 'complete' && loop.rounds.length === 1)
      ctx.addIssue({
        code: 'custom',
        path: ['outcome'],
        message: 'a loop whose first round passed is not-required, not complete',
      });
  });
export type CorrectionLoopRecord = z.infer<typeof CorrectionLoopRecord>;
