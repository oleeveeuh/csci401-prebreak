/**
 * PB-044 phase 2: scoring a whole PB-043 run. Offline: the Sanger case runs
 * dry on PB-047's saved-source resolvers. The reference here is fictional.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  EvaluationInterrupt,
  SANGER_CASE_CONFIG,
  runEvaluationCase,
  sangerCaseResolvers,
  type RunEvaluationCaseOptions,
} from '../../src/evaluation/run-case.js';
import {
  ReferenceMismatch,
  scoreEvaluationRun,
} from '../../src/evaluation/score-evaluation-run.js';
import { applyFault } from '../../src/evaluation/failure-injection.js';
import { tempRoots } from '../helpers/lead-fixtures.js';

const roots = tempRoots('pb044-score-run-');
const keep = tempRoots('pb044-score-run-shared-');
afterEach(roots.cleanupRoots);

const BUNDLE = resolve('examples/evaluation/sanger-run-01');
const fixedClock = () => new Date('2026-11-13T21:00:00.000Z');

const options = (outputRoot: string): RunEvaluationCaseOptions => ({
  caseDir: BUNDLE,
  outputRoot,
  mode: 'dry-run',
  resolvers: sangerCaseResolvers(),
  config: SANGER_CASE_CONFIG,
  runDate: '2026-11-13',
  clock: fixedClock,
});

/** A fictional reference for the site (anchor) task: one agreement, one disagreement. */
function writeReference(dir: string, overrides: Record<string, unknown> = {}): string {
  const path = join(dir, 'reference.json');
  writeFileSync(
    path,
    JSON.stringify({
      formatVersion: 'run-reference-1',
      caseId: 'sanger-run-01',
      description: 'Fictional reference for tests; not the stakeholder report.',
      referenceAsOf: '2026-03-01',
      fictional: true,
      entries: [
        {
          fieldId: 'parcel.apn',
          outcome: 'value',
          values: [{ kind: 'text', value: '332-100-04' }],
          referenceLocator: 'fictional p. 1',
        },
        {
          fieldId: 'parcel.state',
          outcome: 'value',
          values: [{ kind: 'text', value: 'NV' }],
          referenceLocator: 'fictional p. 1',
        },
      ],
      ...overrides,
    }),
  );
  return path;
}

