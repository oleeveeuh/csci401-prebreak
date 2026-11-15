/**
 * Checkpoint publication and reading for orchestration runs (PB-048).
 *
 * A checkpoint is published through the same boundary as every stage
 * artifact: canonical JSON, content-addressed name
 * (`checkpoints/checkpoint-<sha256>.json`), atomic hard-link publication
 * that never overwrites (`publishArtifactOnce`). That gives checkpoints the
 * properties the orchestration needs for free:
 *
 * - **Safe under interruption** — an interrupted publication leaves no
 *   checkpoint file (private temp + atomic link), so a checkpoint that
 *   exists has committed.
 * - **Repeat-safe** — identical inputs reproduce identical bytes at the
 *   same path; a resumed run that re-checkpoints the same state is a no-op
 *   (`repeated: true`).
 * - **Immutable** — nothing rewrites or deletes a published checkpoint; a
 *   later checkpoint links to the one before it.
 *
 * Checkpoints are diagnostic/recovery aids, not the canonical state. The
 * Lead's plan and coverage files, the PB-021 transaction chain, and the
 * content-addressed stage artifacts remain the source of truth; a
 * checkpoint only records, hash-bound, what that state is. Subagents never
 * write checkpoints — the parent orchestrator publishes them.
 */
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  Checkpoint,
  CHECKPOINT_FORMAT_VERSION,
  type Checkpoint as CheckpointType,
  type CheckpointStage,
} from '../schemas/checkpoint.js';
import type { BudgetLimits, BudgetUsageTotals } from '../schemas/run-record.js';
import type { ArtifactRef, NormalizedError } from '../schemas/diagnostics.js';
import { normalizeFailure, type DiagnosticEmit } from './diagnostics.js';
import {
  artifactExists,
  artifactHash,
  canonicalJson,
  publishArtifactOnce,
  readArtifactBytes,
} from './task-artifacts.js';

/** Where checkpoints live, inside a stakeholder workspace. */
export const CHECKPOINTS_DIR = 'checkpoints';
const CHECKPOINT_PATH_PATTERN = /^checkpoints\/checkpoint-([a-f0-9]{64})\.json$/;

/** Everything the writer needs; the id and path are derived, never supplied. */
export interface CheckpointInput {
  taskId: string;
  runId?: string;
  /** Caller-supplied (determinism rule): identical inputs → identical bytes. */
  createdAt: string;
  stage: CheckpointStage;
  status: CheckpointType['status'];
  completedStages: readonly CheckpointStage[];
  pendingStages: readonly CheckpointStage[];
  failedStages?: ReadonlyArray<{ stage: CheckpointStage; reason: string }>;
  precedingCheckpoint?: ArtifactRef;
  artifactRefs?: readonly ArtifactRef[];
  /**
   * Budget at checkpoint time: what was set, used, and what remains.
   * Omitted honestly by stages that own no full PB-014 BudgetController.
   */
  budget?: {
    limits: BudgetLimits;
    totals: BudgetUsageTotals;
    remaining: Readonly<Record<string, number>>;
  };
  error?: NormalizedError;
  note?: string;
}

export type CheckpointWriteResult =
  | {
      ok: true;
      /** Workspace-relative path of the published checkpoint. */
      relativePath: string;
      /** Absolute path of the published checkpoint. */
      path: string;
      checkpointId: string;
      sha256: string;
      /** True when an identical checkpoint already existed (repeat-safe). */
      repeated: boolean;
    }
  | {
      ok: false;
      /** Always 'checkpoint-failed': the checkpoint could not be validated or published. */
      code: 'checkpoint-failed';
      message: string;
    };

/**
 * Validate and publish one checkpoint. The `sequence` is derived from the
 * task's existing checkpoint history (count + 1), so callers never invent
 * one and identical state in the same history yields identical bytes.
 * Validation failure or publication failure returns a structured result —
 * a failed checkpoint never marks a stage resumable, and earlier
 * checkpoints are untouched.
 */
