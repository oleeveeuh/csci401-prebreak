/**
 * Observability at the remaining agent boundaries (PB-048): parallel case
 * scouts with isolated events and deterministic ordering, the PB-021
 * evidence-append boundary, and the PB-042 release-gate sequence.
 */
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  HarnessRunResult,
  HarnessRuntimeInfo,
  RuntimePermissionConfig,
  SubagentRequest,
  SubagentResult,
  ToolDenialRecord,
  TypedTool,
} from '../../src/harness/types.js';
import { HARNESS_PACKAGE_NAME, HARNESS_PINNED_VERSION } from '../../src/harness/profile-config.js';
import type { ScoutFindings } from '../../src/schemas/scout-findings.js';
import { InMemoryDiagnosticRecorder, summarizeTrace } from '../../src/orchestration/diagnostics.js';
import {
  runCaseScout,
  runCaseScouts,
  type CaseScoutRunOptions,
} from '../../src/orchestration/case-scout.js';
import { readTaskCheckpoints } from '../../src/orchestration/checkpoints.js';
import { appendEvidence } from '../../src/evidence/store.js';
import { releaseVerifiedResponse } from '../../src/orchestration/verified-release.js';
import {
  sponsorRequest,
  stakeholderWorkspace,
  tempRoots,
  type ScriptedReply,
} from '../helpers/lead-fixtures.js';
import type { HarnessRuntime } from '../../src/harness/types.js';

const roots = tempRoots('pb048-boundaries-');
const newRoot = roots.newRoot;
afterEach(roots.cleanupRoots);

const AT = '2026-10-25T00:00:00.000Z';
const RETRIEVED_ON = '2026-10-25';
const TASK_ID = sponsorRequest().taskId;

/** A scripted runtime whose scout replies come from `reply`, per delegation index. */
class ScoutRuntime implements HarnessRuntime {
  readonly info: HarnessRuntimeInfo = {
    packageName: HARNESS_PACKAGE_NAME,
    packageVersion: HARNESS_PINNED_VERSION,
    profile: 'scripted-obs-test',
  };
  readonly delegations: SubagentRequest[] = [];
  private started = false;

  constructor(
    readonly workspaceRoot: string,
    private readonly reply: (request: SubagentRequest, index: number) => ScriptedReply,
  ) {}

  get tools(): readonly TypedTool[] {
    return [];
  }

  get denials(): readonly ToolDenialRecord[] {
    return [];
  }

  async start(): Promise<void> {
    this.started = true;
  }

  registerTool(): void {}

  configurePermissions(_config: RuntimePermissionConfig): void {}

  async run(): Promise<HarnessRunResult> {
    throw new Error('not used');
  }

  async launchSubagent(request: SubagentRequest): Promise<SubagentResult> {
    if (!this.started) throw new Error('scripted runtime is not started');
    this.delegations.push(request);
    const scripted = this.reply(request, this.delegations.length - 1);
    if ('error' in scripted) throw new Error(scripted.error);
    return {
      finalText: 'text' in scripted ? scripted.text : JSON.stringify(scripted.packet),
      structured: undefined,
      sessionId: `scripted-${this.delegations.length}`,
      childSessionIds: [],
      usage: {
        toolCalls: 'packet' in scripted ? (scripted.toolCalls ?? 1) : 0,
        elapsedMs: 'packet' in scripted ? (scripted.elapsedMs ?? 10) : 10,
      },
    };
  }

  async callTool(): Promise<never> {
    throw new Error('not used');
  }

  async close(): Promise<void> {}
}

