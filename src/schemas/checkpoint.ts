/**
 * Checkpoints: validated records of safely completed work at orchestration
 * boundaries (PB-048).
 *
 * A checkpoint is NOT research state. The canonical research state stays
 * where it has always been — the Lead's plan and coverage files, the PB-021
 * transaction chain, content-addressed stage artifacts. A checkpoint is a
 * validated, content-addressed *statement about* that state: which stages
 * committed, which are pending, what remains of the budget, and which
 * artifacts to resume from. Because it is written through the same atomic,
 * repeat-safe publication as every stage artifact (publishArtifactOnce), a
 * checkpoint that exists has committed; an interrupted write leaves no file.
 *
 * Honesty rules enforced by the schema and its writers:
 *
 * - A checkpoint never implies evidence was stored, verified, reviewed, or
 *   released unless that operation actually committed — the stage lists name
 *   checkpoint boundaries, and a stage is listed as complete only by the
 *   component that observed the commit.
 * - `failed` checkpoints carry the normalized error; `complete` checkpoints
 *   carry no failed stages.
 * - Timestamps are caller-supplied (`createdAt`), never defaulted to the
 *   wall clock, so identical inputs reproduce identical bytes at the same
 *   content-addressed path.
 * - Compatibility for resume is decided by task, stage lists, and artifact
 *   hashes — never by runId (a runId names one attempt, not compatible
 *   state) and never by timestamps.
 */
import { z } from 'zod';
import { IsoDate } from './project-input.js';
import { BudgetLimits, BudgetUsageTotals } from './run-record.js';
import { ArtifactRef, NormalizedError as NormalizedErrorSchema } from './diagnostics.js';

export const CHECKPOINT_FORMAT_VERSION = 'checkpoint-1';
export type CheckpointFormatVersion = typeof CHECKPOINT_FORMAT_VERSION;

/**
 * The orchestration boundaries a checkpoint can mark. A stage is listed as
 * complete only by the deterministic parent code that observed the commit;
 * subagents never write checkpoints.
 */
export const CHECKPOINT_STAGES = [
  /** The workspace was initialized/inspected and its context revalidated. */
  'context-revalidated',
  /** The Lead's plan (or a revision of it) was published. */
  'plan-published',
  /** A delegation's write-ahead state was saved and the child was accepted for launch. */
  'child-launch-accepted',
  /** A child's result was received and its usage recorded. */
  'child-result-received',
  /** A child's result passed validation and its packet/record was published. */
  'child-result-validated',
  /** A stage artifact was published (content-addressed, repeat-safe). */
  'artifact-published',
  /** A PB-021-ready evidence handoff was prepared (not yet appended). */
  'evidence-handoff-prepared',
  /** A PB-021 evidence transaction committed to the store. */
  'evidence-transaction-committed',
  /** The PB-038 verification record was published. */
  'verification-completed',
  /** The PB-041 audit/review records were published. */
  'review-completed',
  /** The PB-019 candidate snapshot was published. */
  'candidate-published',
  /** The PB-042 release gate sequence completed (released or structurally rejected). */
  'release-gate-completed',
  /** The Lead loop saved its state and stopped (finished or budget-exhausted). */
  'run-stopped',
] as const;
export const CheckpointStage = z.enum(CHECKPOINT_STAGES);
export type CheckpointStage = (typeof CHECKPOINT_STAGES)[number];

/** How far the checkpointed work had gotten when the checkpoint was taken. */
export const CHECKPOINT_STATUSES = ['complete', 'incomplete', 'failed', 'resumable'] as const;
export const CheckpointStatus = z.enum(CHECKPOINT_STATUSES);
export type CheckpointStatus = z.infer<typeof CheckpointStatus>;

/** One failed stage and why it failed. */
const FailedStage = z.strictObject({
  stage: CheckpointStage,
  /** Bounded sanitized reason. */
  reason: z.string().min(1).max(512),
});
export type FailedStage = z.infer<typeof FailedStage>;

/** Budget state at checkpoint time: what was set, what was used, what is left. */
const CheckpointBudget = z.strictObject({
  limits: BudgetLimits,
  totals: BudgetUsageTotals,
  /** Remaining per consumable limit name; never negative. */
  remaining: z.record(z.string(), z.number().nonnegative()),
});
export type CheckpointBudget = z.infer<typeof CheckpointBudget>;