export function writeCheckpoint(root: string, input: CheckpointInput): CheckpointWriteResult {
  try {
    const history = readTaskCheckpoints(root, input.taskId);
    const sequence = history.length + 1;
    const body = {
      formatVersion: CHECKPOINT_FORMAT_VERSION,
      taskId: input.taskId,
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      createdAt: input.createdAt,
      sequence,
      status: input.status,
      stage: input.stage,
      completedStages: [...input.completedStages].sort(),
      pendingStages: [...input.pendingStages].sort(),
      // Always emit the defaulted arrays: the id is derived from the body,
      // and the id must re-derive identically from the parsed record (which
      // materializes these defaults on read).
      failedStages: (input.failedStages ?? []).map((failed) => ({ ...failed })),
      ...(input.precedingCheckpoint !== undefined
        ? { precedingCheckpoint: input.precedingCheckpoint }
        : {}),
      artifactRefs: [...(input.artifactRefs ?? [])],
      ...(input.budget !== undefined ? { budget: input.budget } : {}),
      ...(input.error !== undefined ? { error: input.error } : {}),
      ...(input.note !== undefined ? { note: input.note } : {}),
    };
    const checkpointId = `checkpoint-${artifactHash(canonicalJson(body))}`;
    const bytes = canonicalJson(Checkpoint.parse({ ...body, checkpointId }));
    // The file name carries the FULL bytes hash (the repository's
    // content-addressing rule, same as audit/): the checkpointId stays the
    // body-derived stable identity, and the name proves the file contents.
    const fileSha256 = artifactHash(bytes);
    const relativePath = `checkpoints/checkpoint-${fileSha256}.json`;
    const { path, repeated } = publishArtifactOnce(root, relativePath, bytes);
    return {
      ok: true,
      relativePath,
      path,
      checkpointId,
      sha256: fileSha256,
      repeated,
    };
  } catch (cause) {
    return {
      ok: false,
      code: 'checkpoint-failed',
      message: `the checkpoint could not be validated or published: ${describe(cause)}`,
    };
  }
}

const describe = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/**
 * Read every checkpoint of one task, hash-verified and schema-validated,
 * ordered by sequence (then content hash as the deterministic tiebreak).
 * Throws on any corrupt or foreign checkpoint file in the directory — the
 * same fail-loud rule as the evidence store's transaction chain, because
 * silently skipping a corrupt checkpoint would misreport resumability.
 * An empty or absent directory is an empty history, not an error.
 */
export function readTaskCheckpoints(root: string, taskId: string): CheckpointType[] {
  if (!artifactExists(root, CHECKPOINTS_DIR)) return [];
  const dir = join(root, CHECKPOINTS_DIR);
  if (!lstatSync(dir).isDirectory()) {
    throw new Error(`the checkpoint area is not a directory: ${CHECKPOINTS_DIR}`);
  }
  const names = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name)
    .sort();
  const checkpoints: CheckpointType[] = [];
  for (const name of names) {
    const relativePath = `${CHECKPOINTS_DIR}/${name}`;
    const match = CHECKPOINT_PATH_PATTERN.exec(relativePath);
    if (match === null) {
      throw new Error(`unrecognized checkpoint file name: ${relativePath}`);
    }
    const bytes = readArtifactBytes(root, relativePath);
    if (artifactHash(bytes) !== match[1]) {
      throw new Error(`checkpoint hash mismatch: ${relativePath}`);
    }
    const parsed = Checkpoint.parse(JSON.parse(bytes.toString('utf8')) as unknown);
    // The checkpointId is derived from the record body: recompute it so a
    // file whose id names other bytes never reads as a valid checkpoint.
    const body: Record<string, unknown> = { ...parsed };
    delete body.checkpointId;
    const recomputed = `checkpoint-${artifactHash(canonicalJson(body))}`;
    if (recomputed !== parsed.checkpointId) {
      throw new Error(`checkpoint identity mismatch: ${relativePath}`);
    }
    if (parsed.taskId === taskId) checkpoints.push(parsed);
  }
  return checkpoints.sort((a, b) =>
    a.sequence !== b.sequence ? a.sequence - b.sequence : a.checkpointId < b.checkpointId ? -1 : 1,
  );
}

