/**
 * PB-037 orchestration tests: Lead-only launch, scope bounding, budget
 * enforcement, honest completion, the deterministic PB-021 handoff, and
 * concurrency with failure isolation. Credential-free: the scouts are a
 * scripted runtime whose replies each test chooses.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  runCaseScout,
  runCaseScouts,
  ScoutConfigError,
  validateScoutConfig,
  type CaseScoutRunOptions,
} from '../../src/orchestration/case-scout.js';
import {
  checkDelegation,
  DelegationRejectedError,
} from '../../src/orchestration/delegation-guard.js';
import { defaultBudgetLimits } from '../../src/orchestration/budget-controller.js';
import type { BudgetResumeState } from '../../src/orchestration/budget-controller.js';
import {
  LEAD_ROLE,
  PermissionPolicy,
  defaultRoleToolPolicies,
} from '../../src/harness/tool-permissions.js';
import { MockHarnessRuntime } from '../../src/harness/mock-runtime.js';
import {
  type HarnessRunResult,
  type HarnessRuntime,
  type HarnessRuntimeInfo,
  type RuntimePermissionConfig,
  type SubagentRequest,
  type SubagentResult,
  type ToolDenialRecord,
  type TypedTool,
} from '../../src/harness/types.js';
import { HARNESS_PACKAGE_NAME, HARNESS_PINNED_VERSION } from '../../src/harness/profile-config.js';
import { appendEvidence, readEvidenceStore } from '../../src/evidence/store.js';
import type { ScoutFindings } from '../../src/schemas/scout-findings.js';
import { scoutFindingsId } from '../../src/schemas/scout-assignment.js';
import { sponsorRequest, stakeholderWorkspace, tempRoots } from '../helpers/lead-fixtures.js';

const roots = tempRoots('pb037-orch-');
const newRoot = roots.newRoot;
afterEach(roots.cleanupRoots);

const AT = '2026-10-25T00:00:00.000Z';
const RETRIEVED_ON = '2026-10-25';
const TASK_ID = sponsorRequest().taskId;
const ZONING_FIELD = 'land_use.base_zoning_code';
const TITLE_FIELD = 'title.easements';

/** What one scripted scout does for its delegation. */
type ScoutReply =
  | { text: string; toolCalls?: number; elapsedMs?: number; childSessionIds?: string[] }
  | { error: string };

/**
 * A HarnessRuntime whose scout replies come from `reply`. It records each
 * delegation and enforces the same one-level depth rule as the real adapter.
 */
class ScoutScriptedRuntime implements HarnessRuntime {
  readonly info: HarnessRuntimeInfo = {
    packageName: HARNESS_PACKAGE_NAME,
    packageVersion: HARNESS_PINNED_VERSION,
    profile: 'scripted-scout-test',
  };
  readonly delegations: SubagentRequest[] = [];
  private started = false;

  constructor(
    readonly workspaceRoot: string,
    private readonly reply: (request: SubagentRequest, index: number) => ScoutReply,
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
    throw new Error('the Lead does not call run()');
  }

  async launchSubagent(request: SubagentRequest): Promise<SubagentResult> {
    if (!this.started) throw new Error('scripted runtime is not started');
    if (request.delegationDepth !== 1) throw new Error('delegation depth must be 1');
    this.delegations.push(request);
    const scripted = this.reply(request, this.delegations.length - 1);
    if ('error' in scripted) throw new Error(scripted.error);
    return {
      finalText: scripted.text,
      structured: undefined,
      sessionId: `scripted-${this.delegations.length}`,
      childSessionIds: scripted.childSessionIds ?? [],
      usage: {
        toolCalls: scripted.toolCalls ?? 0,
        elapsedMs: scripted.elapsedMs ?? 10,
      },
    };
  }

  async callTool(): Promise<never> {
    throw new Error('scouts have no application-callable tools in this harness');
  }

  async close(): Promise<void> {}
}

