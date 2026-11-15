/**
 * PB-044 (phase 2): score a whole PB-043 evaluation run.
 *
 * Reads `run-record.json`, then scores each task's saved result with
 * `scoreSavedRun`. Read-only and offline.
 *
 * - The reference scores the anchor task (the site). A reference describes
 *   one subject, and the identity tasks are other parcels, so they are
 *   scored against an empty reference: gate, coverage, citations, and
 *   support, with no accuracy.
 * - The reference's bytes must hash to the SHA-256 the run recorded in
 *   `comparison.reference`, so a scorecard names exactly what was scored.
 *   A run that recorded no reference can still be scored; the binding then
 *   says `not-recorded-by-run`.
 * - A task with no saved result (failed, interrupted, or never started) is
 *   reported with its status and error and every requested field remaining;
 *   it never makes the scorer throw.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readEvaluationRunRecord } from './run-case.js';
import { scoreSavedRun, type RunScorecard } from './score-run.js';
import { RunReference, type DisagreementClassification } from '../schemas/run-scoring.js';
import type { EvaluationRunRecord } from '../schemas/evaluation-run.js';
import { ResearchRequest } from '../schemas/research-request.js';
import { readTaskContext } from '../orchestration/task-artifacts.js';

export type ReferenceBinding =
  /** The supplied file hashes to the SHA-256 the run recorded. */
  | 'matches-run'
  /** The run was started without `--reference`, so nothing binds the file to it. */
  | 'not-recorded-by-run';

export interface TaskScore {
  taskId: string;
  requestFile: string;
  role: 'anchor' | 'identity';
  apn: string | null;
  status: EvaluationRunRecord['tasks'][number]['status'];
  error: string | null;
  /** Whether this task was compared with the reference's entries. */
  scoredAgainst: 'reference' | 'no-reference';
  /** Null when the task saved no result. */
  scorecard: RunScorecard | null;
  /** Requested fields the run left without a finding (all of them when no result was saved). */
  remainingFieldIds: string[];
}

export interface EvaluationRunScore {
  caseId: string;
  runId: string;
  mode: EvaluationRunRecord['mode'];
  runStatus: EvaluationRunRecord['status'];
  reference: { sha256: string; binding: ReferenceBinding; fictional: boolean } | null;
  tasks: TaskScore[];
  totals: {
    tasks: number;
    scored: number;
    withoutResult: number;
    requested: number;
    attempted: number;
    remaining: number;
  };
  /** What a reader must know before quoting these numbers. */
  limitations: string[];
}

export class ReferenceMismatch extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReferenceMismatch';
  }
}

export interface ScoreEvaluationRunOptions {
  /** The RunReference file. Omit to score without accuracy. */
  referencePath?: string;
  /** Classifications for the anchor task's comparison table. */
  classifications?: DisagreementClassification[];
  numberTolerance?: number;
}

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function emptyReference(caseId: string, fictional: boolean): RunReference {
  return RunReference.parse({
    formatVersion: 'run-reference-1',
    caseId,
    description: 'No reference entries: scored for gate, coverage, citations, and support only.',
    referenceAsOf: '1970-01-01',
    fictional,
    entries: [],
  });
}

/**
 * A task without a result recorded no field lists, so its requested fields
 * come from the request: the workspace's copy when one was built, else the
 * case directory's. Null when neither can be read.
 */
function requestedFieldIds(
  runDir: string,
  record: EvaluationRunRecord,
  task: EvaluationRunRecord['tasks'][number],
): string[] | null {
  try {
    if (task.workspacePath !== null)
      return [
        ...readTaskContext(join(runDir, task.workspacePath), task.taskId).request.requestedFieldIds,
      ];
  } catch {
    // Fall through to the case directory.
  }
  try {
    const request = ResearchRequest.parse(
      JSON.parse(
        readFileSync(join(record.configuration.caseDir, 'requests', task.requestFile), 'utf8'),
      ),
    );
    return [...request.requestedFieldIds];
  } catch {
    return null;
  }
}