/** A valid ScoutFindings reply echoing the assignment identities in the letter. */
function findingsReply(request: SubagentRequest, question: string, fieldId: string): string {
  const sha = /assignmentSha256: ([0-9a-f]{64})/.exec(request.task)?.[1];
  const findingsId = /^findingsId: (.+)$/m.exec(request.task)?.[1];
  const createdAt = /^createdAt: (\S+) \(echo exactly\)$/m.exec(request.task)?.[1];
  if (sha === undefined || findingsId === undefined || createdAt === undefined) {
    throw new Error(`task letter is missing its identities: ${request.task}`);
  }
  const findings: ScoutFindings = {
    recordVersion: 1,
    findingsId,
    taskId: TASK_ID,
    question,
    scoutedBy: 'zoning-scout',
    sourceCandidates: [
      {
        candidateId: 'cand-1',
        citation: 'Example Municipal Code 18.20.030 (2024)',
        publisher: 'City of Example',
        authority: 'municipal-code',
        relevance: 'Answers the assigned question.',
        retrievedOn: RETRIEVED_ON,
      },
    ],
    openQuestions: [],
    createdAt,
    assignmentSha256: sha,
    fieldIds: [fieldId],
    completion: 'complete',
    limitations: [],
    failures: [],
  };
  return JSON.stringify(findings);
}

const scoutOptions = (overrides: Partial<CaseScoutRunOptions> = {}): CaseScoutRunOptions => ({
  taskId: TASK_ID,
  role: 'zoning-scout',
  question: 'What base zoning district applies?',
  fieldIds: ['land_use.base_zoning_code'],
  tools: ['read', 'web_search'],
  retrievedOn: RETRIEVED_ON,
  now: () => new Date(AT),
  ...overrides,
});

describe('parallel case-scout observability', () => {
  it('two parallel scouts, one failing: isolated events, deterministic order, full parent view', async () => {
    const ws = stakeholderWorkspace(newRoot);
    const diagnostics = new InMemoryDiagnosticRecorder();
    const runId = 'run-scouts-1';
    // Scout A succeeds; scout B's adapter explodes.
    const runtime = new ScoutRuntime(ws, (_request, index) =>
      index === 0
        ? {
            text: findingsReply(
              _request,
              'What base zoning district applies?',
              'land_use.base_zoning_code',
            ),
          }
        : { error: 'adapter outage' },
    );
    await runtime.start();

    const results = await runCaseScouts(ws, runtime, [
      scoutOptions({
        diagnostics,
        runId,
        question: 'What base zoning district applies?',
        fieldIds: ['land_use.base_zoning_code'],
      }),
      scoutOptions({
        diagnostics,
        runId,
        question: 'What easements are recorded?',
        fieldIds: ['title.easements'],
        role: 'document-scout',
        tools: ['read'],
      }),
    ]);

    // Deterministic ordering: results align with launches by index.
    expect(results[0]?.status).toBe('completed');
    expect(results[1]?.status).toBe('delegation-failed');

    // Each scout's events carry its own executionId, derived from its own
    // assignment hash — no shared or timestamp-based identity.
    const executionIds = new Set(
      diagnostics.all.filter((e) => e.executionId !== undefined).map((e) => e.executionId!),
    );
    expect(executionIds.size).toBe(2);
    for (const id of executionIds) expect(id).toMatch(/^scout:[a-f0-9]{16}$/);

    // The failed scout's failure names its stage and the recovery action;
    // the successful scout published its artifact.
    const summary = summarizeTrace(diagnostics.all);
    expect(summary.failures).toHaveLength(1);
    // A bare adapter Error classifies as internal-error; the failure is
    // still bounded, attributed, and paired with a recovery action.
    expect(summary.failures[0]!.error?.code).toBe('internal-error');
    expect(summary.recoveryAction).toBeDefined();
    expect(summary.byStatus.published).toBe(1);

    // Every event of the run carries the run identity for correlation.
    for (const event of diagnostics.all) expect(event.runId).toBe(runId);
  });

  it('records the honest budget-limited limitation before any launch', async () => {
    const ws = stakeholderWorkspace(newRoot);
    const diagnostics = new InMemoryDiagnosticRecorder();
    // An exhausted budget: the scout is never launched.
    const exhaustion = {
      kind: 'budget-limit-reached' as const,
      limit: 'maxToolCalls' as const,
      limitValue: 2,
      observed: 3,
      totals: {
        researchRounds: 1,
        inputTokens: 0,
        outputTokens: 0,
        toolCalls: 3,
        elapsedMs: 30,
        estimatedCostUsd: 0,
      },
      message: 'budget limit maxToolCalls exceeded',
      occurredAt: AT,
    };
    const run = await runCaseScout(
      ws,
      new ScoutRuntime(ws, () => ({ error: 'must not launch' })),
      scoutOptions({ diagnostics, resumeFrom: { totals: exhaustion.totals, exhaustion } }),
    );
    expect(run.status).toBe('budget-limited');
    const limited = diagnostics.all.find((e) => e.code === 'scout.run.budget-limited')!;
    expect(limited.status).toBe('limited');
    expect(limited.error?.code).toBe('budget-exhausted');
    expect(limited.error?.message).toContain('not launched');
    // No launch was requested at all.
    expect(diagnostics.all.some((e) => e.status === 'started')).toBe(true);
    expect(diagnostics.all.some((e) => e.code === 'scout.run.delegation-failed')).toBe(false);
  });

  it('a completed scout emits its publication, checkpoint, and PB-021 handoff events', async () => {
    const ws = stakeholderWorkspace(newRoot);
    const diagnostics = new InMemoryDiagnosticRecorder();
    const runtime = new ScoutRuntime(ws, (request) => ({
      text: findingsReply(
        request,
        'What base zoning district applies?',
        'land_use.base_zoning_code',
      ),
    }));
    await runtime.start();
    const run = await runCaseScout(ws, runtime, scoutOptions({ diagnostics, runId: 'r' }));
    expect(run.status).toBe('completed');
    const codes = diagnostics.all.map((e) => e.code);
    expect(codes).toContain('scout.run.started');
    expect(codes).toContain('scout.run.completed');
    expect(codes).toContain('scout.checkpoint.published');
    expect(codes).toContain('scout.handoff.prepared');
    const published = diagnostics.all.find((e) => e.code === 'scout.run.completed')!;
    expect(published.artifact?.path).toMatch(/^research\/scout-runs\/scout-[a-f0-9]{64}\.json$/);
    const checkpoint = diagnostics.all.find((e) => e.code === 'scout.checkpoint.published')!;
    expect(checkpoint.checkpoint?.path).toMatch(/^checkpoints\/checkpoint-[a-f0-9]{64}\.json$/);
  });
});