/** The assignment identities the task letter states, exactly as a model would read them. */
function letterIdentities(request: SubagentRequest): {
  assignmentSha256: string;
  findingsId: string;
  createdAt: string;
  question: string;
} {
  const sha = /assignmentSha256: ([0-9a-f]{64})/.exec(request.task)?.[1];
  const findingsId = /^findingsId: (.+)$/m.exec(request.task)?.[1];
  const createdAt = /^createdAt: (\S+) \(echo exactly\)$/m.exec(request.task)?.[1];
  const question = /restate it EXACTLY[^\n]*\n([^\n]+)\n/.exec(request.task)?.[1];
  if (
    sha === undefined ||
    findingsId === undefined ||
    createdAt === undefined ||
    question === undefined
  ) {
    throw new Error(`task letter is missing its identities: ${request.task}`);
  }
  return { assignmentSha256: sha, findingsId, createdAt, question };
}

/** A valid ScoutFindings reply for the assignment in `request`, with per-test overrides. */
function findingsReply(
  request: SubagentRequest,
  overrides: Partial<ScoutFindings> = {},
  candidateOverrides: Partial<ScoutFindings['sourceCandidates'][number]> = {},
): string {
  const { assignmentSha256, findingsId, createdAt, question } = letterIdentities(request);
  const candidate = {
    candidateId: 'cand-1',
    citation: 'Example Municipal Code 18.20.030 (2024)',
    publisher: 'City of Example',
    authority: 'municipal-code' as const,
    relevance: 'Sets the base zoning district for the parcel.',
    retrievedOn: RETRIEVED_ON,
    ...candidateOverrides,
  };
  const findings: ScoutFindings = {
    recordVersion: 1,
    findingsId,
    taskId: TASK_ID,
    question,
    scoutedBy: 'zoning-scout',
    sourceCandidates: [candidate],
    openQuestions: [],
    createdAt,
    assignmentSha256,
    fieldIds: [ZONING_FIELD],
    completion: 'complete',
    limitations: [],
    failures: [],
    ...overrides,
  };
  return JSON.stringify(findings);
}

function scoutOptions(overrides: Partial<CaseScoutRunOptions> = {}): CaseScoutRunOptions {
  return {
    taskId: TASK_ID,
    role: 'zoning-scout',
    question: 'What base zoning district applies to the parcel under the current ordinance?',
    fieldIds: [ZONING_FIELD],
    tools: ['read', 'web_search'],
    retrievedOn: RETRIEVED_ON,
    now: () => new Date(AT),
    ...overrides,
  };
}

function completed(run: Awaited<ReturnType<typeof runCaseScout>>) {
  if (run.status !== 'completed')
    throw new Error(`expected a completed run, got ${run.status}: ${JSON.stringify(run)}`);
  return run;
}

describe('PB-037: only the Workspace Lead can launch a scout', () => {
  const launch = {
    role: 'zoning-scout',
    systemPrompt: 'sp',
    task: 't',
    delegationDepth: 1,
    toolAllowlist: ['read'],
    limits: { maxElapsedMs: 1000 },
  };

  it('refuses a scout, specialist, or auditor launching a scout', () => {
    for (const launcher of [
      'zoning-scout',
      'document-scout',
      'analyst',
      'document-researcher',
      'audit',
    ]) {
      try {
        checkDelegation(launcher, launch);
        expect.unreachable(`${launcher} should have been refused`);
      } catch (cause) {
        expect(cause).toBeInstanceOf(DelegationRejectedError);
        expect((cause as DelegationRejectedError).rejection.kind).toBe('non-lead-role');
      }
    }
  });

  it('refuses depth other than one, a lead child, and offered delegation tools', () => {
    expect(() => checkDelegation(LEAD_ROLE, { ...launch, delegationDepth: 2 })).toThrow(/depth/);
    expect(() => checkDelegation(LEAD_ROLE, { ...launch, role: 'workspace-lead' })).toThrow(
      /lead-as-child|workspace-lead/,
    );
    expect(() =>
      checkDelegation(LEAD_ROLE, { ...launch, toolAllowlist: ['read', 'subagent'] }),
    ).toThrow(/delegation tools/);
  });

  it('launches every scout through the guard as the Workspace Lead', async () => {
    const ws = stakeholder();
    const runtime = new ScoutScriptedRuntime(ws, (request) => ({ text: findingsReply(request) }));
    await runtime.start();
    const run = await runCaseScout(ws, runtime, scoutOptions());
    expect(completed(run).status).toBe('completed');
    const request = runtime.delegations[0]!;
    expect(request.role).toBe('zoning-scout');
    expect(request.delegationDepth).toBe(1);
    // The scout receives exactly the tools the assignment configures — nothing
    // inherited from the Lead or from any other assignment.
    expect(request.toolAllowlist).toEqual(['read', 'web_search']);
    expect(request.systemPrompt).toContain('Case Scout');
    expect(request.task).toContain(scoutOptions().question);
  });

  it('launches a second scout with its own narrower allowlist, never a neighboring one', async () => {
    const ws = stakeholder();
    const runtime = new ScoutScriptedRuntime(ws, (request) => ({
      text: findingsReply(request, {
        scoutedBy: 'document-scout',
        fieldIds: [TITLE_FIELD],
        completion: 'unresolved',
        sourceCandidates: [],
        openQuestions: [
          {
            questionId: 'q-1',
            question: 'Which recorded document lists the easements?',
            blocker: 'No public index found.',
          },
        ],
      }),
    }));
    await runtime.start();
    const run = completed(
      await runCaseScout(
        ws,
        runtime,
        scoutOptions({
          role: 'document-scout',
          question: 'Which recorded easements affect the parcel?',
          fieldIds: [TITLE_FIELD],
          tools: ['read', 'web_fetch'],
        }),
      ),
    );
    expect(runtime.delegations[0]!.toolAllowlist).toEqual(['read', 'web_fetch']);
    expect(runtime.delegations[0]!.toolAllowlist).not.toContain('web_search');
    expect(run.completion).toBe('unresolved');
  });
});