/** Score every task of a saved PB-043 run. */
export function scoreEvaluationRun(
  runDirInput: string,
  options: ScoreEvaluationRunOptions = {},
): EvaluationRunScore {
  const runDir = resolve(runDirInput);
  const record = readEvaluationRunRecord(runDir);
  const limitations: string[] = [];

  let reference: RunReference | null = null;
  let binding: EvaluationRunScore['reference'] = null;
  if (options.referencePath !== undefined) {
    const bytes = readFileSync(resolve(options.referencePath));
    const hash = sha256(bytes);
    const recorded = record.comparison.reference;
    if (recorded !== 'not supplied' && recorded.sha256 !== hash) {
      throw new ReferenceMismatch(
        `the reference hashes to ${hash}, but run ${record.runId} recorded ${recorded.sha256}; score with the file the run named`,
      );
    }
    reference = RunReference.parse(JSON.parse(bytes.toString('utf8')));
    if (reference.caseId !== record.caseId) {
      throw new ReferenceMismatch(
        `the reference is for case ${reference.caseId}, but run ${record.runId} is case ${record.caseId}`,
      );
    }
    binding = {
      sha256: hash,
      binding: recorded === 'not supplied' ? 'not-recorded-by-run' : 'matches-run',
      fictional: reference.fictional,
    };
    if (recorded === 'not supplied')
      limitations.push(
        'The run was started without --reference, so nothing in its record binds this reference to it.',
      );
    if (reference.fictional)
      limitations.push('The reference is fictional; these scores test the scorer, not the engine.');
  } else {
    limitations.push('No reference was supplied, so accuracy is not scored.');
  }
  if (record.mode === 'dry-run')
    limitations.push(
      'Dry run: the synthesis steps were planned, not launched, so fields they would answer stay remaining.',
    );
  if (record.status !== 'completed')
    limitations.push(`The run ended ${record.status}; tasks without a saved result score nothing.`);

  const anchorCount = record.tasks.filter((task) => task.role === 'anchor').length;
  if (reference !== null && anchorCount !== 1)
    limitations.push(
      `The run has ${anchorCount} anchor tasks; the reference is compared with each of them.`,
    );

  const empty = emptyReference(record.caseId, reference?.fictional ?? false);
  const tasks: TaskScore[] = record.tasks.map((task) => {
    const againstReference = reference !== null && task.role === 'anchor';
    const base = {
      taskId: task.taskId,
      requestFile: task.requestFile,
      role: task.role,
      apn: task.apn,
      status: task.status,
      error: task.error,
      scoredAgainst: againstReference ? ('reference' as const) : ('no-reference' as const),
    };
    if (task.workspacePath === null || task.resultPath === null) {
      const fieldIds = requestedFieldIds(runDir, record, task);
      if (fieldIds === null)
        limitations.push(
          `Task ${task.taskId} saved no result and its request could not be read, so its fields are not counted.`,
        );
      return { ...base, scorecard: null, remainingFieldIds: fieldIds ?? [] };
    }
    const scorecard = scoreSavedRun(join(runDir, task.workspacePath), task.taskId, {
      resultPath: task.resultPath,
      reference: againstReference ? reference! : empty,
      ...(task.verificationPath !== null ? { verificationPath: task.verificationPath } : {}),
      ...(againstReference && options.classifications
        ? { classifications: options.classifications }
        : {}),
      ...(options.numberTolerance !== undefined
        ? { numberTolerance: options.numberTolerance }
        : {}),
    });
    return { ...base, scorecard, remainingFieldIds: [...task.remainingFieldIds] };
  });

  let requested = 0;
  let attempted = 0;
  let remaining = 0;
  for (const task of tasks) {
    const coverage = task.scorecard?.scores?.coverage;
    if (coverage) {
      requested += coverage.requested;
      attempted += coverage.attempted;
      remaining += coverage.requested - coverage.attempted;
    } else {
      requested += task.remainingFieldIds.length;
      remaining += task.remainingFieldIds.length;
    }
  }
  const scored = tasks.filter((task) => task.scorecard !== null).length;

  return {
    caseId: record.caseId,
    runId: record.runId,
    mode: record.mode,
    runStatus: record.status,
    reference: binding,
    tasks,
    totals: {
      tasks: tasks.length,
      scored,
      withoutResult: tasks.length - scored,
      requested,
      attempted,
      remaining,
    },
    limitations,
  };
}
