/**
 * PB-044 phase 2: inject tool, validation, specialist, extraction, and resume
 * failures into PB-043 runs of the Sanger case and measure recovery against a
 * clean baseline. Offline: dry runs on PB-047's saved-source resolvers, and a
 * scripted runtime for the specialist faults. No network, no model call.
 *
 * Assertions avoid PB-025's outcome, which depends on whether the parcels
 * layer (kept out of git) is present.
 */
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  SANGER_CASE_CONFIG,
  SANGER_CASE_ID,
  readEvaluationRunRecord,
  sangerCaseResolvers,
  type RunEvaluationCaseOptions,
} from '../../src/evaluation/run-case.js';
import {
  applyFault,
  compareWithBaseline,
  renderRecoveryTable,
  runBaseline,
  runFaultScenario,
  verdictOf,
  type Baseline,
  type FieldDelta,
} from '../../src/evaluation/failure-injection.js';
import type { SubagentRequest, SubagentResult } from '../../src/harness/types.js';
import { LandUseAssignment, isValueCandidate } from '../../src/orchestration/land-use.js';
import { tempRoots } from '../helpers/lead-fixtures.js';
import { syntheticResult } from '../helpers/land-use-fixtures.js';

const roots = tempRoots('pb044-faults-');
afterAll(roots.cleanupRoots);

const BUNDLE = resolve('examples/evaluation/sanger-run-01');
const RUN_DATE = '2026-11-13';
const fixedClock = () => new Date('2026-11-13T21:00:00.000Z');

const dryOptions = (): RunEvaluationCaseOptions => ({
  caseDir: BUNDLE,
  outputRoot: roots.newRoot(),
  mode: 'dry-run',
  resolvers: sangerCaseResolvers(),
  config: SANGER_CASE_CONFIG,
  runDate: RUN_DATE,
  clock: fixedClock,
  synthesisLimits: { maxElapsedMs: 5_000, maxOutputTokens: 2_048 },
});

/** The scripted specialist PB-043's tests use: a value candidate becomes an evidenced packet. */
function scriptedRuntime() {
  let launches = 0;
  return {
    launches: () => launches,
    async launchSubagent(request: SubagentRequest): Promise<SubagentResult> {
      launches += 1;
      const task = JSON.parse(request.task) as { assignment: unknown };
      const assignment = LandUseAssignment.parse(task.assignment);
      const candidate = assignment.evidence.find((item) => isValueCandidate(item.fact));
      const reply = candidate
        ? syntheticResult(assignment, { value: candidate.fact.value })
        : syntheticResult(assignment, {
            resolutionStatus: 'unavailable',
            inputLimitations: ['Only quoted provisions were supplied; no reading was drawn.'],
            openQuestions: [
              {
                questionId: `q-${assignment.task.catalogRowId}`,
                subjectId: assignment.task.catalogRowId!,
                question: 'Which value follows from the quoted provisions?',
                blocker: 'No value candidate',
                requestedDocuments: [],
                raisedAt: assignment.producedAt,
              },
            ],
          });
      return {
        finalText: JSON.stringify(reply),
        structured: request.outputSchema!.parse(reply),
        sessionId: `scripted-${launches}`,
        childSessionIds: [],
        usage: { toolCalls: 0, elapsedMs: 5, inputTokens: 1000, outputTokens: 200 },
      };
    },
  };
}

/**
 * Each live run gets its own output root: the runner refuses a second paid
 * run of a case under an authorization that already paid for one.
 */
const liveOptions = (outputRoot = roots.newRoot()): RunEvaluationCaseOptions => {
  const authorization = {
    caseId: SANGER_CASE_ID,
    ceilingUsd: 2,
    maxRequests: 50,
    model: 'claude-sonnet-5-5',
    authorizedBy: 'test fixture',
    date: RUN_DATE,
  };
  return {
    ...dryOptions(),
    outputRoot,
    mode: 'live',
    live: {
      runtime: scriptedRuntime(),
      authorization,
      authorizationBytes: Buffer.from(JSON.stringify(authorization)),
      provider: {
        adapter: { name: 'scripted-runtime', version: '1', profile: 'test' },
        models: ['claude-sonnet-5-5'],
      },
    },
  };
};