describe('PB-037: a scout cannot launch another agent', () => {
  it('holds no delegation tool in policy and denies it at the boundary', () => {
    const policy = PermissionPolicy.create(defaultRoleToolPolicies(), {
      write_scout_findings: 'task-scoped-write',
    });
    for (const role of ['zoning-scout', 'document-scout']) {
      expect(policy.toolsFor(role)).not.toContain('subagent');
      expect(policy.check(role, 'subagent').allowed).toBe(false);
    }
  });

  it('refuses a scout configuration that offers a delegation tool', () => {
    expect(() => validateScoutConfig(scoutOptions({ tools: ['read', 'subagent'] }))).toThrow(
      ScoutConfigError,
    );
  });

  it('refuses a launched scout that spawned agents of its own, and counts its usage', async () => {
    const ws = stakeholder();
    const runtime = new ScoutScriptedRuntime(ws, (request) => ({
      text: findingsReply(request),
      toolCalls: 3,
      childSessionIds: ['nested-1'],
    }));
    await runtime.start();
    const run = await runCaseScout(ws, runtime, scoutOptions());
    expect(run.status).toBe('delegation-failed');
    if (run.status !== 'delegation-failed') return;
    expect(run.reason).toContain('child-agent');
    expect(run.usage).toMatchObject({ toolCalls: 3 });
    expect(run.budget.exhaustedBy).toBeNull();
    expect(run.budget.consumed.toolCalls).toBe(3);
    // Nothing published, nothing adopted.
    expect(existsSync(join(ws, 'research/scout-runs'))).toBe(false);
  });
});

