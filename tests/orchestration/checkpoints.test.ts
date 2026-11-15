/**
 * Checkpoint publication and reading (PB-048): content addressing,
 * repeat-safety, interruption safety, corruption detection, and ordering.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { normalizeFailure } from '../../src/orchestration/diagnostics.js';
import {
  CHECKPOINTS_DIR,
  latestCheckpoint,
  readTaskCheckpoints,
  writeCheckpoint,
} from '../../src/orchestration/checkpoints.js';

const AT = '2026-11-11T00:00:00.000Z';

const roots: string[] = [];
const newRoot = () => {
  const path = mkdtempSync(join(tmpdir(), 'prebreak-checkpoint-'));
  roots.push(path);
  return path;
};
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

const budget = () => ({
  limits: {
    maxResearchRounds: 3,
    maxDelegationDepth: 1,
    maxTokens: 1000,
    maxToolCalls: 10,
    maxElapsedMs: 60_000,
    maxEstimatedCostUsd: 5,
  },
  totals: {
    researchRounds: 1,
    inputTokens: 10,
    outputTokens: 5,
    toolCalls: 2,
    elapsedMs: 100,
    estimatedCostUsd: 0.5,
  },
  remaining: {
    maxResearchRounds: 2,
    maxTokens: 985,
    maxToolCalls: 8,
    maxElapsedMs: 59_900,
    maxEstimatedCostUsd: 4.5,
  },
});

const checkpointInput = (overrides: Record<string, unknown> = {}) => ({
  taskId: 'task-1',
  createdAt: AT,
  stage: 'child-result-validated' as const,
  status: 'resumable' as const,
  completedStages: ['child-launch-accepted', 'child-result-received'] as const,
  pendingStages: ['evidence-transaction-committed'] as const,
  artifactRefs: [{ path: 'research/packets/x.json', sha256: 'a'.repeat(64) }],
  budget: budget(),
  ...overrides,
});

describe('writeCheckpoint', () => {
  it('publishes a content-addressed, hash-verified checkpoint', () => {
    const root = newRoot();
    const result = writeCheckpoint(root, checkpointInput());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.relativePath).toBe(`checkpoints/checkpoint-${result.sha256}.json`);
    expect(result.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.checkpointId).toMatch(/^checkpoint-[a-f0-9]{64}$/);
    expect(result.repeated).toBe(false);
    const history = readTaskCheckpoints(root, 'task-1');
    expect(history).toHaveLength(1);
    expect(history[0]!.checkpointId).toBe(result.checkpointId);
    expect(history[0]!.sequence).toBe(1);
    expect(history[0]!.budget?.remaining).toEqual(budget().remaining);
  });

  it('appends: an identical logical checkpoint later in history gets the next sequence', () => {
    const root = newRoot();
    const first = writeCheckpoint(root, checkpointInput());
    const second = writeCheckpoint(root, checkpointInput());
    expect(first.ok && second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.repeated).toBe(false);
      expect(second.sha256).not.toBe(first.sha256);
    }
    const history = readTaskCheckpoints(root, 'task-1');
    expect(history.map((c) => c.sequence)).toEqual([1, 2]);
    // The bodies differ only in sequence; the checkpointIds still differ.
    expect(new Set(history.map((c) => c.checkpointId)).size).toBe(2);
  });

  it('different state produces a different checkpoint and a later sequence', () => {
    const root = newRoot();
    writeCheckpoint(root, checkpointInput());
    const next = writeCheckpoint(
      root,
      checkpointInput({
        completedStages: ['child-launch-accepted', 'child-result-received', 'artifact-published'],
      }),
    );
    expect(next.ok).toBe(true);
    const history = readTaskCheckpoints(root, 'task-1');
    expect(history).toHaveLength(2);
    expect(history[1]!.sequence).toBe(2);
    expect(new Set(history.map((c) => c.checkpointId)).size).toBe(2);
  });

  it('an invalid checkpoint is refused with a structured checkpoint-failed result', () => {
    const root = newRoot();
    const result = writeCheckpoint(
      root,
      checkpointInput({
        status: 'failed',
        // failed status demands an error and a failed stage.
      }),
    );
    expect(result).toMatchObject({ ok: false, code: 'checkpoint-failed' });
    expect(readTaskCheckpoints(root, 'task-1')).toHaveLength(0);
  });

  it('an unpublishable location fails without touching earlier checkpoints', () => {
    const root = newRoot();
    const good = writeCheckpoint(root, checkpointInput());
    expect(good.ok).toBe(true);
    // A file used as the workspace root cannot hold a checkpoints directory.
    const fileAsRoot = join(root, 'file');
    writeFileSync(fileAsRoot, 'not a directory');
    const bad = writeCheckpoint(fileAsRoot, checkpointInput({ taskId: 'task-2' }));
    expect(bad).toMatchObject({ ok: false, code: 'checkpoint-failed' });
    expect(readTaskCheckpoints(root, 'task-1')).toHaveLength(1);
  });
});

describe('readTaskCheckpoints / latestCheckpoint', () => {
  it('returns only the requested task checkpoints, ordered by sequence', () => {
    const root = newRoot();
    writeCheckpoint(root, checkpointInput());
    writeCheckpoint(
      root,
      checkpointInput({ taskId: 'task-2', completedStages: ['child-launch-accepted'] }),
    );
    writeCheckpoint(
      root,
      checkpointInput({ completedStages: ['child-launch-accepted', 'artifact-published'] }),
    );
    expect(readTaskCheckpoints(root, 'task-1').map((c) => c.sequence)).toEqual([1, 2]);
    expect(readTaskCheckpoints(root, 'task-2').map((c) => c.sequence)).toEqual([1]);
  });

  it('an absent checkpoint directory is an empty history, not an error', () => {
    expect(readTaskCheckpoints(newRoot(), 'task-1')).toEqual([]);
  });

  it('a corrupt or foreign checkpoint file fails loudly (no silent skipping)', () => {
    const root = newRoot();
    writeCheckpoint(root, checkpointInput());
    mkdirSync(join(root, CHECKPOINTS_DIR), { recursive: true });
    writeFileSync(
      join(root, CHECKPOINTS_DIR, 'checkpoint-' + 'b'.repeat(64) + '.json'),
      '{"taskId": "task-1"}\n',
    );
    expect(() => readTaskCheckpoints(root, 'task-1')).toThrow(/hash mismatch/);
  });

  it('an unrecognized checkpoint file name fails loudly', () => {
    const root = newRoot();
    mkdirSync(join(root, CHECKPOINTS_DIR), { recursive: true });
    writeFileSync(join(root, CHECKPOINTS_DIR, 'checkpoint-draft.json'), '{}\n');
    expect(() => readTaskCheckpoints(root, 'task-1')).toThrow(/unrecognized checkpoint file name/);
  });

  it('latestCheckpoint picks the newest compatible checkpoint by stage needs', () => {
    const root = newRoot();
    writeCheckpoint(root, checkpointInput());
    const resumable = writeCheckpoint(
      root,
      checkpointInput({
        status: 'failed',
        failedStages: [{ stage: 'run-stopped', reason: 'budget' }],
        error: normalizeFailure({ code: 'budget-exhausted', cause: 'budget', stage: 'lead-step' }),
      }),
    );
    expect(resumable.ok).toBe(true);
    const latest = latestCheckpoint(root, 'task-1');
    expect(latest?.sequence).toBe(2);
    const finished = latestCheckpoint(root, 'task-1', (c) => c.status === 'complete');
    expect(finished).toBeUndefined();
    const validated = latestCheckpoint(root, 'task-1', (c) =>
      c.completedStages.includes('child-result-validated'),
    );
    expect(validated).toBeUndefined();
  });
});
