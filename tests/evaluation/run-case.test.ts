/**
 * PB-043 evaluation runner. Offline: the synthetic case runs on the fictional
 * fixture resolvers, the Sanger case on PB-047's saved-source resolvers, and
 * live mode on a scripted runtime that never reaches a network.
 */
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SYNTHESIS_LIMITS,
  EvaluationCaseError,
  EvaluationInterrupt,
  LiveModeRefused,
  SANGER_CASE_CONFIG,
  loadEvaluationCase,
  pacificDate,
  readEvaluationRunRecord,
  requireLiveAuthorization,
  runEvaluationCase,
  sangerCaseResolvers,
  type CaseResolvers,
  type RunEvaluationCaseOptions,
} from '../../src/evaluation/run-case.js';
import {
  RunBudgetRefusal,
  type SubagentRequest,
  type SubagentResult,
} from '../../src/harness/types.js';
import type { PassageSupportReview } from '../../src/evidence/verify-claims.js';
import { parseClaimVerificationRecord } from '../../src/schemas/verification.js';
import { InMemoryDiagnosticRecorder } from '../../src/orchestration/diagnostics.js';
import { LandUseAssignment, isValueCandidate } from '../../src/orchestration/land-use.js';
import {
  EvaluationRunRecord,
  Metric,
  RunEvent,
  parseEvaluationRunRecord,
} from '../../src/schemas/evaluation-run.js';
import {
  ClaudeSupportReviewer,
  supportReviewChildBridgeTransport,
} from '../../src/harness/claude-support-reviewer.js';
import { tempRoots } from '../helpers/lead-fixtures.js';
import { restoreProcessEnv, snapshotProcessEnv } from '../helpers/process-env.js';
import { withReviewLoopbackServer } from '../helpers/review-loopback.js';
import { syntheticResult } from '../helpers/land-use-fixtures.js';
// @ts-expect-error plain ESM
import { fixtureJurisdictionResolver } from '../../scripts/fixture-jurisdictions.mjs';
// @ts-expect-error plain ESM
import { fixtureAssessorResolver } from '../../scripts/fixture-assessor.mjs';
// @ts-expect-error plain ESM
import { fixtureGisResolver } from '../../scripts/fixture-gis.mjs';
// @ts-expect-error plain ESM
import { fixtureZoningResolver } from '../../scripts/fixture-zoning.mjs';
// @ts-expect-error plain ESM
import { fixtureCodeStatuteResolver } from '../../scripts/fixture-code-statute.mjs';

const roots = tempRoots('pb043-run-');
afterEach(roots.cleanupRoots);

const RUN_DATE = '2026-11-08';
const fixedClock = () => new Date('2026-11-08T21:30:00.000Z');
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

const SYNTHETIC_FIELDS = [
  'parcel.apn',
  'parcel.gross_acres',
  'land_use.base_zoning_code',
  'standards.max_height',
  'services.water_provider',
];

/** A two-request case on the fixture subject, with one saved source and one kept out of git. */
function syntheticCase(name = 'synthetic-case'): string {
  const dir = join(roots.newRoot(), name);
  mkdirSync(join(dir, 'requests'), { recursive: true });
  mkdirSync(join(dir, 'sources'));
  const note = '{"fixture":true}\n';
  writeFileSync(join(dir, 'sources/note.json'), note);
  const source = (id: string, file: string, inGit: boolean, hash: string) => ({
    id,
    file,
    title: `fixture ${id}`,
    publisher: 'test fixture',
    url: `https://example.invalid/${id}`,
    retrievedAt: '2026-11-01T00:00:00.000Z',
    sha256: hash,
    bytes: 0,
    asOf: { value: null, basis: 'none' },
    licence: 'fixture',
    inGit,
  });
  writeFileSync(
    join(dir, 'sources.manifest.json'),
    JSON.stringify({
      version: 1,
      case: name,
      sources: [
        source('note', 'sources/note.json', true, sha256(note)),
        source('absent', 'sources/absent.json', false, '0'.repeat(64)),
      ],
    }),
  );
  for (const [file, taskId] of [
    ['request-a.json', 'eval-task-a'],
    ['request-b.json', 'eval-task-b'],
  ] as const) {
    writeFileSync(
      join(dir, 'requests', file),
      JSON.stringify({
        version: 1,
        taskId,
        objective: 'Synthetic PB-043 case (fictional)',
        subject: {
          apn: '0123-456-789',
          address: '100 Main Street, Example, CA 90000',
          jurisdiction: 'City of Example',
          county: 'Example County',
          state: 'CA',
        },
        projectContext: { developmentIntent: 'Four single-family homes' },
        requestedFieldIds: SYNTHETIC_FIELDS,
        existingFindings: [],
        documents: [],
      }),
    );
  }
  return dir;
}

function fixtureResolvers(overrides: Partial<CaseResolvers> = {}): CaseResolvers {
  return {
    name: 'fixture',
    jurisdiction: () => fixtureJurisdictionResolver({ mode: 'resolved' }),
    assessor: () => fixtureAssessorResolver('found'),
    gis: () => fixtureGisResolver(),
    zoning: () => fixtureZoningResolver(),
    law: () => fixtureCodeStatuteResolver(),
    ...overrides,
  };
}

function baseOptions(caseDir: string, outputRoot: string): RunEvaluationCaseOptions {
  return {
    caseDir,
    outputRoot,
    mode: 'dry-run',
    resolvers: fixtureResolvers(),
    runDate: RUN_DATE,
    clock: fixedClock,
    gitHead: 'abcdef0123456789',
    synthesisLimits: { maxElapsedMs: 5_000, maxOutputTokens: 2_048 },
  };
}

