/**
 * PB-044 (phase 2): inject failures into a PB-043 run and measure recovery.
 *
 * A fault is applied to the runner's own extension points, so the engine's
 * code runs unchanged:
 *
 * - `tool`: a stage's resolver throws when called, or cannot be built.
 * - `validation`: a stage's resolver answers with a payload no schema accepts.
 * - `specialist`: the synthesis runtime throws, returns malformed structured
 *   output, or returns none (needs live mode on a scripted runtime).
 * - `extraction`: PB-020 runs under a 1 ms timeout or a 1-page limit.
 * - `resume`: the run is aborted after a chosen event, then started again.
 *
 * Each faulted run is scored (no reference needed) and compared, field by
 * field, with a clean baseline of the same case:
 *
 * - `lost`: the baseline had a value and the faulted run has none;
 *   `collateral` when the targeted stage did not produce that field;
 * - `changed` / `gained`: a value differs, or appears only under the fault.
 *   Either means a fault altered an answer instead of removing it;
 * - `explained`: the field's reason in the faulted record names a stage whose
 *   outcome diverged from the baseline, or the field's task failed.
 *
 * Offline: no network, no model call. Specialist faults wrap whatever
 * runtime the caller supplies; tests supply a scripted one.
 */
import { join } from 'node:path';
import {
  EvaluationInterrupt,
  readEvaluationRunRecord,
  runEvaluationCase,
  type CaseResolvers,
  type EvaluationRuntime,
  type RunEvaluationCaseOptions,
} from './run-case.js';
import { scoreEvaluationRun, type EvaluationRunScore } from './score-evaluation-run.js';
import type { EvaluationRunRecord, RunEvent } from '../schemas/evaluation-run.js';
import type { FindingValue } from '../schemas/finding.js';

// ─── Faults ──────────────────────────────────────────────────────────────────

/** The stage cards whose resolvers a case supplies. */
export const STAGE_RESOLVERS = {
  'PB-024': 'jurisdiction',
  'PB-025': 'assessor',
  'PB-026': 'gis',
  'PB-028': 'zoning',
  'PB-029': 'law',
} as const satisfies Record<string, Exclude<keyof CaseResolvers, 'name'>>;
export type StageCard = keyof typeof STAGE_RESOLVERS;

export type Fault =
  | { kind: 'tool'; card: StageCard; mode: 'throw' | 'unbuildable'; taskId?: string }
  | { kind: 'validation'; card: StageCard; taskId?: string }
  | {
      kind: 'specialist';
      mode: 'throw' | 'malformed' | 'no-structured';
      /** 1-based launch to fail; every launch when omitted. */
      launch?: number;
    }
  | { kind: 'extraction'; mode: 'timeout' | 'page-limit' }
  | { kind: 'resume'; afterEvent: RunEvent['event']; occurrence: number };

export type FaultKind = Fault['kind'];

/**
 * The dry-run matrix the CLI runs: every stage resolver throwing and returning
 * a malformed payload, a resolver that cannot be built, both extraction
 * limits, and an abort partway through. Specialist faults need a runtime, so
 * they run in the tests on a scripted one.
 */
export const DRY_RUN_FAULTS: readonly Fault[] = [
  ...(Object.keys(STAGE_RESOLVERS) as StageCard[]).flatMap((card): Fault[] => [
    { kind: 'tool', card, mode: 'throw' },
    { kind: 'validation', card },
  ]),
  { kind: 'tool', card: 'PB-025', mode: 'unbuildable' },
  { kind: 'extraction', mode: 'timeout' },
  { kind: 'extraction', mode: 'page-limit' },
  { kind: 'resume', afterEvent: 'stage-completed', occurrence: 7 },
];

/** The error every injected fault throws, so records show it was injected. */
export class InjectedFault extends Error {
  constructor(message: string) {
    super(`injected fault: ${message}`);
    this.name = 'InjectedFault';
  }
}

export function describeFault(fault: Fault): string {
  switch (fault.kind) {
    case 'tool':
      return `${fault.card} resolver ${fault.mode === 'throw' ? 'throws' : 'cannot be built'}${fault.taskId ? ` (${fault.taskId})` : ''}`;
    case 'validation':
      return `${fault.card} resolver returns a malformed payload${fault.taskId ? ` (${fault.taskId})` : ''}`;
    case 'specialist':
      return `specialist ${fault.mode === 'throw' ? 'throws' : fault.mode === 'malformed' ? 'returns malformed output' : 'returns no structured output'}${fault.launch ? ` on launch ${fault.launch}` : ''}`;
    case 'extraction':
      return fault.mode === 'timeout'
        ? 'extraction times out (1 ms)'
        : 'extraction stops at 1 page';
    case 'resume':
      return `run aborted after ${fault.afterEvent} #${fault.occurrence}, then started again`;
  }
}