/**
 * `checkpoint-1`: one validated checkpoint record. The file lives at
 * `checkpoints/checkpoint-<sha256>.json` where the hash is the content hash
 * of the canonical bytes (minus the checkpointId, which is derived from
 * those bytes the same way auditId is).
 */
export const Checkpoint = z
  .strictObject({
    formatVersion: z.literal(CHECKPOINT_FORMAT_VERSION),
    /** Content-derived id: `checkpoint-` + sha256 of the body. */
    checkpointId: z.string().regex(/^checkpoint-[a-f0-9]{64}$/),
    taskId: z.string().trim().min(1).max(128),
    /** The run that took the checkpoint, when its caller supplied one. */
    runId: z.string().trim().min(1).max(128).optional(),
    /** Caller-supplied (determinism rule); not a default of the wall clock. */
    createdAt: IsoDate,
    /** 1-based position of this checkpoint within the task's checkpoint history. */
    sequence: z.number().int().positive(),
    status: CheckpointStatus,
    /** The boundary this checkpoint was taken at. */
    stage: CheckpointStage,
    /** Stages that committed before this checkpoint, sorted, deduped. */
    completedStages: z.array(CheckpointStage).max(CHECKPOINT_STAGES.length),
    /** Stages still to run, sorted, deduped. */
    pendingStages: z.array(CheckpointStage).max(CHECKPOINT_STAGES.length),
    /** Stages that failed, when the checkpoint records a failure. */
    failedStages: z.array(FailedStage).max(8).default([]),
    /** The checkpoint taken immediately before this one, when known. */
    precedingCheckpoint: ArtifactRef.optional(),
    /** Hash-bound artifacts the resumed work starts from (plan, packets, snapshots…). */
    artifactRefs: z.array(ArtifactRef).max(16).default([]),
    /**
     * Budget at checkpoint time (limits, totals, remaining). Optional
     * honestly: stages that own no full PB-014 BudgetController (the
     * per-field synthesis steps and the PB-041 reviews, whose budget is
     * runtime-owned) omit it rather than fabricate one.
     */
    budget: CheckpointBudget.optional(),
    /** The normalized failure, exactly when status is 'failed'. */
    error: NormalizedErrorSchema.optional(),
    /** Bounded note; sanitized by the writer. */
    note: z.string().max(512).optional(),
  })
  .superRefine((checkpoint, ctx) => {
    const completed = new Set(checkpoint.completedStages);
    if (completed.size !== checkpoint.completedStages.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['completedStages'],
        message: 'completedStages repeats a stage',
      });
    }
    const pending = new Set(checkpoint.pendingStages);
    if (pending.size !== checkpoint.pendingStages.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['pendingStages'],
        message: 'pendingStages repeats a stage',
      });
    }
    for (const stage of checkpoint.completedStages) {
      if (pending.has(stage)) {
        ctx.addIssue({
          code: 'custom',
          path: ['pendingStages'],
          message: `stage ${stage} is both completed and pending`,
        });
      }
    }
    for (const failed of checkpoint.failedStages) {
      if (completed.has(failed.stage)) {
        ctx.addIssue({
          code: 'custom',
          path: ['failedStages'],
          message: `stage ${failed.stage} is both completed and failed`,
        });
      }
    }
    if (checkpoint.status === 'failed') {
      if (checkpoint.error === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['error'],
          message: 'a failed checkpoint must carry its normalized error',
        });
      }
      if (checkpoint.failedStages.length === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['failedStages'],
          message: 'a failed checkpoint must name at least one failed stage',
        });
      }
    } else if (checkpoint.error !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['error'],
        message: 'only a failed checkpoint carries an error',
      });
    }
    if (checkpoint.status === 'complete' && checkpoint.completedStages.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['completedStages'],
        message: 'a complete checkpoint must list at least one completed stage',
      });
    }
  });
export type Checkpoint = z.infer<typeof Checkpoint>;

/**
 * A checkpoint is compatible with resumed work when it belongs to the same
 * task, its recorded stage list covers what the resuming stage needs, and
 * the artifacts it binds still hash to what it recorded. Stage membership
 * and artifact hashes are checked by callers that know their stage; this
 * helper checks the task and version, which every caller needs.
 */
export function checkpointIsCompatible(checkpoint: Checkpoint, query: { taskId: string }): boolean {
  return (
    checkpoint.formatVersion === CHECKPOINT_FORMAT_VERSION && checkpoint.taskId === query.taskId
  );
}