const lostIn = (deltas: FieldDelta[]) =>
  deltas.filter((d) => d.change === 'lost').map((d) => d.fieldId);

describe('PB-044: tool, validation, extraction, and resume faults (dry run)', () => {
  let baseline: Baseline;
  beforeAll(async () => {
    baseline = await runBaseline(dryOptions());
  }, 60_000);

  it('the baseline completes and answers the fields the faults target', () => {
    expect(baseline.record.status).toBe('completed');
    const site = baseline.score.tasks.find((task) => task.role === 'anchor')!;
    const answered = site
      .scorecard!.fields!.filter((field) => field.engine.values.length > 0)
      .map((field) => field.fieldId);
    expect(answered).toEqual(
      expect.arrayContaining([
        'physical.flood_zone',
        'land_use.base_zoning_code',
        'standards.max_density',
      ]),
    );
  });

  it('a throwing GIS resolver loses only the fields it produced, and each field says why', async () => {
    const report = await runFaultScenario(
      dryOptions(),
      { kind: 'tool', card: 'PB-026', mode: 'throw' },
      baseline,
    );
    expect(report.fired).toBeGreaterThan(0);
    expect(report.runStatus).toBe('completed');
    // The flood-zone field is lost either way. Which other fields are lost
    // depends on the checkout: the parcels layer (kept out of git) adds
    // parcel geometry fields such as gross_acres when present. Rather than
    // hardcoding that inventory, the invariant is asserted directly: every
    // lost field is one PB-026 helped produce in that task's baseline, so
    // the loss came through the targeted stage's own output.
    const lost = lostIn(report.deltas);
    expect(lost).toContain('physical.flood_zone');
    for (const delta of report.deltas.filter((d) => d.change === 'lost')) {
      const producers =
        baseline.record.tasks
          .find((task) => task.taskId === delta.taskId)
          ?.fields.find((field) => field.fieldId === delta.fieldId)?.producers ?? [];
      expect(producers).toContain('PB-026');
    }
    expect(report.deltas.every((d) => d.explained && !d.collateral)).toBe(true);
    expect(
      report.recordedFailures.some((text) => /PB-026 unavailable: injected fault/.test(text)),
    ).toBe(true);
    expect(report.verdict).toBe('contained');
  }, 30_000);

  it('a malformed zoning payload is rejected, never adopted, but one lost field does not name PB-028', async () => {
    const report = await runFaultScenario(
      dryOptions(),
      { kind: 'validation', card: 'PB-028' },
      baseline,
    );
    expect(report.recordedFailures.some((text) => /failed validation/.test(text))).toBe(true);
    expect(report.counts.changed + report.counts.gained).toBe(0);
    expect(lostIn(report.deltas).sort()).toEqual([
      'land_use.base_zoning_code',
      'land_use.base_zoning_name',
    ]);
    // Pins an engine gap: base_zoning_name's reason cites PB-029 and PB-032 only.
    // Update when that reason names the PB-028 failure.
    const name = report.deltas.find((d) => d.fieldId === 'land_use.base_zoning_name')!;
    expect(name.explained).toBe(false);
    expect(report.verdict).toBe('unattributed-loss');
  }, 30_000);

  it('a resolver that cannot be built costs only its own stage, and the run says so', async () => {
    const site = baseline.record.tasks.find((task) => task.role === 'anchor')!;
    const report = await runFaultScenario(
      dryOptions(),
      { kind: 'tool', card: 'PB-026', mode: 'unbuildable', taskId: site.taskId },
      baseline,
    );
    expect(report.fired).toBe(1);
    // The task goes on without PB-026; the run is still marked partial.
    expect(report.runStatus).toBe('failed-partial');
    for (const status of Object.values(report.taskStatuses)) expect(status).toBe('completed');
    expect(report.recordedFailures).toContain(
      'PB-026 failed: injected fault: PB-026 resolver could not be built',
    );
    // Only PB-026's own answer is lost, and its reason names the failure.
    expect(lostIn(report.deltas)).toEqual(['physical.flood_zone']);
    expect(report.deltas.every((d) => d.taskId === site.taskId)).toBe(true);
    expect(report.deltas.every((d) => d.explained && !d.collateral)).toBe(true);
    expect(report.verdict).toBe('contained');
  }, 30_000);

  it('a truncated extraction loses the zoning and standards answers, traced to PB-020', async () => {
    const report = await runFaultScenario(
      dryOptions(),
      { kind: 'extraction', mode: 'page-limit' },
      baseline,
    );
    expect(report.recordedFailures.some((text) => /PB-020 extraction/.test(text))).toBe(true);
    expect(lostIn(report.deltas)).toEqual(
      expect.arrayContaining(['land_use.base_zoning_code', 'standards.max_density']),
    );
    expect(lostIn(report.deltas)).not.toContain('physical.flood_zone');
    expect(report.deltas.every((d) => d.explained && !d.collateral)).toBe(true);
    expect(report.verdict).toBe('contained');
  }, 30_000);

  it('an aborted run leaves an interrupted record, and starting again matches the baseline', async () => {
    const report = await runFaultScenario(
      dryOptions(),
      { kind: 'resume', afterEvent: 'stage-completed', occurrence: 7 },
      baseline,
    );
    expect(report.resume).toMatchObject({
      interruptedStatus: 'interrupted',
      stagesCompletedBeforeAbort: 7,
      restartListsInterruptedRun: true,
    });
    expect(report.runStatus).toBe('completed');
    expect(report.deltas).toEqual([]);
    expect(report.verdict).toBe('no-effect');
  }, 60_000);

  it('a fault aimed at a task the case does not have never fires and measures nothing', async () => {
    const report = await runFaultScenario(
      dryOptions(),
      { kind: 'tool', card: 'PB-026', mode: 'throw', taskId: 'no-such-task' },
      baseline,
    );
    expect(report.fired).toBe(0);
    expect(report.verdict).toBe('not-exercised');
  }, 30_000);

  it('renders one table row per scenario', async () => {
    const report = await runFaultScenario(
      dryOptions(),
      { kind: 'tool', card: 'PB-026', mode: 'throw' },
      baseline,
    );
    const table = renderRecoveryTable([report]).split('\n');
    expect(table).toHaveLength(3);
    // The lost count depends on the checkout (see the GIS scenario above):
    // what must hold is 0 collateral, nothing changed or gained, and a
    // contained verdict.
    expect(table[2]).toMatch(
      /\| tool \| PB-026 resolver throws \| \d+ \| completed \| \d+ \(0 collateral\) \| 0 \| 0 \| \d+ \| \d+ \| contained \|$/,
    );
  }, 30_000);
});