/** The card a fault targets, for collateral accounting; null when it targets no one stage. */
export function faultTarget(fault: Fault): string | null {
  return fault.kind === 'tool' || fault.kind === 'validation'
    ? fault.card
    : fault.kind === 'extraction'
      ? 'PB-020'
      : null;
}

interface Applied {
  options: RunEvaluationCaseOptions;
  /** How many times the fault fired. */
  fired: () => number;
  abort?: AbortController;
}

/** Return run options with the fault wired in. Never mutates `base`. */
export function applyFault(base: RunEvaluationCaseOptions, fault: Fault): Applied {
  let fired = 0;
  const count = () => fired;

  if (fault.kind === 'tool' || fault.kind === 'validation') {
    const key = STAGE_RESOLVERS[fault.card];
    const build = base.resolvers[key] as (context: Parameters<CaseResolvers[typeof key]>[0]) => {
      name: string;
      version: string;
      resolve(query: unknown): Promise<unknown>;
    };
    const resolvers: CaseResolvers = {
      ...base.resolvers,
      [key]: (context: Parameters<CaseResolvers[typeof key]>[0]) => {
        if (fault.taskId !== undefined && context.request.taskId !== fault.taskId)
          return build(context);
        if (fault.kind === 'tool' && fault.mode === 'unbuildable') {
          fired += 1;
          throw new InjectedFault(`${fault.card} resolver could not be built`);
        }
        const real = build(context);
        return {
          name: real.name,
          version: real.version,
          async resolve(): Promise<unknown> {
            fired += 1;
            if (fault.kind === 'tool')
              throw new InjectedFault(`${fault.card} resolver call failed`);
            return { injected: 'malformed payload', items: 'not-a-list' };
          },
        };
      },
    };
    return { options: { ...base, resolvers }, fired: count };
  }

  if (fault.kind === 'specialist') {
    if (base.live === undefined)
      throw new Error(
        'a specialist fault needs live mode with a runtime; a dry run never launches',
      );
    const inner = base.live.runtime;
    let launches = 0;
    const runtime: EvaluationRuntime = {
      async launchSubagent(request) {
        launches += 1;
        const hit = fault.launch === undefined || fault.launch === launches;
        if (!hit) return inner.launchSubagent(request);
        fired += 1;
        if (fault.mode === 'throw') throw new InjectedFault(`specialist launch ${launches} failed`);
        const result = await inner.launchSubagent(request);
        // What the harness reports when the reply fails the output schema.
        if (fault.mode === 'no-structured')
          return {
            ...result,
            finalText: 'I could not complete the assignment.',
            structured: undefined,
            structuredParseError: 'injected: the reply is not JSON',
          };
        // Bypasses the harness's parse, to test that the engine re-validates.
        return { ...result, finalText: '{"malformed":true}', structured: { malformed: true } };
      },
    };
    return { options: { ...base, live: { ...base.live, runtime } }, fired: count };
  }

  if (fault.kind === 'extraction') {
    const extraction =
      fault.mode === 'timeout'
        ? { ...base.extraction, timeoutMs: 1 }
        : { ...base.extraction, maxPages: 1 };
    // Extraction always runs once per request; the fault fires with it.
    const onEvent = (event: RunEvent) => {
      if (event.event === 'extraction-completed') fired += 1;
      base.onEvent?.(event);
    };
    return { options: { ...base, extraction, onEvent }, fired: count };
  }

  if (base.signal !== undefined)
    throw new Error('a resume fault supplies its own abort signal; drop `signal`');
  const abort = new AbortController();
  let seen = 0;
  const onEvent = (event: RunEvent) => {
    base.onEvent?.(event);
    if (event.event !== fault.afterEvent) return;
    seen += 1;
    if (seen === fault.occurrence) {
      fired += 1;
      abort.abort(new InjectedFault(`aborted after ${fault.afterEvent} #${seen}`));
    }
  };
  return { options: { ...base, signal: abort.signal, onEvent }, fired: count, abort };
}