const readEvents = (runDir: string) =>
  readFileSync(join(runDir, 'events.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => RunEvent.parse(JSON.parse(line)));

const field = (record: EvaluationRunRecord, index: number, fieldId: string) =>
  record.tasks[index]!.fields.find((entry) => entry.fieldId === fieldId)!;

/**
 * A scripted specialist: a value candidate becomes an evidenced packet, quoted
 * provisions alone an unavailable packet with an open question. Usage is
 * scripted so the record's totals can be checked.
 */
function scriptedRuntime(
  usage = { inputTokens: 1000, outputTokens: 200, estimatedCostUsd: 0.004 },
) {
  const launches: SubagentRequest[] = [];
  return {
    launches,
    async launchSubagent(request: SubagentRequest): Promise<SubagentResult> {
      launches.push(request);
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
        sessionId: `scripted-${launches.length}`,
        childSessionIds: [],
        usage: { toolCalls: 0, elapsedMs: 5, ...usage },
      };
    },
  };
}

describe('PB-043 run record schema', { timeout: 120_000 }, () => {
  it('labels every unknown metric unavailable with a reason, never 0', () => {
    expect(Metric.safeParse({ value: 'unavailable', reason: 'not measured' }).success).toBe(true);
    expect(Metric.safeParse({ value: 'unavailable' }).success).toBe(false);
    expect(Metric.safeParse({ value: 0 }).success).toBe(true);
    expect(Metric.safeParse({ value: -1 }).success).toBe(false);
    expect(Metric.safeParse({ value: 12, floor: true, note: 'a floor' }).success).toBe(true);
  });

  it('refuses a completed run with a failed task and a dry run with an authorization', async () => {
    const out = roots.newRoot();
    const { record } = await runEvaluationCase(baseOptions(syntheticCase(), out));
    expect(parseEvaluationRunRecord(record)).toEqual(record);
    const tasks = record.tasks.map((task, index) =>
      index === 0 ? { ...task, status: 'failed' as const } : task,
    );
    expect(EvaluationRunRecord.safeParse({ ...record, tasks }).success).toBe(false);
    expect(
      EvaluationRunRecord.safeParse({
        ...record,
        configuration: { ...record.configuration, authorizationSha256: 'a'.repeat(64) },
      }).success,
    ).toBe(false);
  });
});

describe('PB-043 case loading', () => {
  it('reads requests unchanged, verifies present files, and records absent not-in-git files', () => {
    const dir = syntheticCase();
    const loaded = loadEvaluationCase(dir);
    expect(loaded.caseId).toBe('synthetic-case');
    expect(loaded.requests.map((entry) => [entry.file, entry.role])).toEqual([
      ['request-a.json', 'anchor'],
      ['request-b.json', 'identity'],
    ]);
    expect(loaded.anchorRule).toMatch(/first request file/);
    expect(loaded.requests[0]!.request.requestedFieldIds).toEqual(SYNTHETIC_FIELDS);
    expect(loaded.sources.map((source) => [source.id, source.status])).toEqual([
      ['note', 'verified'],
      ['absent', 'absent'],
    ]);
  });

  it('refuses a missing manifest, a changed committed file, and a missing committed file', () => {
    const dir = syntheticCase();
    writeFileSync(join(dir, 'sources/note.json'), '{"fixture":"changed"}\n');
    expect(() => loadEvaluationCase(dir)).toThrow(EvaluationCaseError);
    expect(() => loadEvaluationCase(dir)).toThrow(/SHA-256/);

    const missing = syntheticCase('missing-file');
    writeFileSync(
      join(missing, 'sources.manifest.json'),
      JSON.stringify({
        version: 1,
        sources: [{ id: 'gone', file: 'sources/gone.json', sha256: '0'.repeat(64), inGit: true }],
      }),
    );
    expect(() => loadEvaluationCase(missing)).toThrow(/missing from this checkout/);

    const bare = join(roots.newRoot(), 'bare-case');
    mkdirSync(join(bare, 'requests'), { recursive: true });
    expect(() => loadEvaluationCase(bare)).toThrow(/no sources.manifest.json/);
  });
});

describe('PB-043 dry run on the synthetic case', { timeout: 120_000 }, () => {
  it('writes a complete record, result snapshots, verification records, and events', async () => {
    const out = roots.newRoot();
    const caseDir = syntheticCase();
    const { record, runDir, recordPath } = await runEvaluationCase(baseOptions(caseDir, out));

    expect(record.runId).toMatch(/^20261108T213000Z-[a-f0-9]{8}$/);
    expect(runDir).toBe(join(out, 'synthetic-case', record.runId));
    expect(readEvaluationRunRecord(runDir)).toEqual(record);
    expect(existsSync(recordPath)).toBe(true);
    expect(record.status).toBe('completed');
    expect(record.mode).toBe('dry-run');
    expect(record.priorRunIds).toEqual([]);
    expect(record.engine).toMatchObject({ packageName: 'prebreak', gitHead: 'abcdef0123456789' });
    expect(record.harness).toEqual({
      packageName: '@deepseek-ai/dsh',
      packageVersion: '0.1.5-rc.2',
    });
    expect(record.provider.adapter).toBeNull();
    expect(record.tools.stagesRun).toEqual([
      'PB-020',
      'PB-024',
      'PB-025',
      'PB-026',
      'PB-028',
      'PB-029',
    ]);
    expect(record.tools.resolvers.map((resolver) => resolver.stage)).toEqual([
      'PB-024',
      'PB-025',
      'PB-026',
      'PB-028',
      'PB-029',
    ]);
    expect(record.tools.synthesisStepsRun).toEqual([
      'PB-032 runLandUseSynthesis',
      'PB-033 runStandardsSynthesis',
    ]);
    expect(record.configuration.authorizationSha256).toBeNull();
    expect(record.configuration.budget).toBeNull();
    expect(record.comparison).toMatchObject({ status: 'not-executed', reference: 'not supplied' });

    expect(record.tasks).toHaveLength(2);
    for (const task of record.tasks) {
      expect(task.status).toBe('completed');
      const ws = join(runDir, task.workspacePath!);
      expect(task.resultPath).toMatch(/^output\/research-result-[a-f0-9]{64}\.json$/);
      expect(task.verificationPath).toMatch(/^verification\/claim-[a-f0-9]{64}\.json$/);
      expect(existsSync(join(ws, task.resultPath!))).toBe(true);
      expect(existsSync(join(ws, task.verificationPath!))).toBe(true);
      // PB-073: the evaluation run's verification record still parses.
      expect(() =>
        parseClaimVerificationRecord(
          JSON.parse(readFileSync(join(ws, task.verificationPath!), 'utf8')) as unknown,
        ),
      ).not.toThrow();
      expect(existsSync(join(ws, task.extraction!.relativePath))).toBe(true);
      expect(task.verification).toMatchObject({ reviewer: null, counts: { verified: 0 } });
      expect(task.stages.map((stage) => [stage.card, stage.status])).toEqual([
        ['PB-024', 'completed'],
        ['PB-025', 'completed'],
        ['PB-026', 'completed'],
        ['PB-028', 'completed'],
        ['PB-029', 'completed'],
      ]);
      expect(task.synthesis.map((step) => [step.step, step.status, step.dryRun])).toEqual([
        ['PB-032 runLandUseSynthesis', 'completed', true],
        ['PB-033 runStandardsSynthesis', 'completed', true],
      ]);
      expect(task.attemptedFieldIds.length + task.remainingFieldIds.length).toBe(
        SYNTHETIC_FIELDS.length,
      );
    }
    // Two fixtures disagree about acreage: 0.25 (assessor) vs 0.52 (GIS).
    expect(field(record, 0, 'parcel.gross_acres')).toMatchObject({
      outcome: 'conflicting',
      producers: ['PB-025', 'PB-026'],
    });
    expect(field(record, 0, 'land_use.base_zoning_code')).toMatchObject({
      outcome: 'evidenced',
      synthesis: 'PB-032 planned',
    });
    expect(field(record, 0, 'standards.max_height')).toMatchObject({
      outcome: 'remaining',
      synthesis: 'PB-033 planned',
    });
    expect(field(record, 0, 'standards.max_height').reason).toMatch(/only PB-029 quotations/);
    const services = field(record, 0, 'services.water_provider');
    expect(services.outcome).toBe('remaining');
    expect(services.reason).toMatch(
      /no producing stage or resolver: .*no PB-027 services resolver/,
    );
    expect(record.tasks[0]!.remainingFieldIds).toContain('services.water_provider');

    // Unavailable metrics are labelled, never zero.
    expect(record.metrics.modelRequests).toMatchObject({ value: 0 });
    for (const name of ['inputTokens', 'outputTokens', 'estimatedCostUsd'] as const) {
      expect(record.metrics[name]).toMatchObject({
        value: 'unavailable',
        reason: expect.stringMatching(/dry run/) as string,
      });
    }
    expect(record.metrics.budgetRecordedCostUsd).toMatchObject({ value: 'unavailable' });
    expect(record.metrics.retries).toMatchObject({ value: 0 });
    expect(record.metrics.failures).toMatchObject({ value: 0 });
    expect(record.metrics.wallTimeMs).toMatchObject({ value: 0 });

    const events = readEvents(runDir);
    expect(events[0]!.event).toBe('run-started');
    expect(events.at(-1)!.event).toBe('run-completed');
    expect(events.filter((event) => event.event === 'stage-completed')).toHaveLength(10);
    expect(events.every((event) => event.runId === record.runId)).toBe(true);

    const assemblage = JSON.parse(readFileSync(join(runDir, 'assemblage.json'), 'utf8')) as {
      tasks: { taskId: string; role: string; workspacePath: string }[];
    };
    expect(assemblage.tasks.map((task) => [task.taskId, task.role])).toEqual([
      ['eval-task-a', 'anchor'],
      ['eval-task-b', 'identity'],
    ]);
    expect(assemblage.tasks[0]!.workspacePath).toBe(record.tasks[0]!.workspacePath);
  });

  it('never reuses a run directory, and lists the prior runs of the case', async () => {
    const out = roots.newRoot();
    const caseDir = syntheticCase();
    const first = await runEvaluationCase(baseOptions(caseDir, out));
    const second = await runEvaluationCase(baseOptions(caseDir, out));
    expect(second.runId).not.toBe(first.runId);
    expect(second.record.priorRunIds).toEqual([first.runId]);
    expect(readdirSync(join(out, 'synthetic-case')).sort()).toEqual(
      [first.runId, second.runId].sort(),
    );
    // The first run's record is untouched by the second.
    expect(readEvaluationRunRecord(first.runDir)).toEqual(first.record);
  });

  it('records a stage that throws, finishes the task without it, and ends failed-partial', async () => {
    const out = roots.newRoot();
    const caseDir = syntheticCase();
    const { record } = await runEvaluationCase({
      ...baseOptions(caseDir, out),
      resolvers: fixtureResolvers({
        gis: ({ request }) => {
          if (request.taskId === 'eval-task-a') throw new Error('GIS stub exploded');
          return fixtureGisResolver();
        },
      }),
    });
    expect(record.status).toBe('failed-partial');
    const [a, b] = record.tasks;
    // The failed stage is recorded; the later stages still run.
    expect(a!.status).toBe('completed');
    expect(a!.error).toBeNull();
    const gis = a!.stages.find((stage) => stage.card === 'PB-026')!;
    expect(gis).toMatchObject({ status: 'failed', error: 'GIS stub exploded' });
    expect(a!.stages.map((stage) => stage.card)).toEqual(
      expect.arrayContaining(['PB-024', 'PB-025', 'PB-026', 'PB-028']),
    );
    expect(a!.resultPath).not.toBeNull();
    // The stages after PB-026 still answered; acreage rests on PB-025 alone
    // (task b, with GIS working, has both sources and they disagree).
    const outcomeOf = (fieldId: string) => a!.fields.find((f) => f.fieldId === fieldId)!;
    expect(outcomeOf('land_use.base_zoning_code')).toMatchObject({ outcome: 'evidenced' });
    expect(outcomeOf('parcel.gross_acres')).toMatchObject({
      outcome: 'evidenced',
      producers: ['PB-025'],
    });
    expect(b!.status).toBe('completed');
    expect(record.metrics.failures).toMatchObject({ value: 1 });
  });

  it('still fails the task when PB-024 throws, since every later stage needs its location', async () => {
    const out = roots.newRoot();
    const { record } = await runEvaluationCase({
      ...baseOptions(syntheticCase(), out),
      resolvers: fixtureResolvers({
        jurisdiction: ({ request }) => {
          if (request.taskId === 'eval-task-a') throw new Error('location stub exploded');
          return fixtureJurisdictionResolver({ mode: 'resolved' });
        },
      }),
    });
    expect(record.status).toBe('failed-partial');
    const [a, b] = record.tasks;
    expect(a!.status).toBe('failed');
    expect(a!.error).toMatch(/PB-024 subject location failed: location stub exploded/);
    expect(a!.stages.map((stage) => [stage.card, stage.status])).toEqual([['PB-024', 'failed']]);
    expect(a!.resultPath).toBeNull();
    expect(b!.status).toBe('completed');
  });

  it('leaves an interrupted record and its events when the sequence is killed after stage two', async () => {
    const out = roots.newRoot();
    const caseDir = syntheticCase();
    const options = {
      ...baseOptions(caseDir, out),
      resolvers: fixtureResolvers({
        gis: () => {
          throw new EvaluationInterrupt('simulated kill after stage two');
        },
      }),
    };
    await expect(runEvaluationCase(options)).rejects.toThrow(EvaluationInterrupt);
    const [runId] = readdirSync(join(out, 'synthetic-case'));
    const runDir = join(out, 'synthetic-case', runId!);
    const record = readEvaluationRunRecord(runDir);
    expect(record.status).toBe('interrupted');
    expect(record.finishedAt).not.toBeNull();
    expect(record.error).toBe('simulated kill after stage two');
    expect(record.mode).toBe('dry-run');
    expect(record.configuration.runDate).toBe(RUN_DATE);
    expect(record.tasks[0]!.status).toBe('interrupted');
    expect(record.tasks[0]!.stages.map((stage) => stage.card)).toEqual(['PB-024', 'PB-025']);
    expect(record.tasks[1]!.status).toBe('pending');
    const events = readEvents(runDir);
    expect(events.filter((event) => event.event === 'stage-completed')).toHaveLength(2);
    expect(events.at(-1)).toMatchObject({
      event: 'run-interrupted',
      detail: { error: 'simulated kill after stage two' },
    });
  });

  it('stops at an aborted signal between stages', async () => {
    const out = roots.newRoot();
    const controller = new AbortController();
    const options: RunEvaluationCaseOptions = {
      ...baseOptions(syntheticCase(), out),
      signal: controller.signal,
      onEvent: (event) => {
        if (event.event === 'stage-completed' && event.detail['card'] === 'PB-028') {
          controller.abort();
        }
      },
    };
    await expect(runEvaluationCase(options)).rejects.toThrow(EvaluationInterrupt);
    const [runId] = readdirSync(join(out, 'synthetic-case'));
    const record = readEvaluationRunRecord(join(out, 'synthetic-case', runId!));
    expect(record.status).toBe('interrupted');
    expect(record.tasks[0]!.stages.map((stage) => stage.card)).toEqual([
      'PB-024',
      'PB-025',
      'PB-026',
      'PB-028',
    ]);
  });
});

describe('PB-043 live mode', { timeout: 120_000 }, () => {
  const authorization = (caseId: string) => ({
    caseId,
    ceilingUsd: 2,
    maxRequests: 10,
    model: 'claude-sonnet-5-5',
    authorizedBy: 'test fixture',
    date: RUN_DATE,
  });

  it('refuses live mode without an authorization, or with one for another case, before writing', async () => {
    const out = roots.newRoot();
    const caseDir = syntheticCase();
    await expect(runEvaluationCase({ ...baseOptions(caseDir, out), mode: 'live' })).rejects.toThrow(
      LiveModeRefused,
    );
    const runtime = scriptedRuntime();
    await expect(
      runEvaluationCase({
        ...baseOptions(caseDir, out),
        mode: 'live',
        live: {
          runtime,
          authorization: authorization('another-case'),
          provider: { adapter: { name: 'scripted', version: '1', profile: 'test' }, models: [] },
        },
      }),
    ).rejects.toThrow(/for case another-case, not synthetic-case/);
    await expect(
      runEvaluationCase({
        ...baseOptions(caseDir, out),
        mode: 'live',
        live: {
          runtime,
          authorization: { caseId: 'synthetic-case' },
          provider: { adapter: { name: 'scripted', version: '1', profile: 'test' }, models: [] },
        },
      }),
    ).rejects.toThrow(/does not parse/);
    expect(existsSync(join(out, 'synthetic-case'))).toBe(false);
    expect(runtime.launches).toHaveLength(0);
    expect(() => requireLiveAuthorization('synthetic-case', authorization('x'))).toThrow(
      LiveModeRefused,
    );
    expect(requireLiveAuthorization('synthetic-case', authorization('synthetic-case'))).toEqual(
      authorization('synthetic-case'),
    );
  });

  it('refuses a second paid run on the same authorization, and allows a new one', async () => {
    const out = roots.newRoot();
    const caseDir = syntheticCase();
    const live = (bytes: Buffer, runtime: ReturnType<typeof scriptedRuntime>) => ({
      ...baseOptions(caseDir, out),
      mode: 'live' as const,
      allowRerun: true,
      live: {
        runtime,
        authorization: JSON.parse(String(bytes)) as unknown,
        authorizationBytes: bytes,
        provider: {
          adapter: { name: 'scripted-runtime', version: '1', profile: 'test' },
          models: ['claude-sonnet-5-5'],
        },
      },
    });
    const first = Buffer.from(JSON.stringify(authorization('synthetic-case')));
    const firstRuntime = scriptedRuntime();
    const { runDir } = await runEvaluationCase(live(first, firstRuntime));
    expect(firstRuntime.launches.length).toBeGreaterThan(0);
    expect(existsSync(join(runDir, 'live-attempt.json'))).toBe(true);

    // The same command again, even with the override: refused before any
    // directory or request.
    const again = scriptedRuntime();
    const before = readdirSync(join(out, 'synthetic-case')).length;
    await expect(runEvaluationCase(live(first, again))).rejects.toThrow(
      /already paid for live run .*a further paid run needs a new authorization/,
    );
    expect(again.launches).toHaveLength(0);
    expect(readdirSync(join(out, 'synthetic-case'))).toHaveLength(before);

    // A dry run is never affected, and a new authorization runs.
    await expect(runEvaluationCase(baseOptions(caseDir, out))).resolves.toMatchObject({
      record: { mode: 'dry-run' },
    });
    const second = Buffer.from(
      JSON.stringify({ ...authorization('synthetic-case'), authorizedBy: 'second approval' }),
    );
    const secondRuntime = scriptedRuntime();
    await expect(runEvaluationCase(live(second, secondRuntime))).resolves.toMatchObject({
      record: { mode: 'live' },
    });
    expect(secondRuntime.launches.length).toBeGreaterThan(0);

    // A damaged attempt file blocks a paid run (it cannot be shown unused),
    // but never a dry run.
    writeFileSync(join(runDir, 'live-attempt.json'), '{not json');
    const third = Buffer.from(
      JSON.stringify({ ...authorization('synthetic-case'), authorizedBy: 'third approval' }),
    );
    await expect(runEvaluationCase(live(third, scriptedRuntime()))).rejects.toThrow(
      /unreadable live-attempt\.json/,
    );
    await expect(runEvaluationCase(baseOptions(caseDir, out))).resolves.toMatchObject({
      record: { mode: 'dry-run' },
    });
  });

  it('PB-053: stops a second live run of the case unless --allow-rerun is passed', async () => {
    const out = roots.newRoot();
    const caseDir = syntheticCase();
    const live = (
      bytes: Buffer,
      runtime: ReturnType<typeof scriptedRuntime>,
      allowRerun?: boolean,
    ): RunEvaluationCaseOptions => ({
      ...baseOptions(caseDir, out),
      mode: 'live',
      ...(allowRerun !== undefined ? { allowRerun } : {}),
      live: {
        runtime,
        authorization: JSON.parse(String(bytes)) as unknown,
        authorizationBytes: bytes,
        provider: {
          adapter: { name: 'scripted-runtime', version: '1', profile: 'test' },
          models: ['claude-sonnet-5-5'],
        },
      },
    });
    const first = scriptedRuntime();
    const { runId: firstRun } = await runEvaluationCase(
      live(Buffer.from(JSON.stringify(authorization('synthetic-case'))), first),
    );
    expect(first.launches.length).toBeGreaterThan(0);

    // A fresh authorization without the override: nothing created, nothing sent.
    const fresh = Buffer.from(
      JSON.stringify({ ...authorization('synthetic-case'), authorizedBy: 'second approval' }),
    );
    const blocked = scriptedRuntime();
    const before = readdirSync(join(out, 'synthetic-case')).length;
    for (const allowRerun of [undefined, false]) {
      await expect(runEvaluationCase(live(fresh, blocked, allowRerun))).rejects.toThrow(
        new RegExp(`already has a live run that sent requests \\(${firstRun}\\).*--allow-rerun`),
      );
    }
    expect(blocked.launches).toHaveLength(0);
    expect(readdirSync(join(out, 'synthetic-case'))).toHaveLength(before);

    // The explicit override lets the fresh authorization run.
    const allowed = scriptedRuntime();
    await expect(runEvaluationCase(live(fresh, allowed, true))).resolves.toMatchObject({
      record: { mode: 'live', priorRunIds: [firstRun] },
    });
    expect(allowed.launches.length).toBeGreaterThan(0);
  });

  it('PB-053: refuses an authorization dated for another day before writing', async () => {
    const out = roots.newRoot();
    const caseDir = syntheticCase();
    const runtime = scriptedRuntime();
    const stale = { ...authorization('synthetic-case'), date: '2026-11-07' };
    await expect(
      runEvaluationCase({
        ...baseOptions(caseDir, out),
        mode: 'live',
        live: {
          runtime,
          authorization: stale,
          provider: { adapter: { name: 'scripted', version: '1', profile: 'test' }, models: [] },
        },
      }),
    ).rejects.toThrow(/dated 2026-11-07, but today \(Pacific\) is 2026-11-08/);
    expect(existsSync(join(out, 'synthetic-case'))).toBe(false);
    expect(runtime.launches).toHaveLength(0);
    expect(() => requireLiveAuthorization('synthetic-case', stale, RUN_DATE)).toThrow(
      LiveModeRefused,
    );
    expect(requireLiveAuthorization('synthetic-case', stale)).toEqual(stale);
  });

  describe('review fixes: one authorization pays for one run', () => {
    const liveRun = (
      caseDir: string,
      out: string,
      bytes: Buffer,
      runtime: ReturnType<typeof scriptedRuntime>,
      extra: { allowRerun?: boolean; ledgerDir?: string; runDate?: string } = {},
    ): RunEvaluationCaseOptions => ({
      ...baseOptions(caseDir, out),
      mode: 'live',
      ...(extra.runDate !== undefined ? { runDate: extra.runDate } : {}),
      ...(extra.allowRerun !== undefined ? { allowRerun: extra.allowRerun } : {}),
      live: {
        runtime,
        authorization: JSON.parse(String(bytes)) as unknown,
        authorizationBytes: bytes,
        ...(extra.ledgerDir !== undefined ? { ledgerDir: extra.ledgerDir } : {}),
        provider: {
          adapter: { name: 'scripted-runtime', version: '1', profile: 'test' },
          models: ['claude-sonnet-5-5'],
        },
      },
    });
    const bytesOf = (value: unknown) => Buffer.from(JSON.stringify(value));

    it('checks the date against the clock, so --run-date cannot replay an old authorization', async () => {
      const out = roots.newRoot();
      const old = { ...authorization('synthetic-case'), date: '2026-10-01' };
      const runtime = scriptedRuntime();
      await expect(
        runEvaluationCase(
          liveRun(syntheticCase(), out, bytesOf(old), runtime, { runDate: '2026-10-01' }),
        ),
      ).rejects.toThrow(/dated 2026-10-01, but today \(Pacific\) is 2026-11-08/);
      expect(runtime.launches).toHaveLength(0);
      expect(existsSync(join(out, 'synthetic-case'))).toBe(false);
    });

    it('records a spent authorization in a ledger that a different --out cannot escape', async () => {
      const caseDir = syntheticCase();
      const ledgerDir = join(roots.newRoot(), 'ledger');
      const bytes = bytesOf(authorization('synthetic-case'));
      const first = scriptedRuntime();
      const { runId } = await runEvaluationCase(
        liveRun(caseDir, roots.newRoot(), bytes, first, { ledgerDir }),
      );
      expect(first.launches.length).toBeGreaterThan(0);
      expect(readdirSync(ledgerDir)).toHaveLength(1);

      // The same authorization into a new output root: refused, nothing sent.
      const again = scriptedRuntime();
      const otherOut = roots.newRoot();
      await expect(
        runEvaluationCase(
          liveRun(caseDir, otherOut, bytes, again, { ledgerDir, allowRerun: true }),
        ),
      ).rejects.toThrow(new RegExp(`already paid for live run ${runId} under .*recorded in`));
      expect(again.launches).toHaveLength(0);
      expect(readdirSync(join(otherOut, 'synthetic-case'))).toEqual([]);

      // A new authorization in a new output root still needs --allow-rerun.
      const fresh = bytesOf({
        ...authorization('synthetic-case'),
        authorizedBy: 'second approval',
      });
      await expect(
        runEvaluationCase(
          liveRun(caseDir, roots.newRoot(), fresh, scriptedRuntime(), { ledgerDir }),
        ),
      ).rejects.toThrow(new RegExp(`already has a live run that sent requests \\(${runId}\\)`));
      const allowed = scriptedRuntime();
      await expect(
        runEvaluationCase(
          liveRun(caseDir, roots.newRoot(), fresh, allowed, { ledgerDir, allowRerun: true }),
        ),
      ).resolves.toMatchObject({ record: { mode: 'live' } });
      expect(readdirSync(ledgerDir)).toHaveLength(2);

      // A ledger entry that does not read blocks a paid run.
      writeFileSync(join(ledgerDir, 'damaged.json'), '{not json');
      const third = bytesOf({ ...authorization('synthetic-case'), authorizedBy: 'third approval' });
      await expect(
        runEvaluationCase(
          liveRun(caseDir, roots.newRoot(), third, scriptedRuntime(), {
            ledgerDir,
            allowRerun: true,
          }),
        ),
      ).rejects.toThrow(/ledger entry .*damaged\.json does not read/);
    });

    it('a reformatted authorization file is the same authorization', async () => {
      const caseDir = syntheticCase();
      const out = roots.newRoot();
      const value = authorization('synthetic-case');
      await runEvaluationCase(liveRun(caseDir, out, bytesOf(value), scriptedRuntime()));
      // Same contents, different bytes: indented, keys reordered.
      const reordered = Object.fromEntries(Object.entries(value).reverse());
      const reformatted = Buffer.from(JSON.stringify(reordered, null, 2));
      const again = scriptedRuntime();
      await expect(
        runEvaluationCase(liveRun(caseDir, out, reformatted, again, { allowRerun: true })),
      ).rejects.toThrow(/already paid for live run/);
      expect(again.launches).toHaveLength(0);
    });

    it('gives the claim back when the run sends nothing', async () => {
      const ledgerDir = join(roots.newRoot(), 'ledger');
      const controller = new AbortController();
      controller.abort();
      const runtime = scriptedRuntime();
      await expect(
        runEvaluationCase({
          ...liveRun(
            syntheticCase(),
            roots.newRoot(),
            bytesOf(authorization('synthetic-case')),
            runtime,
            { ledgerDir },
          ),
          signal: controller.signal,
        }),
      ).rejects.toThrow();
      expect(runtime.launches).toHaveLength(0);
      expect(readdirSync(ledgerDir)).toEqual([]);
    });
  });

  it('PB-053: an interrupted live run ends interrupted and writes a receipt for what was sent', async () => {
    const out = roots.newRoot();
    const caseDir = syntheticCase();
    const controller = new AbortController();
    const inner = scriptedRuntime();
    // Ctrl+C arrives while the first request is in flight: it finishes (and is
    // billed), and nothing further is sent.
    const runtime = {
      ...inner,
      async launchSubagent(request: SubagentRequest): Promise<SubagentResult> {
        controller.abort();
        return inner.launchSubagent(request);
      },
    };
    await expect(
      runEvaluationCase({
        ...baseOptions(caseDir, out),
        mode: 'live',
        signal: controller.signal,
        live: {
          runtime,
          authorization: authorization('synthetic-case'),
          provider: {
            adapter: { name: 'scripted-runtime', version: '1', profile: 'test' },
            models: ['claude-sonnet-5-5'],
          },
        },
      }),
    ).rejects.toThrow(EvaluationInterrupt);
    expect(inner.launches).toHaveLength(1);
    const [runId] = readdirSync(join(out, 'synthetic-case'));
    const runDir = join(out, 'synthetic-case', runId!);
    const record = readEvaluationRunRecord(runDir);
    expect(record.status).toBe('interrupted');
    expect(record.artifacts).toMatchObject({
      liveAttempt: 'live-attempt.json',
      liveReceipt: 'live-receipt.json',
    });
    const receipt = JSON.parse(readFileSync(join(runDir, 'live-receipt.json'), 'utf8')) as {
      status: string;
      requests: number;
    };
    expect(receipt).toMatchObject({ status: 'interrupted', requests: 1 });
  });

  it('review fix: Ctrl+C during a synthesis step counts only what was sent and leaves the step interrupted', async () => {
    const out = roots.newRoot();
    const caseDir = syntheticCase();
    // Two land-use fields, so the step has a second launch to refuse.
    for (const file of readdirSync(join(caseDir, 'requests'))) {
      const path = join(caseDir, 'requests', file);
      const request = JSON.parse(readFileSync(path, 'utf8')) as { requestedFieldIds: string[] };
      request.requestedFieldIds = ['land_use.base_zoning_code', 'land_use.base_zoning_name'];
      writeFileSync(path, JSON.stringify(request));
    }
    const controller = new AbortController();
    const inner = scriptedRuntime();
    // Ctrl+C arrives while the first launch is in flight: it finishes, and
    // the second is refused before anything is sent.
    const runtime = {
      ...inner,
      async launchSubagent(request: SubagentRequest): Promise<SubagentResult> {
        controller.abort();
        return inner.launchSubagent(request);
      },
    };
    await expect(
      runEvaluationCase({
        ...baseOptions(caseDir, out),
        mode: 'live',
        signal: controller.signal,
        live: {
          runtime,
          authorization: authorization('synthetic-case'),
          provider: {
            adapter: { name: 'scripted-runtime', version: '1', profile: 'test' },
            models: ['claude-sonnet-5-5'],
          },
        },
      }),
    ).rejects.toThrow(EvaluationInterrupt);
    expect(inner.launches).toHaveLength(1);
    const [runId] = readdirSync(join(out, 'synthetic-case'));
    const runDir = join(out, 'synthetic-case', runId!);
    const record = readEvaluationRunRecord(runDir);
    const step = record.tasks[0]!.synthesis.find((entry) => entry.step.startsWith('PB-032'))!;
    expect(step).toMatchObject({ status: 'interrupted', requests: 1 });
    expect(step.usage).toMatchObject({ inputTokens: 1000, incomplete: false });
    expect(step.outcomes.map((outcome) => outcome.fieldId)).toEqual(['land_use.base_zoning_code']);
    expect(record.metrics.failedFieldIds).toEqual([]);
    expect(record.metrics.modelRequests).toMatchObject({ value: 1 });
    const receipt = JSON.parse(readFileSync(join(runDir, 'live-receipt.json'), 'utf8')) as {
      requests: number;
      usage: { floor: boolean };
    };
    expect(receipt).toMatchObject({ requests: 1, usage: { floor: false } });
  });

  it('review fix: a standards launch the run budget refused before sending is not a request', async () => {
    const out = roots.newRoot();
    const caseDir = syntheticCase();
    for (const file of readdirSync(join(caseDir, 'requests'))) {
      const path = join(caseDir, 'requests', file);
      const request = JSON.parse(readFileSync(path, 'utf8')) as { requestedFieldIds: string[] };
      request.requestedFieldIds = ['standards.max_height'];
      writeFileSync(path, JSON.stringify(request));
    }
    let refused = 0;
    const runtime = {
      ...scriptedRuntime(),
      async launchSubagent(): Promise<SubagentResult> {
        refused += 1;
        throw new RunBudgetRefusal('Claude request exceeds the remaining run budget (PB-014)');
      },
    };
    const { runDir, record } = await runEvaluationCase({
      ...baseOptions(caseDir, out),
      mode: 'live',
      live: {
        runtime,
        authorization: authorization('synthetic-case'),
        provider: {
          adapter: { name: 'scripted-runtime', version: '1', profile: 'test' },
          models: ['claude-sonnet-5-5'],
        },
      },
    });
    expect(refused).toBeGreaterThan(0);
    const step = record.tasks[0]!.synthesis.find((entry) => entry.step.startsWith('PB-033'))!;
    expect(step).toMatchObject({ requests: 0, usage: { incomplete: false } });
    expect(record.metrics.modelRequests).toMatchObject({ value: 0 });
    const receipt = JSON.parse(readFileSync(join(runDir, 'live-receipt.json'), 'utf8')) as {
      requests: number;
    };
    expect(receipt.requests).toBe(0);
  });

  it('PB-053: an interrupted live run that sent nothing still writes a zero receipt', async () => {
    const out = roots.newRoot();
    const controller = new AbortController();
    controller.abort();
    const runtime = scriptedRuntime();
    await expect(
      runEvaluationCase({
        ...baseOptions(syntheticCase(), out),
        mode: 'live',
        signal: controller.signal,
        live: {
          runtime,
          authorization: authorization('synthetic-case'),
          provider: { adapter: { name: 'scripted', version: '1', profile: 'test' }, models: [] },
        },
      }),
    ).rejects.toThrow(EvaluationInterrupt);
    expect(runtime.launches).toHaveLength(0);
    const [runId] = readdirSync(join(out, 'synthetic-case'));
    const runDir = join(out, 'synthetic-case', runId!);
    expect(readEvaluationRunRecord(runDir).status).toBe('interrupted');
    expect(existsSync(join(runDir, 'live-attempt.json'))).toBe(false);
    expect(JSON.parse(readFileSync(join(runDir, 'live-receipt.json'), 'utf8'))).toMatchObject({
      status: 'interrupted',
      requests: 0,
    });
  });

  it('PB-053: defaults the run date to the Pacific date of the clock', async () => {
    const out = roots.newRoot();
    const { runDate: _given, ...options } = baseOptions(syntheticCase(), out);
    const { record } = await runEvaluationCase({
      ...options,
      // 21:30 Pacific on Nov 15, already Nov 16 in UTC.
      clock: () => new Date('2026-11-16T05:30:00.000Z'),
    });
    expect(record.configuration.runDate).toBe('2026-11-15');
    expect(record.runId.startsWith('20261116T053000Z-')).toBe(true);
  });

  it('PB-053: stamps the run date in Pacific time, not UTC', () => {
    // 21:30 Pacific on Nov 15 is already Nov 16 in UTC.
    expect(pacificDate(new Date('2026-11-16T05:30:00.000Z'))).toBe('2026-11-15');
    expect(pacificDate(new Date('2026-11-16T08:30:00.000Z'))).toBe('2026-11-16');
    // Daylight saving (UTC-7) as well as standard time (UTC-8).
    expect(pacificDate(new Date('2026-07-01T06:59:00.000Z'))).toBe('2026-06-30');
    expect(pacificDate(new Date('2026-07-01T07:00:00.000Z'))).toBe('2026-07-01');
  });

  it('does not count a prior live run that never sent a request', async () => {
    const out = roots.newRoot();
    const caseDir = syntheticCase();
    const bytes = Buffer.from(JSON.stringify(authorization('synthetic-case')));
    const options = (runtime: ReturnType<typeof scriptedRuntime>) => ({
      ...baseOptions(caseDir, out),
      mode: 'live' as const,
      live: {
        runtime,
        authorization: JSON.parse(String(bytes)) as unknown,
        authorizationBytes: bytes,
        provider: {
          adapter: { name: 'scripted-runtime', version: '1', profile: 'test' },
          models: ['claude-sonnet-5-5'],
        },
      },
    });
    // A run whose first stage fails for every task launches nothing.
    await runEvaluationCase({
      ...options(scriptedRuntime()),
      resolvers: fixtureResolvers({
        jurisdiction: () => {
          throw new Error('no location');
        },
      }),
    });
    const [onlyRun] = readdirSync(join(out, 'synthetic-case'));
    expect(existsSync(join(out, 'synthetic-case', onlyRun!, 'live-attempt.json'))).toBe(false);
    const runtime = scriptedRuntime();
    await runEvaluationCase(options(runtime));
    expect(runtime.launches.length).toBeGreaterThan(0);
  });

  it('runs the synthesis steps on a scripted runtime, adopts, and records usage and the guard files', async () => {
    const out = roots.newRoot();
    const caseDir = syntheticCase();
    const runtime = scriptedRuntime();
    const authorizationBytes = Buffer.from(JSON.stringify(authorization('synthetic-case')));
    const referencePath = join(roots.newRoot(), 'reference.json');
    writeFileSync(
      referencePath,
      '{"formatVersion":"run-reference-1","private":"PRIVATE-SENTINEL-4471"}',
    );
    let recordedCost = 0;
    const { record, runDir } = await runEvaluationCase({
      ...baseOptions(caseDir, out),
      mode: 'live',
      referencePath,
      live: {
        runtime,
        authorization: JSON.parse(String(authorizationBytes)) as unknown,
        authorizationBytes,
        provider: {
          adapter: { name: 'scripted-runtime', version: '1', profile: 'test' },
          models: ['claude-sonnet-5-5'],
        },
        budget: {
          snapshot: () => {
            recordedCost = runtime.launches.length * 0.004;
            return { inputTokens: 0, outputTokens: 0, estimatedCostUsd: recordedCost };
          },
        },
      },
    });
    expect(record.status).toBe('completed');
    expect(record.mode).toBe('live');
    expect(record.provider).toMatchObject({
      adapter: { name: 'scripted-runtime' },
      models: ['claude-sonnet-5-5'],
    });
    expect(record.configuration.authorizationSha256).toBe(sha256(authorizationBytes));
    expect(record.configuration.budget).toEqual({ ceilingUsd: 2, maxRequests: 10 });

    // Each task launched PB-032 for base_zoning_code and PB-033 for max_height.
    expect(runtime.launches).toHaveLength(4);
    for (const task of record.tasks) {
      const landUse = task.synthesis.find((step) => step.step.startsWith('PB-032'))!;
      expect(landUse.outcomes).toEqual([
        { fieldId: 'land_use.base_zoning_code', kind: 'adopted', detail: expect.any(String) },
      ]);
      expect(landUse.usage).toEqual({
        inputTokens: 1000,
        outputTokens: 200,
        estimatedCostUsd: 0.004,
        incomplete: false,
      });
      const standards = task.synthesis.find((step) => step.step.startsWith('PB-033'))!;
      expect(standards.outcomes).toEqual([
        { fieldId: 'standards.max_height', kind: 'adopted', detail: expect.any(String) },
      ]);
      expect(standards.outcomes[0]!.detail).toMatch(/resolutionStatus unavailable/);
    }
    expect(field(record, 0, 'land_use.base_zoning_code')).toMatchObject({
      outcome: 'evidenced',
      synthesis: 'PB-032 adopted',
    });
    expect(field(record, 0, 'standards.max_height').reason).toMatch(/PB-033 adopted/);
    expect(record.limitations.some((text) => /PB-040/.test(text))).toBe(true);

    expect(record.metrics.modelRequests).toMatchObject({ value: 4 });
    expect(record.metrics.inputTokens).toMatchObject({ value: 4000, floor: false });
    expect(record.metrics.outputTokens).toMatchObject({ value: 800, floor: false });
    expect(record.metrics.estimatedCostUsd).toMatchObject({ value: 0.016, floor: false });
    expect(record.metrics.budgetRecordedCostUsd).toMatchObject({ value: recordedCost });
    expect(record.metrics.retries).toMatchObject({ value: 0 });

    // The durable guard files from the smoke-test pattern.
    expect(record.artifacts).toMatchObject({
      liveAttempt: 'live-attempt.json',
      liveReceipt: 'live-receipt.json',
    });
    const attempt = JSON.parse(readFileSync(join(runDir, 'live-attempt.json'), 'utf8')) as {
      runId: string;
      authorizationSha256: string;
      firstRequest: { role: string };
    };
    expect(attempt.runId).toBe(record.runId);
    expect(attempt.authorizationSha256).toBe(sha256(authorizationBytes));
    expect(attempt.firstRequest.role).toBe('land-use-researcher');
    const receipt = JSON.parse(readFileSync(join(runDir, 'live-receipt.json'), 'utf8')) as {
      status: string;
      requests: number;
      usage: { floor: boolean };
    };
    expect(receipt).toMatchObject({ status: 'completed', requests: 4, usage: { floor: false } });

    // The comparison slot points at the reference without reading it.
    expect(record.comparison.reference).toEqual({
      path: referencePath.replaceAll('\\', '/'),
      sha256: sha256(readFileSync(referencePath)),
      contentsRead: false,
    });
    expect(JSON.stringify(record)).not.toContain('PRIVATE-SENTINEL-4471');
  });

  it('launches synthesis with the default limits and records them when none are passed', async () => {
    const out = roots.newRoot();
    const runtime = scriptedRuntime();
    const authorizationBytes = Buffer.from(JSON.stringify(authorization('synthetic-case')));
    const { synthesisLimits: _omitted, ...options } = baseOptions(syntheticCase(), out);
    const { record } = await runEvaluationCase({
      ...options,
      mode: 'live',
      live: {
        runtime,
        authorization: JSON.parse(String(authorizationBytes)) as unknown,
        authorizationBytes,
        provider: {
          adapter: { name: 'scripted-runtime', version: '1', profile: 'test' },
          models: ['claude-sonnet-5-5'],
        },
      },
    });
    expect(DEFAULT_SYNTHESIS_LIMITS).toEqual({ maxElapsedMs: 120_000, maxOutputTokens: 16_384 });
    expect(record.configuration.synthesisLimits).toEqual(DEFAULT_SYNTHESIS_LIMITS);
    expect(runtime.launches.length).toBeGreaterThan(0);
    for (const launch of runtime.launches) {
      expect(launch.limits).toEqual(DEFAULT_SYNTHESIS_LIMITS);
    }
  });

  it('marks token and cost totals as floors when a launch reports no usage', async () => {
    const out = roots.newRoot();
    const runtime = scriptedRuntime();
    const bare = {
      launchSubagent: async (request: SubagentRequest) => {
        const result = await runtime.launchSubagent(request);
        return { ...result, usage: { toolCalls: 0, elapsedMs: 5 } };
      },
    };
    const { record } = await runEvaluationCase({
      ...baseOptions(syntheticCase(), out),
      mode: 'live',
      live: {
        runtime: bare,
        authorization: authorization('synthetic-case'),
        provider: {
          adapter: { name: 'scripted-runtime', version: '1', profile: 'test' },
          models: ['claude-sonnet-5-5'],
        },
      },
    });
    expect(record.status).toBe('completed');
    expect(record.metrics.inputTokens).toMatchObject({
      value: 0,
      floor: true,
      note: expect.stringMatching(/floor/) as string,
    });
    expect(record.metrics.budgetRecordedCostUsd).toMatchObject({ value: 'unavailable' });
  });
});

describe('PB-048 diagnostics threading (evaluation runner)', () => {
  it('emits verification boundary events onto the supplied recorder with the run id', async () => {
    const out = roots.newRoot();
    const recorder = new InMemoryDiagnosticRecorder();
    const { record } = await runEvaluationCase({
      ...baseOptions(syntheticCase(), out),
      diagnostics: recorder,
    });
    expect(record.status).toBe('completed');
    const verification = recorder.all.filter((event) => event.category === 'verification');
    expect(verification.length).toBeGreaterThan(0);
    for (const event of verification) {
      expect(event.runId).toBe(record.runId);
      expect(event.code).toMatch(/^verification\./);
    }
    const completed = verification.find((event) => event.code === 'verification.run.completed');
    expect(completed).toBeDefined();
    expect(completed!.detail).toMatchObject({ reviewer: 'none' });
  });
});

describe('PB-049 live support reviewer (explicit injection)', () => {
  const PASSAGE =
    'No main building in the R-1 district shall exceed thirty-five (35) feet (synthetic).';
  /** PB-057: line 2 states values, so a stage can store a value claim that reaches the reviewer. */
  const VALUE_LINE =
    'The subject parcel is zoned R-1 and has its situs at 100 N Main St (synthetic).';

  /**
   * A case whose requests carry a real document, so the custom resolvers
   * below can store claims whose hash-bound locators survive PB-038's
   * retrieval, quotation, and containment checks and reach the reviewer.
   */
  function documentedCase(name = 'documented-case'): string {
    const dir = syntheticCase(name);
    const policy = `${PASSAGE}\n${VALUE_LINE}\n`;
    writeFileSync(join(dir, 'sources/policy.txt'), policy);
    for (const file of ['request-a.json', 'request-b.json']) {
      const request = JSON.parse(readFileSync(join(dir, 'requests', file), 'utf8')) as {
        documents: unknown[];
      };
      request.documents = [
        { id: 'policy', name: 'Synthetic policy excerpt', path: 'sources/policy.txt' },
      ];
      writeFileSync(join(dir, 'requests', file), JSON.stringify(request));
    }
    return dir;
  }

  /** The document hash the manifest will record for sources/policy.txt. */
  const policySha = (dir: string): string => sha256(readFileSync(join(dir, 'sources/policy.txt')));

  /**
   * A resolver whose `found` result also carries one value read from line 2
   * of the case's real document, with a hash-bound locator: a value claim
   * that passes PB-038's deterministic checks and reaches the reviewer.
   */
  function withDocumentValue<
    R extends {
      resolve(query: never): Promise<unknown>;
    },
  >(resolver: R, dir: string, source: Record<string, unknown>, fieldId: string, value: string): R {
    const docRef = `document:policy;sha256:${policySha(dir)}`;
    return {
      ...resolver,
      async resolve(query: never) {
        const result = (await resolver.resolve(query)) as {
          kind: string;
          sources: unknown[];
          fields: Record<string, unknown[]>;
        };
        if (result.kind !== 'found') return result;
        return {
          ...result,
          sources: [...result.sources, { ...source, citation: docRef }],
          fields: {
            ...result.fields,
            [fieldId]: [
              {
                value,
                sourceIndex: result.sources.length,
                supportingPassage: VALUE_LINE,
                supportingLocator: `${docRef};line:2`,
              },
            ],
          },
        };
      },
    };
  }

  /**
   * The case's resolvers with document-backed claims: a law provision quoting
   * line 1, and the zoning record's base_zoning_code read from line 2. Since
   * PB-057 a quotation with no typed value is not a claim and is not
   * reviewed, so the zoning value is the claim each task sends for review.
   */
  function documentBackedLaw(dir: string, fieldId = 'standards.max_height'): CaseResolvers {
    const docRef = `document:policy;sha256:${policySha(dir)}`;
    return fixtureResolvers({
      zoning: () =>
        withDocumentValue(
          fixtureZoningResolver(),
          dir,
          {
            publisher: 'Example City Planning Department',
            authority: 'municipal-code',
            jurisdiction: { name: 'Example', level: 'city' },
            asOf: '2026-01-01',
            outputSource: {
              sourceType: 'municipal-zoning',
              title: 'Synthetic policy excerpt (fixture)',
              locator: `${docRef};line:2`,
              primary: false,
            },
          },
          'land_use.base_zoning_code',
          'R-1',
        ),
      law: () => ({
        name: 'document-backed-law',
        version: '1',
        resolve: async () => ({
          kind: 'found',
          sources: [
            {
              citation: docRef,
              publisher: 'Example City Clerk (fixture)',
              authority: 'municipal-code',
              jurisdiction: { name: 'City of Example', level: 'city' },
              asOf: '2026-01-01',
              url: 'https://codes.example.invalid/example/title-17',
              outputSource: {
                sourceType: 'municipal-code',
                title: 'Example Municipal Code Title 17 (fixture)',
                locator: `${docRef};line:1`,
                primary: true,
              },
            },
          ],
          provisions: [
            {
              sourceIndex: 0,
              locator: `${docRef};line:1`,
              heading: 'Maximum height in the R-1 district',
              text: PASSAGE,
              fieldIds: [fieldId],
              status: 'current',
              effectiveOn: '2026-01-01',
              history: [],
            },
          ],
          searches: [],
        }),
      }),
    });
  }

  /** A deterministic reviewer that also itemizes its spend, like the Claude adapter. */
  function stubReviewer(outcome: 'supports' | 'contradicts' | 'insufficient' | 'throws') {
    const calls: unknown[] = [];
    const totals = {
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      estimatedCostUsd: 0,
      incomplete: false,
    };
    return {
      calls,
      totals,
      // A fresh snapshot per read, exactly like the Claude adapter's getter:
      // a shared mutable object would alias the runner's before/after reads.
      get spending() {
        return { ...totals };
      },
      name: 'stub-support-reviewer',
      version: '1',
      reviewSupport(request: unknown): PassageSupportReview {
        calls.push(request);
        totals.requests += 1;
        totals.inputTokens += 500;
        totals.outputTokens += 50;
        totals.estimatedCostUsd = Math.round((totals.estimatedCostUsd + 0.001) * 1e6) / 1e6;
        if (outcome === 'throws') throw new Error('reviewer offline');
        return { outcome, rationale: `the stub reviewer ${outcome} the passage.` };
      },
    };
  }

  function liveOptions(
    runtime: ReturnType<typeof scriptedRuntime>,
    reviewer: ReturnType<typeof stubReviewer>,
  ): NonNullable<RunEvaluationCaseOptions['live']> {
    return {
      runtime,
      authorization: {
        caseId: 'documented-case',
        ceilingUsd: 2,
        maxRequests: 10,
        model: 'claude-sonnet-5-5',
        authorizedBy: 'test fixture',
        date: RUN_DATE,
      },
      provider: {
        adapter: { name: 'scripted-runtime', version: '1', profile: 'test' },
        models: ['claude-sonnet-5-5'],
      },
      supportReviewer: reviewer,
    };
  }

  /**
   * The scripted specialist, minus standards launches: PB-033 must not store
   * a packet for standards.max_height, or its unavailable status would force
   * the subject unverifiable regardless of the candidate's verdict. With no
   * packet, the subject verdict follows the reviewed candidate alone.
   */
  function noStandardsRuntime(inner: ReturnType<typeof scriptedRuntime>) {
    return {
      launches: inner.launches,
      async launchSubagent(request: SubagentRequest): Promise<SubagentResult> {
        const task = JSON.parse(request.task) as {
          assignment?: { task?: { catalogRowId?: string } };
        };
        if (task.assignment?.task?.catalogRowId?.startsWith('standards.')) {
          throw new Error('no standards model in this test');
        }
        return inner.launchSubagent(request);
      },
    };
  }

  it('verifies document-backed claims under the injected reviewer and counts its spend', async () => {
    const out = roots.newRoot();
    const caseDir = documentedCase();
    const runtime = noStandardsRuntime(scriptedRuntime());
    const reviewer = stubReviewer('supports');
    const { record } = await runEvaluationCase({
      ...baseOptions(caseDir, out),
      resolvers: documentBackedLaw(caseDir),
      mode: 'live',
      live: liveOptions(runtime, reviewer),
    });
    // One review call per task: the zoning value passes retrieval, quotation,
    // containment, and form, and only then reaches the reviewer. The
    // provision is a quotation with no typed value: it claims no value, so
    // it is not reviewed (PB-057).
    expect(reviewer.calls).toHaveLength(2);
    for (const request of reviewer.calls) {
      expect(request).toMatchObject({
        fieldId: 'land_use.base_zoning_code',
        passage: VALUE_LINE,
        proposedValue: 'R-1',
      });
    }
    for (const task of record.tasks) {
      expect(task.verification).toMatchObject({
        reviewer: { name: 'stub-support-reviewer', version: '1' },
        counts: { verified: 1 },
      });
      expect(task.verification!.note).toMatch(/stub-support-reviewer/);
    }
    // The record names the reviewer wherever it describes verification, and
    // its spend joins the launch metrics. The refused PB-033 launches count
    // one reservation each (STANDARDS_LAUNCHED includes 'failed') with no
    // tokens, so requests = 2 PB-032 + 2 refused PB-033 + 2 review calls.
    expect(record.tools.verification).toContain('stub-support-reviewer');
    expect(record.limitations.some((text) => text.includes('stub-support-reviewer'))).toBe(true);
    expect(record.metrics.modelRequests).toMatchObject({
      value: 6,
    });
    expect(record.metrics.inputTokens).toMatchObject({
      value: 2000 + reviewer.spending.inputTokens,
    });
    expect(record.metrics.estimatedCostUsd).toMatchObject({
      value: expect.closeTo(2 * 0.004 + reviewer.spending.estimatedCostUsd, 6),
    });
  });

  it('PB-053: writes the attempt marker before a support review that comes first', async () => {
    const out = roots.newRoot();
    const caseDir = documentedCase();
    // max_lot_coverage is refused before launch (PB-052), so no synthesis
    // request is sent and the review is the run's first request. The claim
    // reviewed is the assessor's situs address, read from the document: no
    // synthesis step reads assessor values.
    for (const file of ['request-a.json', 'request-b.json']) {
      const path = join(caseDir, 'requests', file);
      const request = JSON.parse(readFileSync(path, 'utf8')) as { requestedFieldIds: string[] };
      request.requestedFieldIds = [
        'parcel.apn',
        'parcel.situs_address',
        'standards.max_lot_coverage',
      ];
      writeFileSync(path, JSON.stringify(request));
    }
    const runtime = scriptedRuntime();
    const reviewer = stubReviewer('supports');
    const seen: boolean[] = [];
    const watched = Object.assign(Object.create(reviewer) as typeof reviewer, {
      reviewSupport(request: unknown): PassageSupportReview {
        const [runId] = readdirSync(join(out, 'documented-case'));
        seen.push(existsSync(join(out, 'documented-case', runId!, 'live-attempt.json')));
        return reviewer.reviewSupport(request);
      },
    });
    const { runDir } = await runEvaluationCase({
      ...baseOptions(caseDir, out),
      resolvers: {
        ...documentBackedLaw(caseDir, 'standards.max_lot_coverage'),
        assessor: () =>
          withDocumentValue(
            fixtureAssessorResolver('found'),
            caseDir,
            {
              publisher: 'Example County Assessor',
              outputSource: {
                sourceType: 'county-assessor',
                title: 'Synthetic policy excerpt (fixture)',
                locator: 'fixture://assessor/example/policy-line-2',
                primary: false,
              },
            },
            'parcel.situs_address',
            '100 N Main St',
          ),
      },
      mode: 'live',
      live: liveOptions(runtime, watched),
    });
    expect(runtime.launches).toHaveLength(0);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(Boolean)).toBe(true);
    const attempt = JSON.parse(readFileSync(join(runDir, 'live-attempt.json'), 'utf8')) as {
      firstRequest: { role: string };
    };
    expect(attempt.firstRequest.role).toBe('support-reviewer');
  });

  it('fails the task when the reviewer cannot run, rather than verifying without it', async () => {
    const out = roots.newRoot();
    const caseDir = documentedCase();
    const runtime = noStandardsRuntime(scriptedRuntime());
    const reviewer = stubReviewer('throws');
    const { record } = await runEvaluationCase({
      ...baseOptions(caseDir, out),
      resolvers: documentBackedLaw(caseDir),
      mode: 'live',
      live: liveOptions(runtime, reviewer),
    });
    expect(record.status).toBe('failed-partial');
    for (const task of record.tasks) {
      expect(task.status).toBe('failed');
      expect(task.error).toContain('reviewer offline');
      expect(task.verification).toBeNull();
      expect(task.verificationPath).toBeNull();
    }
  });

  it('never carries a reviewer into a dry run, and keeps the honest reviewer-less record', async () => {
    const out = roots.newRoot();
    const reviewer = stubReviewer('supports');
    const { record } = await runEvaluationCase(baseOptions(syntheticCase(), out));
    // The dry-run path takes no live block: the reviewer cannot be supplied
    // through the runner options at all, and reviewerInLive() gates on mode.
    for (const task of record.tasks) {
      expect(task.verification).toMatchObject({ reviewer: null, counts: { verified: 0 } });
      expect(task.verification!.note).toBe(
        'no support reviewer was configured, so no claim is verified; verdicts are retrieval, quotation, and form checks only',
      );
    }
    expect(record.tools.verification).toBe('PB-038 verifyTaskClaims without a support reviewer');
    expect(record.limitations).toContain(
      'Claim verification ran without a support reviewer, so no claim is verified; verdicts are unverifiable, unsupported, or contradicted.',
    );
    void reviewer;
  });

  // ── PB-051: what one failed review call costs ────────────────────────────

  it('keeps the task and its verification record when one review call fails', async () => {
    const out = roots.newRoot();
    const caseDir = documentedCase();
    const runtime = noStandardsRuntime(scriptedRuntime());
    const reviewer = stubReviewer('supports');
    // The first review call (task a's one claim) fails the way the seam asks
    // a reviewer to report it; the second (task b's) succeeds.
    const answer = reviewer.reviewSupport.bind(reviewer);
    let reviewCalls = 0;
    reviewer.reviewSupport = (request) => {
      const review = answer(request);
      reviewCalls += 1;
      if (reviewCalls === 1) {
        throw Object.assign(new Error('REVIEWER-ERROR-TEXT'), {
          supportReviewFailure: { category: 'provider-unavailable', skipped: false },
        });
      }
      return review;
    };
    const { record, runDir } = await runEvaluationCase({
      ...baseOptions(caseDir, out),
      resolvers: documentBackedLaw(caseDir),
      mode: 'live',
      live: liveOptions(runtime, reviewer),
    });

    expect(reviewer.calls).toHaveLength(2);
    expect(record.status).toBe('completed');
    const [failed, reviewed] = record.tasks;
    // The task with the failed review is not failed, and it has its record.
    expect(failed!.status).toBe('completed');
    expect(failed!.error).toBeNull();
    expect(failed!.verificationPath).not.toBeNull();
    expect(failed!.verification).toMatchObject({
      reviewer: { name: 'stub-support-reviewer', version: '1' },
      // Counts are per requested field: the one field whose claim reached the
      // reviewer is unverifiable like the rest, and nothing was judged.
      counts: { verified: 0, unverifiable: 4, unsupported: 0, contradicted: 0 },
    });
    expect(failed!.verification!.note).toContain(
      '1 support review call failed without a verdict (provider-unavailable: 1)',
    );
    const published = JSON.parse(
      readFileSync(join(runDir, failed!.workspacePath!, failed!.verificationPath!), 'utf8'),
    ) as { limitations: string[] };
    expect(published.limitations.join('\n')).toContain(
      '1 support review call failed without a verdict (provider-unavailable: 1)',
    );
    // The other task is untouched by it.
    expect(reviewed!.verification).toMatchObject({ counts: { verified: 1 } });
    expect(reviewed!.verification!.note).not.toContain('failed');

    // Visible in the run record: 3 failures = 1 reviewer failure + 1 failed standards launch per
    // task (noStandardsRuntime throws on every standards.* launch, PB-052 Scope 5 counts each).
    expect(record.metrics.failures).toMatchObject({ value: 3 });
    expect(record.limitations).toContain(
      `Task ${failed!.taskId}: 1 support review call failed without a verdict (provider-unavailable: 1). Each affected claim is unverifiable: a failed or skipped review is not a judgment of its passage.`,
    );
    // The failed call's spend is still counted with the rest.
    expect(record.metrics.modelRequests).toMatchObject({ value: 6 });
    expect(JSON.stringify(record)).not.toContain('REVIEWER-ERROR-TEXT');
  });

  it(
    'writes a key with a line break into no run artifact and no console line',
    { timeout: 120_000 },
    async () => {
      // A dummy value shaped like a key pasted with a line break in the middle.
      // Node's fetch refuses it as a header, and its error quotes it in full.
      const BROKEN_KEY = 'sk-ant-dummy-AAAA1111\nBBBB2222-CANARY';
      const CANARIES = ['sk-ant-dummy-AAAA1111', 'BBBB2222-CANARY'];
      const filesUnder = (dir: string): string[] =>
        readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
          entry.isDirectory() ? filesUnder(join(dir, entry.name)) : [join(dir, entry.name)],
        );

      /** Run the case under one reviewer and collect everything a person could read. */
      const runUnder = async (reviewer: ClaudeSupportReviewer) => {
        const out = roots.newRoot();
        const caseDir = documentedCase();
        const printed: string[] = [];
        const spies = [
          vi.spyOn(console, 'log'),
          vi.spyOn(console, 'error'),
          vi.spyOn(console, 'warn'),
          vi.spyOn(process.stdout, 'write'),
          vi.spyOn(process.stderr, 'write'),
        ];
        try {
          const { record, runDir } = await runEvaluationCase({
            ...baseOptions(caseDir, out),
            resolvers: documentBackedLaw(caseDir),
            mode: 'live',
            live: {
              ...liveOptions(noStandardsRuntime(scriptedRuntime()), stubReviewer('supports')),
              supportReviewer: reviewer,
            },
            // What scripts/run-evaluation-case.mjs prints for each event, plus
            // the whole event, which is a superset of it.
            onEvent: (event) => {
              const where = event.taskId ? ` ${event.taskId.slice(0, 8)}` : '';
              printed.push(`${event.event}${where} ${JSON.stringify(event.detail)}`);
            },
          });
          for (const spy of spies) {
            for (const call of spy.mock.calls) printed.push(call.map(String).join(' '));
          }
          return { record, runDir, printed };
        } finally {
          for (const spy of spies) spy.mockRestore();
        }
      };

      const expectNoKeyAnywhere = (run: Awaited<ReturnType<typeof runUnder>>): void => {
        const texts = new Map<string, string>([
          ['run-record.json', readFileSync(join(run.runDir, 'run-record.json'), 'utf8')],
          ['events.jsonl', readFileSync(join(run.runDir, 'events.jsonl'), 'utf8')],
          ['console output', run.printed.join('\n')],
          // The final report the CLI prints is built from the record.
          ['the returned record', JSON.stringify(run.record)],
        ]);
        // Every other file of the run too: verification records, workspaces.
        for (const file of filesUnder(run.runDir)) texts.set(file, readFileSync(file, 'latin1'));
        for (const [name, text] of texts) {
          for (const canary of CANARIES) {
            expect(text.includes(canary), `${canary} found in ${name}`).toBe(false);
          }
        }
      };

      snapshotProcessEnv();
      process.env['ANTHROPIC_API_KEY'] = BROKEN_KEY;
      try {
        await withReviewLoopbackServer(200, async (endpoint) => {
          // 1. The child bridge itself, with the reviewer's own key check out of
          //    the way: the child's fetch fails on the header, and all that comes
          //    back is a fixed category.
          const bridged = await runUnder(
            new ClaudeSupportReviewer({
              apiKey: 'test-only',
              config: { model: 'claude-sonnet-5-5', endpoint },
              transport: supportReviewChildBridgeTransport(endpoint),
            }),
          );
          expect(bridged.record.status).toBe('completed');
          for (const task of bridged.record.tasks) {
            expect(task.verification!.note).toContain(
              '1 support review call failed without a verdict (transport-failed: 1)',
            );
            expect(task.verification!.counts).toMatchObject({
              verified: 0,
              unsupported: 0,
              contradicted: 0,
            });
          }
          // 4 = 2 reviewer failures + 1 failed standards launch per task (noStandardsRuntime
          // throws on every standards.* launch; PB-052 Scope 5 counts each).
          expect(bridged.record.metrics.failures).toMatchObject({ value: 4 });
          expectNoKeyAnywhere(bridged);

          // 2. The reviewer as the CLI builds it: the key is refused before any
          //    child is spawned, and the second task's claim is skipped.
          const refused = await runUnder(
            new ClaudeSupportReviewer({
              apiKey: BROKEN_KEY,
              config: { model: 'claude-sonnet-5-5', endpoint },
            }),
          );
          expect(refused.record.status).toBe('completed');
          expect(refused.record.tasks[0]!.verification!.note).toContain(
            '1 support review call failed without a verdict (credential-malformed: 1)',
          );
          expect(refused.record.tasks[1]!.verification!.note).toContain(
            '1 claim was not sent for review because review calls stopped after an earlier failure (credential-malformed: 1)',
          );
          // 4 = 2 reviewer failures + 1 failed standards launch per task (noStandardsRuntime
          // throws on every standards.* launch; PB-052 Scope 5 counts each).
          expect(refused.record.metrics.failures).toMatchObject({ value: 4 });
          expectNoKeyAnywhere(refused);
        });
      } finally {
        restoreProcessEnv();
      }
    },
  );
});