describe('PB-044: specialist faults (scripted live runtime)', () => {
  let baseline: Baseline;
  beforeAll(async () => {
    baseline = await runBaseline(liveOptions());
  }, 60_000);

  const adopted = () =>
    baseline.record.tasks
      .flatMap((task) => task.synthesis)
      .flatMap((step) => step.outcomes)
      .filter((outcome) => outcome.kind === 'adopted')
      .map((outcome) => outcome.fieldId);

  it('the scripted baseline launches and adopts synthesis answers', () => {
    expect(baseline.record.status).toBe('completed');
    expect(adopted().length).toBeGreaterThan(0);
  });

  // In this case the land-use specialist adopts values the fixed rules already
  // reach from stage evidence, so a failed launch removes no answer. What must
  // hold: the failure is recorded per field, and nothing malformed is adopted.
  for (const mode of ['throw', 'malformed', 'no-structured'] as const) {
    it(`a specialist that ${mode === 'throw' ? 'throws' : `returns ${mode} output`} is recorded per field, and no answer changes`, async () => {
      const root = roots.newRoot();
      const report = await runFaultScenario(
        liveOptions(root),
        { kind: 'specialist', mode },
        baseline,
      );
      expect(report.fired).toBeGreaterThan(0);
      expect(report.counts.changed + report.counts.gained + report.counts.lost).toBe(0);
      expect(report.verdict).toBe('no-effect');
      for (const fieldId of adopted())
        expect(report.recordedFailures.some((text) => text.includes(`${fieldId} failed: `))).toBe(
          true,
        );
      const record = readEvaluationRunRecord(join(root, SANGER_CASE_ID, report.runId));
      const kinds = record.tasks.flatMap((t) => t.synthesis).flatMap((s) => s.outcomes);
      expect(kinds.some((outcome) => outcome.kind === 'adopted')).toBe(false);
    }, 60_000);
  }

  it('a specialist fault needs live mode', () => {
    expect(() => applyFault(dryOptions(), { kind: 'specialist', mode: 'throw' })).toThrow(
      /needs live mode/,
    );
  });
});