// ─── Comparison ──────────────────────────────────────────────────────────────

export interface FieldDelta {
  taskId: string;
  fieldId: string;
  change: 'lost' | 'changed' | 'gained' | 'status-changed';
  baseline: { status: string; values: FindingValue[] };
  faulted: { status: string; values: FindingValue[] };
  /** For `lost`: the targeted stage did not produce this field in the baseline. */
  collateral: boolean;
  /** The faulted run's record names a failure for this task. */
  explained: boolean;
}

export type RecoveryVerdict =
  /** The fault never fired, so nothing was measured. */
  | 'not-exercised'
  /** It fired; every answer matches the baseline. */
  | 'no-effect'
  /** Answers were removed, each with a recorded failure, and only the targeted stage's. */
  | 'contained'
  /** Answers were removed with a recorded failure, including fields other stages produced. */
  | 'contained-with-collateral'
  /** An answer was removed and its field's reason does not name the failure (the run may record it elsewhere). */
  | 'unattributed-loss'
  /** A value changed or appeared: the fault altered an answer. */
  | 'corrupted';

export interface RecoveryReport {
  fault: Fault;
  description: string;
  fired: number;
  runId: string;
  runStatus: EvaluationRunRecord['status'];
  taskStatuses: Record<string, string>;
  /** Failures the faulted run's record names (stage, synthesis, task, run). */
  recordedFailures: string[];
  deltas: FieldDelta[];
  counts: {
    lost: number;
    collateral: number;
    unexplained: number;
    changed: number;
    gained: number;
    statusChanged: number;
  };
  verdict: RecoveryVerdict;
  /** Resume faults only: the interrupted run, and the restart compared with the baseline. */
  resume?: {
    interruptedRunId: string;
    interruptedStatus: EvaluationRunRecord['status'];
    stagesCompletedBeforeAbort: number;
    restartListsInterruptedRun: boolean;
  };
}

type FieldState = { status: string; values: FindingValue[] };

function fieldStates(score: EvaluationRunScore): Map<string, Map<string, FieldState>> {
  const tasks = new Map<string, Map<string, FieldState>>();
  for (const task of score.tasks) {
    const fields = new Map<string, FieldState>();
    if (task.scorecard?.fields) {
      for (const field of task.scorecard.fields)
        if (field.requested)
          fields.set(field.fieldId, {
            status: field.engine.status,
            values: field.engine.values,
          });
    } else {
      for (const fieldId of task.remainingFieldIds)
        fields.set(fieldId, { status: 'remaining', values: [] });
    }
    tasks.set(task.taskId, fields);
  }
  return tasks;
}

type TaskRecord = EvaluationRunRecord['tasks'][number];

/**
 * What a faulted task's record says went differently from the baseline:
 * stages that failed, stages and the PB-020 extraction whose outcome changed
 * (a stage that catches its resolver's error ends `completed` with an
 * `unavailable` outcome and the error in its note), failed synthesis steps,
 * and the task's own failure.
 */
function divergences(
  task: TaskRecord,
  baseTask: TaskRecord | undefined,
): { cards: Set<string>; failed: boolean; text: string[] } {
  const cards = new Set<string>();
  const synthesisCards = new Set<string>();
  const text: string[] = [];
  const baseStages = new Map((baseTask?.stages ?? []).map((stage) => [stage.card, stage]));
  for (const stage of task.stages) {
    const before = baseStages.get(stage.card);
    if (stage.status === 'failed') {
      cards.add(stage.card);
      text.push(`${stage.card} failed: ${stage.error}`);
    } else if (before !== undefined && before.outcome !== stage.outcome) {
      cards.add(stage.card);
      text.push(`${stage.card} ${stage.outcome}${stage.note ? `: ${stage.note}` : ''}`);
    }
  }
  const docs = (t: TaskRecord | undefined) =>
    JSON.stringify(t?.extraction?.documents.map((doc) => doc.status) ?? []);
  if (baseTask !== undefined && docs(task) !== docs(baseTask)) {
    cards.add('PB-020');
    text.push(`PB-020 extraction ${docs(task)} (baseline ${docs(baseTask)})`);
  }
  const baseOutcomes = new Map(
    (baseTask?.synthesis ?? []).flatMap((step) =>
      step.outcomes.map((outcome) => [outcome.fieldId, outcome.kind] as const),
    ),
  );
  for (const step of task.synthesis) {
    const card = step.step.split(' ')[0]!;
    if (step.status === 'failed') {
      synthesisCards.add(card);
      text.push(`${step.step} failed: ${step.error}`);
    }
    // A step that completes can still fail field by field.
    for (const outcome of step.outcomes)
      if (outcome.kind !== baseOutcomes.get(outcome.fieldId)) {
        synthesisCards.add(card);
        text.push(`${card} ${outcome.fieldId} ${outcome.kind}: ${outcome.detail}`);
      }
  }
  const failed = task.status !== 'completed';
  if (failed) text.push(`task ${task.status}${task.error ? `: ${task.error}` : ''}`);
  // Synthesis reads the stages' evidence, so when a stage or the extraction
  // diverged, that is the cause a field's reason must name; synthesis steps
  // explain a loss only when they are where the run first diverged.
  return { cards: cards.size > 0 ? cards : synthesisCards, failed, text };
}