describe('PB-037: a scout cannot widen its assignment', () => {
  it('rejects a changed question', async () => {
    const ws = stakeholder();
    const runtime = new ScoutScriptedRuntime(ws, (request) => {
      const { assignmentSha256, findingsId, createdAt } = letterIdentities(request);
      return {
        text: findingsReply(request, {
          question: 'What base zoning district applies, and what are the overlay districts?',
          assignmentSha256,
          findingsId,
          createdAt,
        }),
      };
    });
    await runtime.start();
    const run = await runCaseScout(ws, runtime, scoutOptions());
    expect(run.status).toBe('rejected');
    if (run.status !== 'rejected') return;
    expect(run.reason).toContain('case-scout assignment checks');
    expect(run.issues.join(' ')).toContain('different question');
    expect(existsSync(join(ws, 'research/scout-runs'))).toBe(false);
  });

  it('rejects unrequested field IDs', async () => {
    const ws = stakeholder();
    const runtime = new ScoutScriptedRuntime(ws, (request) => ({
      text: findingsReply(request, { fieldIds: [ZONING_FIELD, 'services.water_capacity'] }),
    }));
    await runtime.start();
    const run = await runCaseScout(ws, runtime, scoutOptions());
    expect(run.status).toBe('rejected');
    if (run.status !== 'rejected') return;
    expect(run.issues.join(' ')).toContain('outside the assignment');
  });

  it('rejects a foreign task and a foreign assignment hash', async () => {
    const ws = stakeholder();
    const wrongTask = new ScoutScriptedRuntime(ws, (request) => ({
      text: findingsReply(request, { taskId: 'other-task' }),
    }));
    await wrongTask.start();
    const runA = await runCaseScout(ws, wrongTask, scoutOptions());
    expect(runA.status).toBe('rejected');

    const wrongSha = new ScoutScriptedRuntime(ws, (request) => ({
      text: findingsReply(request, { assignmentSha256: 'f'.repeat(64) }),
    }));
    await wrongSha.start();
    const runB = await runCaseScout(ws, wrongSha, scoutOptions());
    expect(runB.status).toBe('rejected');
    if (runB.status !== 'rejected') return;
    expect(runB.issues.join(' ')).toContain('not this assignment');
  });

  it('rejects malformed and non-JSON replies', async () => {
    const ws = stakeholder();
    const malformed = new ScoutScriptedRuntime(ws, () => ({
      text: '{"recordVersion":1,"findingsId":',
    }));
    await malformed.start();
    expect((await runCaseScout(ws, malformed, scoutOptions())).status).toBe('rejected');

    const shapeInvalid = new ScoutScriptedRuntime(ws, (request) => {
      const { assignmentSha256 } = letterIdentities(request);
      return { text: JSON.stringify({ recordVersion: 1, assignmentSha256 }) };
    });
    await shapeInvalid.start();
    const run = await runCaseScout(ws, shapeInvalid, scoutOptions());
    expect(run.status).toBe('rejected');
    if (run.status !== 'rejected') return;
    expect(run.reason).toContain('not a schema-valid ScoutFindings record');
  });

  it('rejects the mock echo runtime whole', async () => {
    const ws = stakeholder();
    const runtime = new MockHarnessRuntime(ws);
    await runtime.start({ taskId: TASK_ID });
    const run = await runCaseScout(ws, runtime, scoutOptions());
    expect(run.status).toBe('rejected');
    expect(existsSync(join(ws, 'research/scout-runs'))).toBe(false);
  });
});

describe('PB-037: configuration and field scope are fail-loud', () => {
  it('refuses a non-case-scout role', () => {
    for (const role of [
      'analyst',
      'document-researcher',
      'audit',
      'workspace-lead',
      'unknown-role',
    ]) {
      expect(() => validateScoutConfig(scoutOptions({ role }))).toThrow(ScoutConfigError);
    }
  });

  it('refuses tools outside the role policy, empty tools, and duplicates', () => {
    expect(() =>
      validateScoutConfig(scoutOptions({ tools: ['read', 'inspect_workspace'] })),
    ).toThrow(/outside the "zoning-scout" policy allowlist/);
    expect(() => validateScoutConfig(scoutOptions({ tools: ['write_research_packet'] }))).toThrow(
      ScoutConfigError,
    );
    expect(() => validateScoutConfig(scoutOptions({ tools: [] }))).toThrow(/at least one tool/);
    expect(() => validateScoutConfig(scoutOptions({ tools: ['read', 'read'] }))).toThrow(/repeat/);
  });

  it('accepts the scout write path its own policy grants, at config time like the runtime does', () => {
    // write_scout_findings is an application tool: the validator must classify
    // it (from src/tools' class table) exactly as the runtimes do, or a legal
    // assignment would be refused before the gate ever saw it.
    expect(() =>
      validateScoutConfig(scoutOptions({ tools: ['read', 'web_fetch', 'write_scout_findings'] })),
    ).not.toThrow();
  });

  it('refuses a budget whose delegation depth is not the one-level rule', () => {
    expect(() =>
      validateScoutConfig(
        scoutOptions({ limits: { ...defaultBudgetLimits(), maxDelegationDepth: 2 } }),
      ),
    ).toThrow(/maxDelegationDepth must be exactly 1/);
    expect(() =>
      validateScoutConfig(
        scoutOptions({ limits: { ...defaultBudgetLimits(), maxDelegationDepth: 0 } }),
      ),
    ).toThrow(ScoutConfigError);
    expect(() =>
      validateScoutConfig(scoutOptions({ limits: defaultBudgetLimits() })),
    ).not.toThrow();
  });

  it('refuses an offset-less retrievedOn timestamp that would parse in local time', () => {
    expect(() => validateScoutConfig(scoutOptions({ retrievedOn: '2026-10-25 12:00:00' }))).toThrow(
      /machine-independent/,
    );
    expect(() => validateScoutConfig(scoutOptions({ retrievedOn: '2026-10-25T12:00:00' }))).toThrow(
      ScoutConfigError,
    );
    // A plain date and an offset-bearing timestamp are both deterministic.
    expect(() => validateScoutConfig(scoutOptions({ retrievedOn: '2026-10-25' }))).not.toThrow();
    expect(() =>
      validateScoutConfig(scoutOptions({ retrievedOn: '2026-10-25T12:00:00Z' })),
    ).not.toThrow();
  });

  it('refuses field IDs outside the saved request, launching nothing', async () => {
    const ws = stakeholder();
    const runtime = new ScoutScriptedRuntime(ws, () => ({ text: '{}' }));
    await runtime.start();
    await expect(
      runCaseScout(
        ws,
        runtime,
        scoutOptions({ fieldIds: ['land_use.base_zoning_code', 'not.requested_field'] }),
      ),
    ).rejects.toThrow(/requested fields/);
    await expect(runCaseScout(ws, runtime, scoutOptions({ fieldIds: [] }))).rejects.toThrow(
      /requested fields/,
    );
    expect(runtime.delegations).toEqual([]);
  });
});