describe('PB-044: scoring a whole PB-043 run', () => {
  let refDir: string;
  let referencePath: string;
  let boundRunDir: string;
  let unboundRunDir: string;

  beforeAll(async () => {
    refDir = keep.newRoot();
    referencePath = writeReference(refDir);
    boundRunDir = (await runEvaluationCase({ ...options(keep.newRoot()), referencePath })).runDir;
    unboundRunDir = (await runEvaluationCase(options(keep.newRoot()))).runDir;
    return keep.cleanupRoots;
  }, 60_000);

  it('scores the anchor task against the reference and the identity tasks without one', () => {
    const score = scoreEvaluationRun(boundRunDir, { referencePath });
    expect(score.runStatus).toBe('completed');
    expect(score.reference).toMatchObject({ binding: 'matches-run', fictional: true });
    expect(score.tasks).toHaveLength(4);
    const anchor = score.tasks.find((task) => task.role === 'anchor')!;
    expect(anchor.scoredAgainst).toBe('reference');
    const rows = new Map(anchor.scorecard!.fields!.map((field) => [field.fieldId, field]));
    expect(rows.get('parcel.apn')!.accuracy).toBe('agree');
    expect(rows.get('parcel.state')!.accuracy).toBe('disagree');
    for (const task of score.tasks.filter((t) => t.role === 'identity')) {
      expect(task.scoredAgainst).toBe('no-reference');
      expect(task.scorecard!.scores!.accuracy.compared).toBe(0);
      expect(task.scorecard!.gate.passed).toBe(true);
    }
    // Support was checked: every task's PB-038 record was read.
    expect(rows.get('parcel.apn')!.support).not.toBe('not-checked');
    const sum = score.tasks.reduce((n, t) => n + t.scorecard!.scores!.coverage.attempted, 0);
    expect(score.totals).toMatchObject({ tasks: 4, scored: 4, withoutResult: 0, attempted: sum });
    expect(score.limitations.some((text) => /fictional/.test(text))).toBe(true);
    expect(score.limitations.some((text) => /Dry run/.test(text))).toBe(true);
  });

  it('refuses a reference whose bytes differ from the ones the run recorded', () => {
    const edited = join(roots.newRoot(), 'reference.json');
    writeFileSync(edited, `${readFileSync(referencePath, 'utf8')}\n`);
    expect(() => scoreEvaluationRun(boundRunDir, { referencePath: edited })).toThrow(
      ReferenceMismatch,
    );
  });

  it('refuses a reference for another case', () => {
    const other = writeReference(roots.newRoot(), { caseId: 'another-case' });
    expect(() => scoreEvaluationRun(unboundRunDir, { referencePath: other })).toThrow(
      /reference is for case another-case/,
    );
  });

  it('scores a run that recorded no reference, and says nothing binds the two', () => {
    const score = scoreEvaluationRun(unboundRunDir, { referencePath });
    expect(score.reference!.binding).toBe('not-recorded-by-run');
    expect(score.limitations.some((text) => /without --reference/.test(text))).toBe(true);
  });

  it('scores without a reference: no accuracy, everything else', () => {
    const score = scoreEvaluationRun(unboundRunDir);
    expect(score.reference).toBeNull();
    for (const task of score.tasks) {
      expect(task.scoredAgainst).toBe('no-reference');
      expect(task.scorecard!.scores!.accuracy.compared).toBe(0);
    }
    expect(score.limitations).toContain('No reference was supplied, so accuracy is not scored.');
  });
});

describe('PB-044: runs that did not finish', () => {
  it('reports a failed task with every requested field remaining, without throwing', async () => {
    // PB-024 is the one stage whose failure still fails its task.
    const applied = applyFault(options(roots.newRoot()), {
      kind: 'tool',
      card: 'PB-024',
      mode: 'unbuildable',
    });
    const { runDir } = await runEvaluationCase(applied.options);
    const score = scoreEvaluationRun(runDir);
    expect(score.runStatus).toBe('failed-partial');
    expect(score.totals.withoutResult).toBe(4);
    const site = score.tasks.find((task) => task.role === 'anchor')!;
    expect(site.status).toBe('failed');
    expect(site.scorecard).toBeNull();
    expect(site.error).toMatch(/PB-024/);
    const request = JSON.parse(
      readFileSync(join(BUNDLE, 'requests', site.requestFile), 'utf8'),
    ) as { requestedFieldIds: string[] };
    expect(site.remainingFieldIds).toEqual(request.requestedFieldIds);
    expect(score.totals.remaining).toBe(score.totals.requested);
    expect(score.limitations.some((text) => /failed-partial/.test(text))).toBe(true);
  }, 30_000);

  it('scores an interrupted run: finished tasks count, unstarted ones read their request', async () => {
    const applied = applyFault(options(roots.newRoot()), {
      kind: 'resume',
      afterEvent: 'task-completed',
      occurrence: 1,
    });
    let runDir: string | null = null;
    await expect(
      runEvaluationCase({
        ...applied.options,
        onEvent: (event) => {
          runDir ??= join(applied.options.outputRoot, 'sanger-run-01', event.runId);
          applied.options.onEvent?.(event);
        },
      }),
    ).rejects.toThrow(EvaluationInterrupt);
    const score = scoreEvaluationRun(runDir!);
    expect(score.runStatus).toBe('interrupted');
    expect(score.totals.scored).toBe(1);
    const unstarted = score.tasks.filter((task) => task.status === 'pending');
    expect(unstarted.length).toBeGreaterThan(0);
    for (const task of unstarted) {
      expect(task.scorecard).toBeNull();
      expect(task.remainingFieldIds.length).toBeGreaterThan(0);
    }
  }, 30_000);
});