describe('PB-044: comparison rules', () => {
  const state = (values: unknown[], status = 'evidenced') => ({ status, values }) as never;
  const delta = (change: FieldDelta['change'], extra: Partial<FieldDelta> = {}): FieldDelta => ({
    taskId: 't',
    fieldId: 'f',
    change,
    baseline: state([]),
    faulted: state([]),
    collateral: false,
    explained: true,
    ...extra,
  });

  it('ranks corrupted over unattributed over collateral over contained', () => {
    expect(verdictOf(0, [delta('changed')])).toBe('not-exercised');
    expect(verdictOf(1, [])).toBe('no-effect');
    expect(verdictOf(1, [delta('status-changed')])).toBe('no-effect');
    expect(verdictOf(1, [delta('lost')])).toBe('contained');
    expect(verdictOf(1, [delta('lost'), delta('lost', { collateral: true })])).toBe(
      'contained-with-collateral',
    );
    expect(
      verdictOf(1, [delta('lost', { collateral: true }), delta('lost', { explained: false })]),
    ).toBe('unattributed-loss');
    expect(verdictOf(1, [delta('lost', { explained: false }), delta('gained')])).toBe('corrupted');
    expect(verdictOf(1, [delta('changed')])).toBe('corrupted');
  });

  it('an extraction that changed explains a loss whose reason names PB-020', async () => {
    const baseline = await runBaseline(dryOptions());
    const score = structuredClone(baseline.score);
    const record = structuredClone(baseline.record);
    const site = record.tasks.find((task) => task.role === 'anchor')!;
    site.extraction!.documents = site.extraction!.documents.map((doc) => ({
      ...doc,
      status: 'limit-exceeded',
    }));
    const field = site.fields.find((f) => f.fieldId === 'physical.flood_zone')!;
    field.reason = 'no successful PB-020 extraction was supplied';
    const scored = score.tasks.find((task) => task.taskId === site.taskId)!;
    scored.scorecard!.fields!.find((f) => f.fieldId === 'physical.flood_zone')!.engine = {
      status: 'remaining',
      values: [],
      sourceIds: [],
    };
    const { deltas, recordedFailures } = compareWithBaseline(baseline, { score, record }, null);
    expect(recordedFailures.some((text) => /^PB-020 extraction/.test(text))).toBe(true);
    expect(deltas).toEqual([
      expect.objectContaining({ fieldId: 'physical.flood_zone', change: 'lost', explained: true }),
    ]);
  }, 30_000);

  it('flags a changed value and an invented one', async () => {
    const baseline = await runBaseline(dryOptions());
    const faulted = structuredClone(baseline.score);
    const site = faulted.tasks.find((task) => task.role === 'anchor')!;
    const flood = site.scorecard!.fields!.find((f) => f.fieldId === 'physical.flood_zone')!;
    flood.engine.values = [{ kind: 'text', value: 'Zone AE' }];
    const empty = site.scorecard!.fields!.find((f) => f.requested && f.engine.values.length === 0)!;
    empty.engine.values = [{ kind: 'text', value: 'invented' }];
    const { deltas } = compareWithBaseline(
      baseline,
      { score: faulted, record: baseline.record },
      null,
    );
    expect(deltas.find((d) => d.fieldId === 'physical.flood_zone')!.change).toBe('changed');
    expect(deltas.find((d) => d.fieldId === empty.fieldId)!.change).toBe('gained');
    expect(verdictOf(1, deltas)).toBe('corrupted');
  }, 30_000);
});