describe('PB-037: budget enforcement returns explicit limited results', () => {
  it('does not launch a scout whose budget is already exhausted', async () => {
    const ws = stakeholder();
    const runtime = new ScoutScriptedRuntime(ws, (request) => ({ text: findingsReply(request) }));
    await runtime.start();
    const totals = {
      researchRounds: 1,
      inputTokens: 10,
      outputTokens: 10,
      toolCalls: 2001,
      elapsedMs: 100,
      estimatedCostUsd: 0.5,
    };
    const resumeFrom: BudgetResumeState = {
      totals,
      exhaustion: {
        kind: 'budget-limit-reached',
        limit: 'maxToolCalls',
        limitValue: 2000,
        observed: 2001,
        totals,
        message: 'budget limit "maxToolCalls" exceeded',
        occurredAt: AT,
      },
    };
    const run = await runCaseScout(ws, runtime, scoutOptions({ resumeFrom }));
    expect(run.status).toBe('budget-limited');
    if (run.status !== 'budget-limited') return;
    expect(run.reason).toContain('maxToolCalls');
    expect(run.assignment.fieldIds).toEqual([ZONING_FIELD]);
    expect(run.budget.remaining.maxToolCalls).toBe(0);
    expect(runtime.delegations).toEqual([]);
    expect(existsSync(join(ws, 'research/scout-runs'))).toBe(false);
  });

  it('keeps an honest limited result with its findings and budget crossing', async () => {
    const ws = stakeholder();
    const runtime = new ScoutScriptedRuntime(ws, (request) => ({
      text: findingsReply(request, {
        completion: 'limited',
        limitations: ['the assignment budget ran out before further sources could be checked'],
      }),
      toolCalls: 5,
    }));
    await runtime.start();
    const run = completed(
      await runCaseScout(
        ws,
        runtime,
        scoutOptions({ limits: { ...defaultBudgetLimits(), maxToolCalls: 3 } }),
      ),
    );
    expect(run.completion).toBe('limited');
    expect(run.budget.exhaustedBy).toBe('maxToolCalls');
    expect(run.budget.consumed.toolCalls).toBe(5);
    expect(run.budget.remaining.maxToolCalls).toBe(0);
    expect(run.handoff.proposals.sources).toHaveLength(1);
  });

  it('rejects a result that claims completion its budget contradicts', async () => {
    const ws = stakeholder();
    const runtime = new ScoutScriptedRuntime(ws, (request) => ({
      text: findingsReply(request),
      toolCalls: 5,
    }));
    await runtime.start();
    const run = await runCaseScout(
      ws,
      runtime,
      scoutOptions({ limits: { ...defaultBudgetLimits(), maxToolCalls: 3 } }),
    );
    expect(run.status).toBe('rejected');
    if (run.status !== 'rejected') return;
    expect(run.reason).toContain('maxToolCalls');
    expect(run.reason).toContain('never presented as complete');
    // The crossing is recorded, not hidden.
    expect(run.budget.consumed.toolCalls).toBe(5);
    expect(existsSync(join(ws, 'research/scout-runs'))).toBe(false);
  });

  it('reports consumed and remaining budget after a normal run', async () => {
    const ws = stakeholder();
    const runtime = new ScoutScriptedRuntime(ws, (request) => ({
      text: findingsReply(request),
      toolCalls: 2,
      elapsedMs: 40,
    }));
    await runtime.start();
    const run = completed(await runCaseScout(ws, runtime, scoutOptions()));
    expect(run.budget.consumed).toMatchObject({ toolCalls: 2, elapsedMs: 40 });
    expect(run.budget.remaining.maxToolCalls).toBe(defaultBudgetLimits().maxToolCalls - 2);
    expect(run.usage).toMatchObject({ toolCalls: 2 });
  });
});