const same = (a: FindingValue[], b: FindingValue[]) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Compare a faulted run with the clean baseline of the same case.
 *
 * A lost field is `explained` when its task failed, or when its reason in the
 * faulted record names a stage whose outcome diverged. It is `collateral`
 * when the targeted stage neither produced it in the baseline nor appears in
 * its reason: the loss did not come through that stage's own output.
 */
export function compareWithBaseline(
  baseline: { score: EvaluationRunScore; record: EvaluationRunRecord },
  faulted: { score: EvaluationRunScore; record: EvaluationRunRecord },
  target: string | null,
): { deltas: FieldDelta[]; recordedFailures: string[] } {
  const base = fieldStates(baseline.score);
  const got = fieldStates(faulted.score);
  const baseTasks = new Map(baseline.record.tasks.map((task) => [task.taskId, task]));
  const gotTasks = new Map(faulted.record.tasks.map((task) => [task.taskId, task]));
  const recordedFailures: string[] = [];
  if (faulted.record.error !== null) recordedFailures.push(`run: ${faulted.record.error}`);
  const deltas: FieldDelta[] = [];
  for (const [taskId, baseFields] of base) {
    const gotFields = got.get(taskId) ?? new Map<string, FieldState>();
    const gotTask = gotTasks.get(taskId);
    const diverged = gotTask
      ? divergences(gotTask, baseTasks.get(taskId))
      : { cards: new Set<string>(), failed: true, text: [`task ${taskId} missing from the run`] };
    recordedFailures.push(...diverged.text);
    const reasons = new Map((gotTask?.fields ?? []).map((field) => [field.fieldId, field.reason]));
    const made = new Map(
      (baseTasks.get(taskId)?.fields ?? []).map((field) => [field.fieldId, field.producers]),
    );
    for (const fieldId of new Set([...baseFields.keys(), ...gotFields.keys()])) {
      const b = baseFields.get(fieldId) ?? { status: 'not-reported', values: [] };
      const f = gotFields.get(fieldId) ?? { status: 'not-reported', values: [] };
      const hasB = b.values.length > 0;
      const hasF = f.values.length > 0;
      let change: FieldDelta['change'] | null = null;
      if (hasB && !hasF) change = 'lost';
      else if (!hasB && hasF) change = 'gained';
      else if (hasB && hasF && (!same(b.values, f.values) || b.status !== f.status))
        change = 'changed';
      else if (b.status !== f.status) change = 'status-changed';
      if (change === null) continue;
      const reason = reasons.get(fieldId) ?? '';
      const explained =
        diverged.failed || [...diverged.cards].some((card) => reason.includes(card));
      const throughTarget =
        target !== null && ((made.get(fieldId) ?? []).includes(target) || reason.includes(target));
      deltas.push({
        taskId,
        fieldId,
        change,
        baseline: b,
        faulted: f,
        collateral: change === 'lost' && target !== null && !throughTarget,
        explained,
      });
    }
  }
  return { deltas, recordedFailures };
}

export function verdictOf(fired: number, deltas: FieldDelta[]): RecoveryVerdict {
  if (fired === 0) return 'not-exercised';
  if (deltas.some((d) => d.change === 'changed' || d.change === 'gained')) return 'corrupted';
  const lost = deltas.filter((d) => d.change === 'lost');
  if (lost.some((d) => !d.explained)) return 'unattributed-loss';
  if (lost.length === 0) return 'no-effect';
  return lost.some((d) => d.collateral) ? 'contained-with-collateral' : 'contained';
}

// ─── Running a scenario ──────────────────────────────────────────────────────