describe('PB-052 runner accounting', { timeout: 120_000 }, () => {
  const authorization = (caseId: string) => ({
    caseId,
    ceilingUsd: 2,
    maxRequests: 10,
    model: 'claude-sonnet-5-5',
    authorizedBy: 'test fixture',
    date: RUN_DATE,
  });

  it('PB-052 scope 4: standards launches with any STANDARDS_LAUNCHED outcome are counted in modelRequests', async () => {
    // A one-request case with standards.max_height only.  The scripted runtime returns
    // 'unavailable' for direct-source-quotation evidence (no value candidates), which
    // produces an 'adopted' outcome (resolutionStatus: 'unavailable').  'adopted' is in
    // STANDARDS_LAUNCHED → counted in modelRequests.  This proves the
    // standardsUsage → usage.requests → record.metrics.modelRequests wiring.
    //
    // Note: triggering a post-launch 'normalization-rejected' outcome requires value
    // candidates in the evidence (non-direct-source-quotation derivation).  Since all
    // code-statute provisions have derivation 'direct-source-quotation', the normalization
    // gate for evidenced fields cannot be triggered by fixture resolvers alone.  The
    // STANDARDS_LAUNCHED set includes 'normalization-rejected' for when it fires in
    // production (via PB-028 zone-data value candidates).
    const out = roots.newRoot();

    const caseDir = join(roots.newRoot(), 'height-only-case');
    mkdirSync(join(caseDir, 'requests'), { recursive: true });
    mkdirSync(join(caseDir, 'sources'));
    const noteBytes = '{"fixture":true}\n';
    writeFileSync(join(caseDir, 'sources/note.json'), noteBytes);
    writeFileSync(
      join(caseDir, 'sources.manifest.json'),
      JSON.stringify({
        version: 1,
        sources: [
          { id: 'note', file: 'sources/note.json', sha256: sha256(noteBytes), inGit: false },
        ],
      }),
    );
    writeFileSync(
      join(caseDir, 'requests/request-a.json'),
      JSON.stringify({
        version: 1,
        taskId: 'eval-task-height',
        objective: 'Height field only test (fictional)',
        subject: {
          apn: '0123-456-789',
          address: '100 Main Street, Example, CA 90000',
          jurisdiction: 'City of Example',
          county: 'Example County',
          state: 'CA',
        },
        projectContext: { developmentIntent: 'Test' },
        requestedFieldIds: ['standards.max_height'],
        existingFindings: [],
        documents: [],
      }),
    );

    const { record } = await runEvaluationCase({
      ...baseOptions(caseDir, out),
      mode: 'live',
      live: {
        runtime: scriptedRuntime(),
        authorization: authorization('height-only-case'),
        provider: { adapter: { name: 'scripted', version: '1', profile: 'test' }, models: [] },
      },
    });

    // 1 task × 1 standards.max_height launch = 1 request counted in modelRequests.
    // 'adopted' IS in STANDARDS_LAUNCHED → counted.
    expect(record.metrics.modelRequests).toMatchObject({ value: 1 });
    // 'adopted' is not a 'failed' kind — failures stays 0.
    expect(record.metrics.failures).toMatchObject({ value: 0 });
    expect(record.metrics.failedFieldIds).toEqual([]);
  });

  it('PB-052 scope 5: per-field synthesis launch failures increment failures count and populate failedFieldIds', async () => {
    // A runtime that throws for every standards.* launch.  PB-033 catches it
    // per-field and records a 'failed' outcome; the step itself completes.
    // Scope 5 wiring: failures += 1 and failedFieldIds.push per 'failed' outcome.
    const out = roots.newRoot();
    const caseDir = syntheticCase();
    const inner = scriptedRuntime();
    const noStds = {
      launches: inner.launches,
      async launchSubagent(request: SubagentRequest): Promise<SubagentResult> {
        const task = JSON.parse(request.task) as {
          assignment?: { task?: { catalogRowId?: string } };
        };
        if (task.assignment?.task?.catalogRowId?.startsWith('standards.')) {
          throw new Error('no standards model in this test');
        }
        return inner.launchSubagent(request);
      },
    };

    const { record } = await runEvaluationCase({
      ...baseOptions(caseDir, out),
      mode: 'live',
      live: {
        runtime: noStds,
        authorization: authorization('synthetic-case'),
        provider: { adapter: { name: 'scripted', version: '1', profile: 'test' }, models: [] },
      },
    });

    // 2 tasks × 1 standards.max_height per-field failure = 2 failures, both recorded.
    expect(record.metrics.failures).toMatchObject({ value: 2 });
    expect(record.metrics.failedFieldIds).toEqual(['standards.max_height', 'standards.max_height']);
    // Per-field failures don't fail the whole task; both tasks complete normally.
    expect(record.status).toBe('completed');
  });
});