describe('PB-037: honest results and the deterministic PB-021 handoff', () => {
  it('carries a completed assignment through validation, publication, and appendEvidence', async () => {
    const ws = stakeholder();
    const runtime = new ScoutScriptedRuntime(ws, (request) => ({
      text: findingsReply(request, {
        sourceCandidates: [
          {
            candidateId: 'cand-1',
            citation: 'Example Municipal Code 18.20.030 (2024)',
            publisher: 'City of Example',
            authority: 'municipal-code',
            relevance: 'Sets the base zoning district for the parcel.',
            retrievedOn: RETRIEVED_ON,
          },
          {
            candidateId: 'cand-2',
            citation: 'A blog post about zoning',
            relevance: 'Mentions the parcel.',
          },
        ],
      }),
    }));
    await runtime.start();
    const run = completed(await runCaseScout(ws, runtime, scoutOptions()));
    expect(run.completion).toBe('complete');
    expect(run.repeated).toBe(false);
    // The incomplete candidate is reported, never silently dropped.
    expect(run.handoff.ineligibleProposals).toEqual([
      {
        candidateId: 'cand-2',
        reason: 'candidate lacks required provenance: publisher, authority, retrievedOn',
      },
    ]);
    expect(run.handoff.proposals.taskId).toBe(TASK_ID);
    expect(run.handoff.proposals.assignments).toHaveLength(1);
    expect(run.handoff.proposals.assignments[0]).toMatchObject({
      catalogRowId: ZONING_FIELD,
      assignedRole: 'zoning-scout',
    });
    expect(run.handoff.proposals.sources).toHaveLength(1);
    expect(run.handoff.proposals.facts).toEqual([]);
    expect(run.handoff.proposals.evidence).toEqual([]);

    // Parent-side storage is an explicit caller step through PB-021.
    const stored = appendEvidence(ws, run.handoff.proposals);
    expect(stored.repeated).toBe(false);
    const state = readEvidenceStore(ws, TASK_ID);
    expect(state.sources).toHaveLength(1);
    expect(state.sources[0]).toMatchObject({
      citation: 'Example Municipal Code 18.20.030 (2024)',
      authority: 'municipal-code',
    });
    expect(state.assignments).toHaveLength(1);

    // Stored proposals stay proposals: no coverage advance, no export.
    expect(existsSync(join(ws, 'coverage/field-coverage.json'))).toBe(false);
    expect(readdirSync(join(ws, 'output'))).toEqual([]);
    expect(existsSync(join(ws, 'evidence/store-1/transactions'))).toBe(true);
  });

  it('stores an unresolved assignment as assignments only, with no invented sources', async () => {
    const ws = stakeholder();
    const runtime = new ScoutScriptedRuntime(ws, (request) => ({
      text: findingsReply(request, {
        completion: 'unresolved',
        sourceCandidates: [],
        openQuestions: [
          {
            questionId: 'q-1',
            question: 'Which agency publishes the parcel’s base district?',
            blocker: 'The municipal code is not online for this jurisdiction.',
          },
        ],
        limitations: ['no authoritative source was reachable with the allowed tools'],
        failures: [{ attempted: 'search the municipal code', reason: 'no public index found' }],
      }),
    }));
    await runtime.start();
    const run = completed(await runCaseScout(ws, runtime, scoutOptions()));
    expect(run.completion).toBe('unresolved');
    expect(run.handoff.proposals.sources).toEqual([]);
    const stored = appendEvidence(ws, run.handoff.proposals);
    expect(stored.repeated).toBe(false);
    const state = readEvidenceStore(ws, TASK_ID);
    expect(state.sources).toEqual([]);
    expect(state.assignments).toHaveLength(1);
    expect(state.evidence).toEqual([]);
  });

  it('is repeat-safe: identical runs collapse onto one artifact and one transaction', async () => {
    const ws = stakeholder();
    const options = scoutOptions();
    const firstRuntime = ScriptedFor(ws, options);
    await firstRuntime.start();
    const first = completed(await runCaseScout(ws, firstRuntime, options));
    const secondRuntime = ScriptedFor(ws, options);
    await secondRuntime.start();
    const second = completed(await runCaseScout(ws, secondRuntime, options));
    expect(second.resultRelativePath).toBe(first.resultRelativePath);
    expect(second.repeated).toBe(true);
    expect(second.findings.findingsId).toBe(first.findings.findingsId);
    const storedFirst = appendEvidence(ws, first.handoff.proposals);
    const storedSecond = appendEvidence(ws, second.handoff.proposals);
    expect(storedSecond.repeated).toBe(true);
    expect(storedSecond.batchId).toBe(storedFirst.batchId);
    expect(readEvidenceStore(ws, TASK_ID).sources).toHaveLength(1);
    expect(readdirSync(join(ws, 'research/scout-runs'))).toHaveLength(1);
  });

  it('resume preserves task identity, prior results, and prior budget accounting', async () => {
    const ws = stakeholder();
    const options = scoutOptions();
    const firstRuntime = ScriptedFor(ws, options, { toolCalls: 2 });
    await firstRuntime.start();
    const first = completed(await runCaseScout(ws, firstRuntime, options));
    const resumedRuntime = ScriptedFor(ws, options, { toolCalls: 2 });
    await resumedRuntime.start();
    const resumed = completed(
      await runCaseScout(ws, resumedRuntime, {
        ...options,
        resumeFrom: { totals: first.budget.consumed },
      }),
    );
    // Stable identity: the same assignment and findings, the same artifact.
    expect(resumed.assignmentSha256).toBe(first.assignmentSha256);
    expect(resumed.findings.findingsId).toBe(
      scoutFindingsId(TASK_ID, 'zoning-scout', options.question),
    );
    expect(resumed.resultRelativePath).toBe(first.resultRelativePath);
    expect(resumed.repeated).toBe(true);
    // Prior usage carried forward, this run's usage added.
    expect(resumed.budget.consumed.toolCalls).toBe(first.budget.consumed.toolCalls + 2);
  });
});