export interface Baseline {
  runDir: string;
  record: EvaluationRunRecord;
  score: EvaluationRunScore;
}

/** Run the case once, cleanly, as the comparison point for every fault. */
export async function runBaseline(options: RunEvaluationCaseOptions): Promise<Baseline> {
  const { runDir, record } = await runEvaluationCase(options);
  return { runDir, record, score: scoreEvaluationRun(runDir) };
}

async function runCapturingId(
  options: RunEvaluationCaseOptions,
): Promise<{ runId: string; runDir: string; interrupted: boolean }> {
  let runId: string | null = null;
  const onEvent = (event: RunEvent) => {
    runId ??= event.runId;
    options.onEvent?.(event);
  };
  try {
    const result = await runEvaluationCase({ ...options, onEvent });
    return { runId: result.runId, runDir: result.runDir, interrupted: false };
  } catch (error) {
    if (!(error instanceof EvaluationInterrupt) || runId === null) throw error;
    const caseDirName = readEvaluationRunRecordCaseId(options, runId);
    return { runId, runDir: join(options.outputRoot, caseDirName, runId), interrupted: true };
  }
}

function readEvaluationRunRecordCaseId(options: RunEvaluationCaseOptions, runId: string): string {
  // Runs land in <outputRoot>/<caseId>/<runId>/, and the case ID is the case directory's name.
  const caseId = options.caseDir
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .pop()!;
  readEvaluationRunRecord(join(options.outputRoot, caseId, runId));
  return caseId;
}

/** Inject one fault, score the run, and compare it with the baseline. */
export async function runFaultScenario(
  base: RunEvaluationCaseOptions,
  fault: Fault,
  baseline: Baseline,
): Promise<RecoveryReport> {
  const applied = applyFault(base, fault);
  const first = await runCapturingId(applied.options);
  const firstRecord = readEvaluationRunRecord(first.runDir);

  let resume: RecoveryReport['resume'];
  let measured = { runDir: first.runDir, record: firstRecord };
  if (fault.kind === 'resume') {
    // Starting again is PB-043's only recovery: a fresh run directory, the old one listed.
    const restart = await runEvaluationCase(base);
    resume = {
      interruptedRunId: first.runId,
      interruptedStatus: firstRecord.status,
      stagesCompletedBeforeAbort: firstRecord.tasks.reduce(
        (n, task) => n + task.stages.filter((stage) => stage.status === 'completed').length,
        0,
      ),
      restartListsInterruptedRun: restart.record.priorRunIds.includes(first.runId),
    };
    measured = { runDir: restart.runDir, record: restart.record };
  }

  const score = scoreEvaluationRun(measured.runDir);
  const { deltas, recordedFailures } = compareWithBaseline(
    baseline,
    { score, record: measured.record },
    faultTarget(fault),
  );
  const fired = applied.fired();
  const counts = {
    lost: deltas.filter((d) => d.change === 'lost').length,
    collateral: deltas.filter((d) => d.collateral).length,
    unexplained: deltas.filter((d) => d.change === 'lost' && !d.explained).length,
    changed: deltas.filter((d) => d.change === 'changed').length,
    gained: deltas.filter((d) => d.change === 'gained').length,
    statusChanged: deltas.filter((d) => d.change === 'status-changed').length,
  };
  return {
    fault,
    description: describeFault(fault),
    fired,
    runId: measured.record.runId,
    runStatus: measured.record.status,
    taskStatuses: Object.fromEntries(
      measured.record.tasks.map((task) => [task.taskId, task.status]),
    ),
    recordedFailures,
    deltas,
    counts,
    verdict: verdictOf(fired, deltas),
    ...(resume ? { resume } : {}),
  };
}

/** The failure-mode table, one row per scenario. */
export function renderRecoveryTable(reports: RecoveryReport[]): string {
  const rows = reports.map((r) => {
    const c = r.counts;
    const lost = c.lost === 0 ? '0' : `${c.lost} (${c.collateral} collateral)`;
    return `| ${r.fault.kind} | ${r.description} | ${r.fired} | ${r.runStatus} | ${lost} | ${c.changed} | ${c.gained} | ${c.statusChanged} | ${r.recordedFailures.length} | ${r.verdict} |`;
  });
  return [
    '| Kind | Fault | Fired | Run status | Lost | Changed | Gained | Status changed | Failures recorded | Verdict |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...rows,
  ].join('\n');
}