/**
 * The latest checkpoint of a task that satisfies `needs`, or undefined when
 * none does. Resumability is decided by stage lists and artifact bindings —
 * never by runId or timestamps.
 */
export function latestCheckpoint(
  root: string,
  taskId: string,
  needs?: (checkpoint: CheckpointType) => boolean,
): CheckpointType | undefined {
  const history = readTaskCheckpoints(root, taskId);
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const checkpoint = history[index]!;
    if (needs === undefined || needs(checkpoint)) return checkpoint;
  }
  return undefined;
}

export interface CheckpointEventBinding {
  /** Stable event codes for this stage's published/failed checkpoint events. */
  codes: { published: string; failed: string };
  /** Base correlation fields set explicitly (the emitter may not merge them). */
  taskId?: string;
  runId?: string;
  stage?: string;
  /** Correlation fields copied onto both events. */
  executionId?: string;
  assignmentSha256?: string;
  role?: string;
  attempt?: number;
  sessionId?: string;
}

/**
 * Publish one checkpoint and emit its diagnostic event through a stage's
 * emitter — the single shape every pre/post-delegation boundary uses. A
 * checkpoint failure emits the failed event and never throws: diagnostics
 * fail open, and the caller's run outcome stays authoritative.
 */
export function writeCheckpointEmitting(
  root: string,
  input: CheckpointInput,
  emit: DiagnosticEmit,
  binding: CheckpointEventBinding,
): void {
  const result = writeCheckpoint(root, input);
  if (result.ok) {
    emit({
      severity: 'info',
      category: 'checkpoint',
      code: binding.codes.published,
      status: 'checkpointed',
      ...(binding.taskId !== undefined ? { taskId: binding.taskId } : {}),
      ...(binding.runId !== undefined ? { runId: binding.runId } : {}),
      ...(binding.stage !== undefined ? { stage: binding.stage } : {}),
      ...(binding.executionId !== undefined ? { executionId: binding.executionId } : {}),
      ...(binding.assignmentSha256 !== undefined
        ? { assignmentSha256: binding.assignmentSha256 }
        : {}),
      ...(binding.role !== undefined ? { role: binding.role } : {}),
      ...(binding.attempt !== undefined ? { attempt: binding.attempt } : {}),
      ...(binding.sessionId !== undefined ? { sessionId: binding.sessionId } : {}),
      checkpoint: { path: result.relativePath, sha256: result.sha256 },
      detail: {
        checkpointStage: input.stage,
        checkpointStatus: input.status,
        repeated: result.repeated,
      },
    });
  } else {
    emit({
      severity: 'warning',
      category: 'checkpoint',
      code: binding.codes.failed,
      status: 'failed',
      ...(binding.taskId !== undefined ? { taskId: binding.taskId } : {}),
      ...(binding.runId !== undefined ? { runId: binding.runId } : {}),
      ...(binding.stage !== undefined ? { stage: binding.stage } : {}),
      ...(binding.executionId !== undefined ? { executionId: binding.executionId } : {}),
      ...(binding.assignmentSha256 !== undefined
        ? { assignmentSha256: binding.assignmentSha256 }
        : {}),
      ...(binding.role !== undefined ? { role: binding.role } : {}),
      ...(binding.attempt !== undefined ? { attempt: binding.attempt } : {}),
      error: normalizeFailure({
        code: 'checkpoint-failed',
        cause: result.message,
        stage: input.stage,
        operation: 'checkpoint',
        // The stage's own artifacts are the durable record; resumability
        // claims must rest on them, not on this checkpoint.
        partialWorkPreserved: true,
        suggestedAction:
          'do not rely on this checkpoint; the stage content-addressed artifacts remain authoritative',
      }),
      detail: { checkpointStage: input.stage },
    });
  }
}