describe('PB-037: parallel scouts stay independent', () => {
  const zoning = (): CaseScoutRunOptions =>
    scoutOptions({
      role: 'zoning-scout',
      question: 'What base zoning district applies to the parcel under the current ordinance?',
      fieldIds: [ZONING_FIELD],
      tools: ['read', 'web_search'],
      limits: { ...defaultBudgetLimits(), maxToolCalls: 2 },
    });
  const title = (): CaseScoutRunOptions =>
    scoutOptions({
      role: 'document-scout',
      question: 'Which recorded easements affect the parcel?',
      fieldIds: [TITLE_FIELD],
      tools: ['read', 'web_fetch'],
      limits: { ...defaultBudgetLimits(), maxToolCalls: 5 },
    });

  it('runs two independent scouts without mixing results, budgets, or scope', async () => {
    const ws = stakeholder();
    const runtime = new ScoutScriptedRuntime(ws, (request, index) => ({
      text: findingsReply(
        request,
        index === 0
          ? {}
          : {
              scoutedBy: 'document-scout',
              fieldIds: [TITLE_FIELD],
              completion: 'unresolved',
              sourceCandidates: [],
              openQuestions: [
                {
                  questionId: 'q-e-1',
                  question: 'Which deed lists the easement?',
                  blocker: 'Not supplied.',
                },
              ],
            },
        index === 0
          ? {}
          : {
              candidateId: 'cand-1',
              citation: 'County recorder index',
              publisher: 'Example County',
              authority: 'agency-database',
              relevance: 'Easement entries.',
              retrievedOn: RETRIEVED_ON,
            },
      ),
      toolCalls: 1,
    }));
    await runtime.start();
    const runs = await runCaseScouts(ws, runtime, [zoning(), title()]);
    expect(runs).toHaveLength(2);
    const zoningRun = completed(runs[0]!);
    const titleRun = completed(runs[1]!);
    // Deterministic result association, per assignment.
    expect(zoningRun.assignment.role).toBe('zoning-scout');
    expect(zoningRun.assignment.fieldIds).toEqual([ZONING_FIELD]);
    expect(zoningRun.completion).toBe('complete');
    expect(titleRun.assignment.role).toBe('document-scout');
    expect(titleRun.assignment.fieldIds).toEqual([TITLE_FIELD]);
    expect(titleRun.completion).toBe('unresolved');
    // Budgets are per scout, not shared.
    expect(zoningRun.budget.consumed.toolCalls).toBe(1);
    expect(zoningRun.budget.remaining.maxToolCalls).toBe(1);
    expect(titleRun.budget.consumed.toolCalls).toBe(1);
    expect(titleRun.budget.remaining.maxToolCalls).toBe(4);
    // Tool scopes never cross.
    expect(runtime.delegations.map((d) => d.toolAllowlist)).toEqual([
      ['read', 'web_search'],
      ['read', 'web_fetch'],
    ]);
    // Both handoffs store without colliding.
    appendEvidence(ws, zoningRun.handoff.proposals);
    appendEvidence(ws, titleRun.handoff.proposals);
    const state = readEvidenceStore(ws, TASK_ID);
    expect(state.assignments).toHaveLength(2);
    expect(state.sources).toHaveLength(1); // only the zoning scout proposed a source
  });

  it('one scout failing does not cancel or corrupt unrelated scouts', async () => {
    const ws = stakeholder();
    const runtime = new ScoutScriptedRuntime(ws, (request) =>
      request.role === 'document-scout'
        ? { error: 'scripted timeout after 30s' }
        : { text: findingsReply(request), toolCalls: 1 },
    );
    await runtime.start();
    const runs = await runCaseScouts(ws, runtime, [
      zoning(),
      title(),
      // A configuration that could never run: refused loudly, isolated.
      { ...zoning(), role: 'analyst' },
    ]);
    expect(completed(runs[0]!).status).toBe('completed');
    expect(runs[1]).toMatchObject({ status: 'delegation-failed' });
    if (runs[1]?.status !== 'delegation-failed') return;
    expect(runs[1].reason).toContain('scripted timeout');
    expect(runs[2]).toMatchObject({ status: 'failed' });
    if (runs[2]?.status !== 'failed') return;
    expect(runs[2].reason).toContain('case-scout');
    // The successful scout still published and still stores.
    const stored = appendEvidence(ws, completed(runs[0]!).handoff.proposals);
    expect(stored.repeated).toBe(false);
  });

  it('one malformed reply is rejected alone while a sibling completes', async () => {
    const ws = stakeholder();
    const runtime = new ScoutScriptedRuntime(ws, (request) =>
      request.role === 'document-scout'
        ? { text: 'not json at all' }
        : { text: findingsReply(request), toolCalls: 1 },
    );
    await runtime.start();
    const runs = await runCaseScouts(ws, runtime, [zoning(), title()]);
    expect(completed(runs[0]!).status).toBe('completed');
    expect(runs[1]).toMatchObject({ status: 'rejected' });
  });
});

/** A fresh stakeholder workspace (sponsor request, documents absent) per test. */
function stakeholder(): string {
  return stakeholderWorkspace(newRoot);
}

/** A scripted runtime that answers every delegation with a valid reply for its own assignment. */
function ScriptedFor(
  ws: string,
  options: CaseScoutRunOptions,
  usage: { toolCalls?: number } = {},
): ScoutScriptedRuntime {
  return new ScoutScriptedRuntime(ws, (request) => ({
    text: findingsReply(request, {
      scoutedBy: options.role,
      fieldIds: [...options.fieldIds],
      question: /restate it EXACTLY[^\n]*\n([^\n]+)\n/.exec(request.task)?.[1] ?? options.question,
    }),
    ...(usage.toolCalls !== undefined ? { toolCalls: usage.toolCalls } : {}),
  }));
}