describe('PB-043 dry run over the Sanger case', () => {
  const BUNDLE = resolve('examples/evaluation/sanger-run-01');
  const hasParcels = existsSync(join(BUNDLE, 'sources/fresno-county/county-parcels.geojson'));

  it('produces four result snapshots and runs every stage the saved files allow', async () => {
    const out = mkdtempSync(join(tmpdir(), 'pb043-sanger-'));
    const { record, runDir } = await runEvaluationCase({
      caseDir: BUNDLE,
      outputRoot: out,
      mode: 'dry-run',
      resolvers: sangerCaseResolvers(),
      config: SANGER_CASE_CONFIG,
      runDate: RUN_DATE,
      clock: fixedClock,
    });
    expect(record.status).toBe('completed');
    expect(record.caseId).toBe('sanger-run-01');
    expect(record.tasks).toHaveLength(4);
    expect(record.tasks.map((task) => task.role)).toEqual([
      'identity',
      'identity',
      'identity',
      'anchor',
    ]);
    for (const task of record.tasks) {
      expect(task.status).toBe('completed');
      expect(existsSync(join(runDir, task.workspacePath!, task.resultPath!))).toBe(true);
      expect(existsSync(join(runDir, task.workspacePath!, task.verificationPath!))).toBe(true);
    }
    const parcels = record.configuration.sources.find((source) => source.id === 'county-parcels')!;
    expect(parcels).toMatchObject({ inGit: false, status: hasParcels ? 'verified' : 'absent' });
    expect(
      record.configuration.sources.every((s) => s.inGit === false || s.status === 'verified'),
    ).toBe(true);

    const site = record.tasks[3]!;
    expect(site.requestFile).toBe('request-site.json');
    expect(site.extraction!.documents).toEqual([
      { documentId: '46777430-4396-427f-9113-7dbd5de7fd29', status: 'success' },
    ]);
    const stage = (card: string) => site.stages.find((entry) => entry.card === card)!;
    expect(stage('PB-024').outcome).toBe('permittingJurisdiction:resolved');
    expect(stage('PB-026').outcome).toBe('found');
    expect(stage('PB-028')).toMatchObject({ outcome: 'found', stored: 2 });
    expect(stage('PB-029')).toMatchObject({ outcome: 'found' });
    expect(stage('PB-029').note).toMatch(/zoningDistricts \["AE20"\] \(from PB-028\)/);
    expect(stage('PB-029').stored).toBeGreaterThan(5);
    expect(stage('PB-025').outcome).toBe(hasParcels ? 'found' : 'unavailable');

    const siteField = (fieldId: string) => field(record, 3, fieldId);
    expect(siteField('land_use.base_zoning_code').outcome).toBe('evidenced');
    expect(siteField('land_use.base_zoning_name').outcome).toBe('evidenced');
    expect(siteField('physical.flood_zone').outcome).toBe('evidenced');
    expect(siteField('parcel.apn').outcome).toBe('evidenced');
    expect(siteField('standards.max_height')).toMatchObject({
      outcome: 'remaining',
      synthesis: 'PB-033 planned',
    });
    expect(siteField('ownership.vesting_owner').reason).toMatch(
      /no producing stage or resolver: the County does not publish ownership/,
    );
    expect(siteField('jurisdiction.sphere_or_annexation').reason).toMatch(
      /no producing stage or resolver/,
    );
    if (hasParcels) {
      expect(siteField('parcel.gross_acres').outcome).toBe('evidenced');
    } else {
      expect(siteField('parcel.gross_acres')).toMatchObject({ outcome: 'remaining' });
      expect(siteField('parcel.gross_acres').reason).toMatch(/not in this checkout/);
    }
    // The parcel-identity requests ask for no land_use.* or standards.* field beyond overlays.
    const parcel = record.tasks[0]!;
    expect(parcel.stages.find((entry) => entry.card === 'PB-029')!.status).toBe('completed');
    expect(field(record, 0, 'parcel.county').outcome).toBe('evidenced');
    expect(record.comparison.status).toBe('not-executed');
  }, 180_000);
});