describe('evidence-store observability', () => {
  it('records append, repeated, and failed events for the PB-021 boundary', () => {
    const ws = stakeholderWorkspace(newRoot);
    const diagnostics = new InMemoryDiagnosticRecorder();
    const batch = {
      taskId: TASK_ID,
      assignments: [],
      sources: [],
      facts: [],
      evidence: [],
      conflicts: [],
      packets: [],
      exportSources: [],
    };
    const first = appendEvidence(ws, batch, diagnostics);
    expect(first.repeated).toBe(false);
    const second = appendEvidence(ws, batch, diagnostics);
    expect(second.repeated).toBe(true);
    const codes = diagnostics.all.map((e) => e.code);
    expect(codes).toEqual([
      'evidence.append.started',
      'evidence.append.completed',
      'evidence.append.started',
      'evidence.append.repeated',
    ]);
    const committed = diagnostics.all.find((e) => e.code === 'evidence.append.completed')!;
    expect(committed.artifact?.path).toMatch(
      /^evidence\/store-1\/transactions\/\d{8}-[a-f0-9]{64}\.json$/,
    );

    // A failing append (task mismatch) records the normalized failure and
    // still throws: diagnostics never swallow a store error.
    expect(() => appendEvidence(ws, { ...batch, taskId: 'other-task' }, diagnostics)).toThrow();
    const failed = diagnostics.all.find((e) => e.code === 'evidence.append.failed')!;
    // A plain task-mismatch Error classifies as internal-error; the store's
    // own validation errors carry their codes when the batch shape is wrong.
    expect(failed.error?.code).toBe('internal-error');
    expect(failed.error?.partialWorkPreserved).toBe(true);
  });
});

describe('release-gate observability', () => {
  it('emits gate events and a normalized rejection with the failed gate named', () => {
    const diagnostics = new InMemoryDiagnosticRecorder();
    // An unusable workspace: gate 1 rejects before anything else runs.
    const outcome = releaseVerifiedResponse(join(newRoot(), 'missing-workspace'), {
      taskId: TASK_ID,
      prepared: {},
      verificationPath: 'verification/claim-x.json',
      diagnostics,
      runId: 'run-release-1',
    });
    expect(outcome.status).toBe('rejected');
    if (outcome.status !== 'rejected') throw new Error('expected a rejection');
    expect(outcome.gate).toBe('workspace-context');
    const started = diagnostics.all.filter((e) => e.code === 'release.gate.started');
    expect(started.map((e) => e.operation)).toEqual(['workspace-context']);
    const rejected = diagnostics.all.find((e) => e.code === 'release.gate.rejected')!;
    expect(rejected.operation).toBe('workspace-context');
    expect(rejected.error?.code).toBe('workspace-invalid');
    expect(rejected.error?.partialWorkPreserved).toBe(true);
    expect(rejected.error?.suggestedAction).toContain('workspace-context');
    // No completion events follow the rejection.
    expect(diagnostics.all.some((e) => e.code === 'release.completed')).toBe(false);
    // Every event of the release carries its run identity.
    for (const event of diagnostics.all) expect(event.runId).toBe('run-release-1');
  });

  it('a failing diagnostic recorder never changes the release outcome', () => {
    const outcomeWithout = releaseVerifiedResponse(join(newRoot(), 'missing-workspace'), {
      taskId: TASK_ID,
      prepared: {},
      verificationPath: 'verification/claim-x.json',
    });
    const outcomeWithBroken = releaseVerifiedResponse(join(newRoot(), 'missing-workspace-2'), {
      taskId: TASK_ID,
      prepared: {},
      verificationPath: 'verification/claim-x.json',
      diagnostics: {
        record: () => {
          throw new Error('disk full');
        },
      },
    });
    expect(outcomeWithout.status).toBe('rejected');
    expect(outcomeWithBroken.status).toBe('rejected');
    if (outcomeWithout.status === 'rejected' && outcomeWithBroken.status === 'rejected') {
      expect(outcomeWithBroken.gate).toBe(outcomeWithout.gate);
      expect(outcomeWithBroken.code).toBe(outcomeWithout.code);
    }
  });

  it('checkpoints the write-ahead launch boundary even when the delegation fails', async () => {
    const ws = stakeholderWorkspace(newRoot);
    const diagnostics = new InMemoryDiagnosticRecorder();
    const runtime = new ScoutRuntime(ws, () => ({ error: 'scout outage' }));
    await runtime.start();
    const run = await runCaseScout(ws, runtime, scoutOptions({ diagnostics, runId: 'run-ckpt' }));
    expect(run.status).toBe('delegation-failed');
    // The write-ahead checkpoint records that the (token-consuming) launch
    // was accepted before it happened; no validated-result checkpoint exists.
    const checkpoints = readTaskCheckpoints(ws, TASK_ID);
    expect(checkpoints.map((c) => c.stage)).toEqual(['child-launch-accepted']);
    expect(checkpoints[0]!.status).toBe('resumable');
    const published = diagnostics.all.find((e) => e.code === 'scout.checkpoint.published')!;
    expect(published.runId).toBe('run-ckpt');
    expect(published.executionId).toMatch(/^scout:[a-f0-9]{16}$/);
    expect(
      diagnostics.all.some(
        (e) =>
          e.code === 'scout.checkpoint.published' &&
          e.detail?.checkpointStage === 'child-result-validated',
      ),
    ).toBe(false);
  });
});
