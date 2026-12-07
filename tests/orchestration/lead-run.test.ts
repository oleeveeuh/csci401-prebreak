/**
 * PB-066: the Lead loop driver over a scripted runtime. The runtime is a
 * hand-rolled fake: every launch returns a valid Research Packet for the
 * delegated field and counts launches, so the tests can prove a resumed run
 * does not relaunch finished fields. Nothing here spends anything.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  HarnessRunResult,
  HarnessRuntime,
  SubagentRequest,
  SubagentResult,
} from '../../src/harness/types.js';
import { HarnessRuntimeError, RunBudgetRefusal } from '../../src/harness/types.js';
import { documentRef, documentSourceId } from '../../src/schemas/document-research.js';
import { saveFieldCoverage } from '../../src/orchestration/field-coverage.js';
import {
  assertLeadOwnsCoverage,
  budgetLimitsFromAuthorization,
  LeadRunError,
  runLeadResearch,
  writeAttemptMarker,
  writeReceipt,
} from '../../src/orchestration/lead-run.js';
import {
  leadPacketId,
  realAgentDispatch,
  realAgentTask,
} from '../../src/orchestration/lead-dispatch.js';
import { ResolutionStatus } from '../../src/schemas/evidence.js';
import { readFieldReading } from '../../src/evidence/finding-rules.js';
import { LeadRunBudget } from '../../src/orchestration/lead-run-budget.js';
import { buildDocumentManifestFromDocuments } from '../../src/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import { readTaskContext } from '../../src/orchestration/task-artifacts.js';
import { readResearchResult } from '../../src/output/research-result.js';
import { parseClaimVerificationRecord } from '../../src/schemas/verification.js';
import {
  DENSITY_CALC_VERSION,
  LOT_AREA_CALC_VERSION,
} from '../../src/orchestration/standards-stage.js';
import {
  LEAD_ACREAGE_CALC_VERSION,
  LEAD_REDERIVER_NAME,
} from '../../src/orchestration/lead-derivations.js';
import type {
  PassageSupportRequest,
  PassageSupportReviewer,
} from '../../src/evidence/verify-claims.js';
import { readArtifactJson } from '../../src/orchestration/task-artifacts.js';
import { readFieldCoverage } from '../../src/orchestration/field-coverage.js';
import { retryField } from '../../src/orchestration/lead-retry.js';
import { readLeadPlan, saveLeadPlan } from '../../src/orchestration/lead-plan.js';
import { readEvidenceStore } from '../../src/evidence/store.js';

/** The saved result snapshot, read back through the export's own reader. */
function readSavedResult(ws: string, taskId: string, relativePath: string) {
  return readResearchResult(ws, taskId, relativePath);
}
import { tempRoots } from '../helpers/lead-fixtures.js';

const roots = tempRoots('pb066-');
afterEach(roots.cleanupRoots);

const ON = '2026-11-21';
const ZONING_NAME = 'land_use.base_zoning_name';
const APN = 'parcel.apn';
const NOTE_LINE = 'The parcel is zoned R-2 Medium Density Residential.';

/** A standard workspace: one pre-run document the packets can cite. */
function buildWorkspace(
  taskId: string,
  fieldIds: string[],
  lines: readonly string[] = [NOTE_LINE],
): { ws: string; bundle: string } {
  const bundle = roots.newRoot();
  writeFileSync(join(bundle, 'notes.md'), lines.join('\n'), 'utf8');
  const documents = [{ id: 'notes', name: 'zoning notes', path: 'notes.md' }];
  const built = buildDocumentManifestFromDocuments({ taskId, documents }, bundle);
  if (!built.ok) throw new Error(JSON.stringify(built));
  const ws = initializeStakeholderWorkspace(
    {
      version: 1,
      taskId,
      objective: 'PB-066 Lead driver test task',
      subject: {
        apn: '0123-456-789',
        address: '100 North Main Street, Example, CA 90000',
        jurisdiction: 'City of Example',
        county: 'Example County',
        state: 'CA',
      },
      projectContext: {},
      requestedFieldIds: fieldIds,
      existingFindings: [],
      documents,
    },
    built.manifest,
    roots.newRoot(),
  );
  if (!ws.ok) throw new Error(JSON.stringify(ws));
  return { ws: ws.workspacePath, bundle };
}

/** A packet for one field, citing the pre-run notes document by line. */
function packetFor(taskId: string, fieldId: string, attempt: number): unknown {
  const { manifest } = readTaskContext(
    // The workspace path is resolved by the caller below; this helper is
    // constructed per test with the workspace bound.
    currentWorkspace!,
    taskId,
  );
  const entry = manifest.entries[0]!;
  const ref = documentRef({ documentId: entry.documentId, sha256: entry.sha256! });
  return {
    packetVersion: 1,
    packetId: `packet-${fieldId}-${attempt}`,
    task: {
      // One assignment per field delegation (PB-066): the packet's task
      // identity is the task/field pair.
      taskId: `${taskId}:${fieldId}`,
      catalogRowId: fieldId,
      question: `Research ${fieldId}`,
      jurisdictions: ['City of Example'],
      assignedRole: 'zoning-scout',
      createdAt: ON,
    },
    catalogRowId: fieldId,
    value: NOTE_LINE,
    resolutionStatus: 'evidenced',
    proposedFacts: [
      {
        factId: `fact-${fieldId}-${attempt}`,
        value: NOTE_LINE,
        supportingPassage: NOTE_LINE,
        supportingLocator: `${ref};line:1`,
        sourceId: documentSourceId(taskId, entry.documentId),
        claimType: 'document-extract',
        derivation: 'direct-source-quotation',
      },
    ],
    sources: [
      {
        sourceId: documentSourceId(taskId, entry.documentId),
        citation: documentRef({ documentId: entry.documentId, sha256: entry.sha256! }),
        publisher: 'Stakeholder supplied document',
        authority: 'primary-document',
        retrievedOn: ON,
      },
    ],
    supportingPassages: [
      {
        factId: `fact-${fieldId}-${attempt}`,
        sourceId: documentSourceId(taskId, entry.documentId),
        passage: NOTE_LINE,
        locator: `${ref};line:1`,
      },
    ],
    conflicts: [],
    authoritiesSearched: [],
    openQuestions: [],
    limitations: { toolLimitations: [], inputLimitations: [] },
    usage: {
      toolCalls: 1,
      elapsedMs: 100,
      inputTokens: 100,
      outputTokens: 20,
      estimatedCostUsd: 0.0004,
    },
    producedAt: ON,
  };
}

let currentWorkspace: string | null = null;

/** A hand-rolled scripted runtime: one valid packet per launch, counted. */
function scriptedRuntime(
  taskId: string,
  options: { failFirst?: boolean; valueOverrides?: Record<string, string> } = {},
): {
  runtime: HarnessRuntime;
  launches: { role: string; tools: readonly string[]; task: string }[];
} {
  const launches: { role: string; tools: readonly string[]; task: string }[] = [];
  let calls = 0;
  const runtime: HarnessRuntime = {
    info: { packageName: 'scripted', packageVersion: '1', profile: 'test' },
    workspaceRoot: '/unused',
    async start() {},
    async close() {},
    configurePermissions() {},
    registerTool() {},
    get tools() {
      return [];
    },
    get denials() {
      return [];
    },
    async run(): Promise<HarnessRunResult> {
      throw new HarnessRuntimeError('not used', 'subagent-failed');
    },
    async callTool(): Promise<unknown> {
      throw new HarnessRuntimeError('not used', 'subagent-failed');
    },
    async launchSubagent(request: SubagentRequest): Promise<SubagentResult> {
      launches.push({ role: request.role, tools: request.toolAllowlist, task: request.task });
      calls += 1;
      if (options.failFirst === true && calls === 1) {
        throw new HarnessRuntimeError('scripted launch failure', 'subagent-failed');
      }
      const fieldId = request.task.match(/Field: (\S+)\./)?.[1] ?? 'unknown';
      const packet = packetFor(taskId, fieldId, 1) as {
        value?: string;
        proposedFacts: {
          factId: string;
          value: string;
          supportingPassage: string;
          supportingLocator: string | undefined;
          sourceId: string;
          claimType: string;
          derivation: string;
        }[];
        supportingPassages: {
          factId: string;
          sourceId: string;
          passage: string;
          locator: string | undefined;
        }[];
      };
      // An override adds a SECOND, disagreeing fact to the packet while the
      // packet still claims "evidenced": the deterministic builder must
      // compile that as conflicting, never crash the export (PB-066 review).
      const override = options.valueOverrides?.[fieldId];
      if (override !== undefined) {
        const primary = packet.proposedFacts[0]!;
        packet.proposedFacts.push({
          factId: `${primary.factId}-b`,
          value: override,
          supportingPassage: override,
          supportingLocator: primary.supportingLocator,
          sourceId: primary.sourceId,
          claimType: primary.claimType,
          derivation: primary.derivation,
        });
        packet.supportingPassages.push({
          factId: `${primary.factId}-b`,
          sourceId: primary.sourceId,
          passage: override,
          locator: primary.supportingLocator,
        });
      }
      return {
        finalText: JSON.stringify(packet),
        structured: undefined,
        sessionId: `session-${calls}`,
        childSessionIds: [],
        usage: {
          inputTokens: 100,
          outputTokens: 20,
          toolCalls: 1,
          elapsedMs: 50,
          estimatedCostUsd: 0.0004,
        },
      };
    },
  };
  return { runtime, launches };
}

const HEIGHT = 'standards.max_height';
const USES = 'standards.allowed_uses';
const TYPED_LINES = [
  NOTE_LINE,
  '35 feet',
  'Single-family dwelling',
  'Farmworker housing',
  'AE20',
  '1 DU/based upon zone designation, as in 1/20 or 1/640',
] as const;
const ZONING_CODE = 'land_use.base_zoning_code';
const MIN_LOT = 'standards.min_lot_area';

/**
 * A scripted runtime whose packet for each field carries the given value and
 * one fact per entry, each quoting its own line of the notes document.
 */
function typedRuntime(
  taskId: string,
  ws: string,
  byField: Record<
    string,
    | {
        value: string;
        status?: string;
        facts: {
          value: string;
          line: number;
          derivation?: string;
          normalizedValue?: { numeric: number; unit: string };
        }[];
      }
    | { status: string; notes: string[]; cite: boolean; documents?: string[] }
  >,
  lines: readonly string[] = TYPED_LINES,
): { runtime: HarnessRuntime; launches: string[] } {
  const launches: string[] = [];
  const { runtime: base } = scriptedRuntime(taskId);
  const runtime: HarnessRuntime = {
    ...base,
    get tools() {
      return base.tools;
    },
    get denials() {
      return base.denials;
    },
    async launchSubagent(request: SubagentRequest): Promise<SubagentResult> {
      const fieldId = request.task.match(/Field: (\S+)\./)?.[1] ?? 'unknown';
      launches.push(fieldId);
      const spec = byField[fieldId];
      if (spec === undefined)
        throw new HarnessRuntimeError(`no packet for ${fieldId}`, 'subagent-failed');
      const { manifest } = readTaskContext(ws, taskId);
      const entry = manifest.entries[0]!;
      const ref = documentRef({ documentId: entry.documentId, sha256: entry.sha256! });
      const sourceId = documentSourceId(taskId, entry.documentId);
      const packet = packetFor(taskId, fieldId, 1) as Record<string, unknown>;
      if ('notes' in spec) {
        // A packet that records a limitation: no value, no facts.
        delete packet['value'];
        packet['proposedFacts'] = [];
        packet['supportingPassages'] = [];
        packet['resolutionStatus'] = spec.status;
        packet['limitations'] = { toolLimitations: [], inputLimitations: spec.notes };
        if (!spec.cite) packet['sources'] = [];
        if (spec.documents !== undefined) {
          packet['openQuestions'] = [
            {
              questionId: `${fieldId}:q1`,
              subjectId: fieldId,
              question: `What is ${fieldId}?`,
              blocker: 'The answer is recorded only in a document the run does not have.',
              requestedDocuments: spec.documents,
              raisedAt: ON,
            },
          ];
        }
        return {
          finalText: JSON.stringify(packet),
          structured: undefined,
          sessionId: `typed-${launches.length}`,
          childSessionIds: [],
          usage: {
            inputTokens: 100,
            outputTokens: 20,
            toolCalls: 1,
            elapsedMs: 50,
            estimatedCostUsd: 0.0004,
          },
        };
      }
      const facts = spec.facts.map((fact, index) => ({
        factId: `fact-${fieldId}-${index}`,
        value: fact.value,
        ...(fact.normalizedValue !== undefined ? { normalizedValue: fact.normalizedValue } : {}),
        supportingPassage: lines[fact.line - 1]!,
        supportingLocator: `${ref};line:${fact.line}`,
        sourceId,
        claimType: 'document-extract',
        derivation: fact.derivation ?? 'direct-source-quotation',
      }));
      packet['value'] = spec.value;
      if (spec.status !== undefined) packet['resolutionStatus'] = spec.status;
      packet['proposedFacts'] = facts;
      packet['supportingPassages'] = facts.map((fact) => ({
        factId: fact.factId,
        sourceId,
        passage: fact.supportingPassage,
        locator: fact.supportingLocator,
      }));
      return {
        finalText: JSON.stringify(packet),
        structured: undefined,
        sessionId: `typed-${launches.length}`,
        childSessionIds: [],
        usage: {
          inputTokens: 100,
          outputTokens: 20,
          toolCalls: 1,
          elapsedMs: 50,
          estimatedCostUsd: 0.0004,
        },
      };
    },
  };
  return { runtime, launches };
}

const reviewer = {
  name: 'stub-reviewer',
  version: '1',
  reviewSupport: () => ({ outcome: 'supports' as const, rationale: 'stub' }),
};

const AUTHORIZATION = { ceilingUsd: 25, maxRequests: 100, authorizedBy: 'test', date: ON };
const { limits: LIMITS, maxRequests: UNLIMITED_REQUESTS } = budgetLimitsFromAuthorization(
  AUTHORIZATION,
  30 * 60_000,
);

describe('PB-066: the Lead loop driver', () => {
  it('drives a request from start to a saved research result through the Lead', async () => {
    const taskId = 'pb066-full';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING_NAME, APN]);
    currentWorkspace = ws;
    const { runtime, launches } = scriptedRuntime(taskId);
    const result = await runLeadResearch(ws, {
      runtime,
      taskId,
      inputBundleRoot: bundle,
      budgetLimits: LIMITS,
      maxRequests: UNLIMITED_REQUESTS,
      dispatch: realAgentDispatch,
      supportReviewer: reviewer,
      verifiedOn: ON,
    });
    expect(result.outcome).toBe('finished');
    expect(result.coverage.completed).toBe(2);
    // A saved research result exists, compiled from the ingested packets.
    expect(result.researchResultPath).toMatch(/^output\/research-result-/);
    // Verification ran and its record is on disk.
    expect(result.verificationPath).toMatch(/^verification\/claim-/);
    // The real agents ran: per-domain prompts and real tools, one launch
    // per field (two fields, two launches).
    expect(launches).toHaveLength(2);
    const byRole = Object.fromEntries(launches.map((l) => [l.role, l]));
    expect(byRole['zoning-scout']?.tools).toEqual(['read', 'web_search', 'web_fetch']);
    expect(byRole['document-scout']?.tools).toEqual(['read', 'web_search', 'web_fetch']);
    expect(byRole['zoning-scout']?.task).toContain('land_use.base_zoning_name');
    // The prompts are the real agents', not the demonstration placeholder.
    expect(launches.every((l) => !l.task.includes('demonstration'))).toBe(true);
  });

  it('resumes a budget-exhausted run without relaunching finished fields', async () => {
    const taskId = 'pb066-resume';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING_NAME, APN]);
    currentWorkspace = ws;
    const first = scriptedRuntime(taskId);
    // A ceiling the first delegation's measured usage crosses, so the run
    // stops (budget-exhausted) after one finished field.
    // An authorization paying for ONE request stops the run deterministically
    // after one launch (the budget's request dimension, PB-066 review).
    const stopped = await runLeadResearch(ws, {
      runtime: first.runtime,
      taskId,
      inputBundleRoot: bundle,
      budgetLimits: LIMITS,
      maxRequests: 1,
      dispatch: realAgentDispatch,
      supportReviewer: reviewer,
      verifiedOn: ON,
    });
    expect(stopped.outcome).toBe('budget-exhausted');
    // Code review fix: the request cap's stop also saves what compiled.
    expect(stopped.researchResultPath).toMatch(/^output\/research-result-/);
    const partial = readSavedResult(ws, taskId, stopped.researchResultPath!);
    expect(partial.attemptedFieldIds).toEqual([ZONING_NAME]);
    expect(partial.remainingFieldIds).toEqual([APN]);
    const launchesAfterStop = first.launches.length;
    expect(launchesAfterStop).toBeGreaterThanOrEqual(1);

    // The resumed run continues the SAME budget state from the plan and
    // never relaunches a field the first run already finished.
    const second = scriptedRuntime(taskId);
    const resumed = await runLeadResearch(ws, {
      runtime: second.runtime,
      taskId,
      inputBundleRoot: bundle,
      budgetLimits: LIMITS,
      maxRequests: UNLIMITED_REQUESTS,
      dispatch: realAgentDispatch,
      supportReviewer: reviewer,
      verifiedOn: ON,
    });
    expect(resumed.outcome).toBe('finished');
    expect(resumed.researchResultPath).toBeDefined();
    // Each field is launched exactly once across both runs: the finished
    // field was not relaunched, and the field the first run's cap stopped
    // before was researched by the resumed run (review fix: it used to be
    // dropped, and the run still reported finished).
    const fieldOf = (launch: { task: string }) => launch.task.match(/Field: (\S+)\./)?.[1];
    expect(first.launches.map(fieldOf)).toEqual([ZONING_NAME]);
    expect(second.launches.map(fieldOf)).toEqual([APN]);
    expect(resumed.reopenedFieldIds).toEqual([APN]);
    expect(resumed.coverage).toMatchObject({ completed: 2, remaining: 0 });
  });

  it('review fix: a resumed run researches again a field whose finding did not compile', async () => {
    const taskId = 'review-resume-uncompiled';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING_NAME, HEIGHT], TYPED_LINES);
    currentWorkspace = ws;
    const run = (runtime: HarnessRuntime) =>
      runLeadResearch(ws, {
        runtime,
        taskId,
        inputBundleRoot: bundle,
        budgetLimits: LIMITS,
        maxRequests: UNLIMITED_REQUESTS,
        dispatch: realAgentDispatch,
        supportReviewer: reviewer,
        verifiedOn: ON,
      });
    // The first height reading has no unit, so it cannot be typed.
    const first = typedRuntime(taskId, ws, {
      [ZONING_NAME]: { value: NOTE_LINE, facts: [{ value: NOTE_LINE, line: 1 }] },
      [HEIGHT]: { value: '35', facts: [{ value: '35', line: 2 }] },
    });
    const one = await run(first.runtime);
    expect(one.outcome).toBe('finished');
    expect(one.compilationLimitations?.[0]).toContain(`${HEIGHT}: the packet's value "35"`);
    // The resumed run relaunches only the uncompiled field, which now compiles.
    const second = typedRuntime(taskId, ws, {
      [HEIGHT]: { value: '35 feet', facts: [{ value: '35 feet', line: 2 }] },
    });
    const renamed: HarnessRuntime = {
      ...second.runtime,
      get tools() {
        return second.runtime.tools;
      },
      get denials() {
        return second.runtime.denials;
      },
      async launchSubagent(request: SubagentRequest) {
        const reply = await second.runtime.launchSubagent(request);
        return {
          ...reply,
          finalText: reply.finalText
            .replace(/packet-standards/g, 'packet2-standards')
            .replace(/fact-standards/g, 'fact2-standards'),
        };
      },
    };
    const two = await run(renamed);
    expect(second.launches).toEqual([HEIGHT]);
    expect(two.reopenedFieldIds).toEqual([HEIGHT]);
    expect(two.outcome).toBe('finished');
    expect(two.compilationLimitations ?? []).toEqual([]);
    const saved = readSavedResult(ws, taskId, two.researchResultPath!);
    const facts = Object.fromEntries(
      saved.dossierPatches.flatMap((patch) => patch.facts).map((fact) => [fact.fieldId, fact]),
    );
    expect(facts[HEIGHT]).toMatchObject({ value: { kind: 'number', value: 35 } });
    expect(facts[ZONING_NAME]).toMatchObject({ value: { kind: 'text', value: NOTE_LINE } });
  });

  it('review fix: an uncompiled field with no attempts left is not reopened', async () => {
    const taskId = 'review-resume-uncompiled-spent';
    const { ws, bundle } = buildWorkspace(taskId, [HEIGHT], TYPED_LINES);
    currentWorkspace = ws;
    const options = {
      taskId,
      inputBundleRoot: bundle,
      budgetLimits: LIMITS,
      maxRequests: UNLIMITED_REQUESTS,
      dispatch: realAgentDispatch,
      supportReviewer: reviewer,
      verifiedOn: ON,
    };
    const first = typedRuntime(taskId, ws, {
      [HEIGHT]: { value: '35', facts: [{ value: '35', line: 2 }] },
    });
    const one = await runLeadResearch(ws, { ...options, runtime: first.runtime });
    expect(one.compilationLimitations?.[0]).toContain(HEIGHT);
    // The field has used every attempt it was allowed.
    const plan = readLeadPlan(ws)!;
    saveLeadPlan(ws, { ...plan, maxAttemptsPerField: plan.steps[0]!.attempts });
    const second = typedRuntime(taskId, ws, {
      [HEIGHT]: { value: '35 feet', facts: [{ value: '35 feet', line: 2 }] },
    });
    const two = await runLeadResearch(ws, { ...options, runtime: second.runtime });
    expect(second.launches).toEqual([]);
    expect(two.reopenedFieldIds).toBeUndefined();
  });

  it('review fix: a field dropped after its last attempt is not reopened', async () => {
    const taskId = 'review-resume-dropped';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING_NAME]);
    currentWorkspace = ws;
    const failing: HarnessRuntime = {
      ...scriptedRuntime(taskId).runtime,
      tools: [],
      denials: [],
      async launchSubagent() {
        throw new HarnessRuntimeError('the agent failed', 'subagent-failed');
      },
    } as HarnessRuntime;
    const options = {
      taskId,
      inputBundleRoot: bundle,
      budgetLimits: LIMITS,
      maxRequests: UNLIMITED_REQUESTS,
      dispatch: realAgentDispatch,
      supportReviewer: reviewer,
      verifiedOn: ON,
    };
    await runLeadResearch(ws, { ...options, runtime: failing });
    expect(readFieldCoverage(ws).records[0]!.state).toBe('remaining');
    const again = scriptedRuntime(taskId);
    const resumed = await runLeadResearch(ws, { ...options, runtime: again.runtime });
    expect(again.launches).toEqual([]);
    expect(resumed.reopenedFieldIds).toBeUndefined();
  });

  it('stops on the first launch whose API key is refused', async () => {
    const taskId = 'key-refused';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING_NAME, APN]);
    currentWorkspace = ws;
    let launches = 0;
    const refusing: HarnessRuntime = {
      ...scriptedRuntime(taskId).runtime,
      tools: [],
      denials: [],
      async launchSubagent() {
        launches += 1;
        throw new HarnessRuntimeError(
          'Claude rejected the API key (HTTP 401)',
          'credential-missing',
        );
      },
    } as HarnessRuntime;
    await expect(
      runLeadResearch(ws, {
        taskId,
        inputBundleRoot: bundle,
        budgetLimits: LIMITS,
        maxRequests: UNLIMITED_REQUESTS,
        dispatch: realAgentDispatch,
        supportReviewer: reviewer,
        verifiedOn: ON,
        runtime: refusing,
      }),
    ).rejects.toMatchObject({ code: 'configuration' });
    expect(launches).toBe(1);
    expect(readLeadPlan(ws)!.steps.every((step) => step.attempts === 0)).toBe(true);
  });

  it('code review fix: a finished run does not blame the budget for a field it failed', async () => {
    const taskId = 'review-finished-not-budget';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING_NAME, APN]);
    currentWorkspace = ws;
    const { runtime: base } = scriptedRuntime(taskId);
    const runtime: HarnessRuntime = {
      ...base,
      get tools() {
        return base.tools;
      },
      get denials() {
        return base.denials;
      },
      async launchSubagent(request: SubagentRequest): Promise<SubagentResult> {
        if (request.task.includes(`Field: ${APN}.`)) {
          throw new HarnessRuntimeError('the agent failed', 'subagent-failed');
        }
        return base.launchSubagent(request);
      },
    };
    const result = await runLeadResearch(ws, {
      runtime,
      taskId,
      inputBundleRoot: bundle,
      budgetLimits: LIMITS,
      maxRequests: UNLIMITED_REQUESTS,
      dispatch: realAgentDispatch,
      supportReviewer: reviewer,
      verifiedOn: ON,
    });
    expect(result.outcome).toBe('finished');
    const saved = readSavedResult(ws, taskId, result.researchResultPath!);
    expect(saved.remainingFieldIds).toEqual([APN]);
    expect(saved.summary).toContain(`${APN}: the run did not complete this field.`);
    expect(saved.summary).not.toContain('the run budget ran out');
  });

  it('stops before any launch when the signal is already aborted, and resumes', async () => {
    const taskId = 'pb066-interrupt';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING_NAME]);
    currentWorkspace = ws;
    const controller = new AbortController();
    controller.abort();
    const { runtime, launches } = scriptedRuntime(taskId);
    const interrupted = await runLeadResearch(ws, {
      runtime,
      taskId,
      inputBundleRoot: bundle,
      budgetLimits: LIMITS,
      maxRequests: UNLIMITED_REQUESTS,
      dispatch: realAgentDispatch,
      supportReviewer: reviewer,
      verifiedOn: ON,
      signal: controller.signal,
    });
    expect(interrupted.outcome).toBe('interrupted');
    expect(interrupted.steps).toBe(0);
    expect(launches).toHaveLength(0);
    // The resumed run completes the field.
    const resumed = await runLeadResearch(ws, {
      runtime,
      taskId,
      inputBundleRoot: bundle,
      budgetLimits: LIMITS,
      maxRequests: UNLIMITED_REQUESTS,
      dispatch: realAgentDispatch,
      supportReviewer: reviewer,
      verifiedOn: ON,
    });
    expect(resumed.outcome).toBe('finished');
    expect(resumed.researchResultPath).toBeDefined();
  });

  it('declares an evidenced packet whose evidence disagrees as a limitation, not a crash', async () => {
    // A packet claims "evidenced" while its own facts carry a second,
    // different value: the export would refuse that finding, so the
    // deterministic builder declares the disagreement as a limitation and
    // saves the result for the fields that do compile (PB-066 review).
    const taskId = 'pb066-conflicting';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING_NAME, APN]);
    currentWorkspace = ws;
    const { runtime } = scriptedRuntime(taskId, {
      valueOverrides: { [ZONING_NAME]: 'A different recorded value.' },
    });
    const result = await runLeadResearch(ws, {
      runtime,
      taskId,
      inputBundleRoot: bundle,
      budgetLimits: LIMITS,
      maxRequests: UNLIMITED_REQUESTS,
      dispatch: realAgentDispatch,
      supportReviewer: reviewer,
      verifiedOn: ON,
    });
    expect(result.outcome).toBe('finished');
    // PB-070: the result saves what compiled. The disagreeing field is
    // remaining, and its reason is on the result object and in the result.
    expect(result.compilationLimitations).toHaveLength(1);
    // The second fact quotes its whole passage, so it is context, not a
    // second value; but context must still state the packet's value.
    expect(result.compilationLimitations![0]).toContain(
      `the quoted evidence "A different recorded value." does not state the packet's value`,
    );
    expect(result.coverage).toMatchObject({ completed: 1, remaining: 1 });
    const saved = readSavedResult(ws, taskId, result.researchResultPath!);
    expect(saved.attemptedFieldIds).toEqual([APN]);
    expect(saved.remainingFieldIds).toEqual([ZONING_NAME]);
    expect(saved.summary).toContain(
      `${ZONING_NAME}: the quoted evidence "A different recorded value." does not state the packet's value`,
    );
  });

  it('PB-070: saves a result holding a text, a number, and a list field, typed in code', async () => {
    const taskId = 'pb070-typed';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING_NAME, HEIGHT, USES], TYPED_LINES);
    currentWorkspace = ws;
    const { runtime, launches } = typedRuntime(taskId, ws, {
      [ZONING_NAME]: { value: NOTE_LINE, facts: [{ value: NOTE_LINE, line: 1 }] },
      // The model says "35 feet"; code types it as the number 35.
      [HEIGHT]: { value: '35 feet', facts: [{ value: '35 feet', line: 2 }] },
      // A list arrives as a JSON array, one fact per item where it was read.
      [USES]: {
        value: JSON.stringify(['Single-family dwelling', 'Farmworker housing']),
        facts: [
          { value: 'Single-family dwelling', line: 3 },
          { value: 'Farmworker housing', line: 4 },
        ],
      },
    });
    const result = await runLeadResearch(ws, {
      runtime,
      taskId,
      inputBundleRoot: bundle,
      budgetLimits: LIMITS,
      maxRequests: UNLIMITED_REQUESTS,
      dispatch: realAgentDispatch,
      supportReviewer: reviewer,
      verifiedOn: ON,
    });
    expect(launches).toHaveLength(3);
    expect(result.outcome).toBe('finished');
    expect(result.compilationLimitations).toBeUndefined();
    expect(result.coverage).toMatchObject({ completed: 3, remaining: 0 });
    const saved = readSavedResult(ws, taskId, result.researchResultPath!);
    expect(saved.attemptedFieldIds).toEqual([ZONING_NAME, HEIGHT, USES]);
    expect(saved.remainingFieldIds).toEqual([]);
    const facts = Object.fromEntries(
      saved.dossierPatches.flatMap((patch) => patch.facts).map((fact) => [fact.fieldId, fact]),
    );
    expect(facts[ZONING_NAME]).toMatchObject({
      status: 'evidenced',
      value: { kind: 'text', value: NOTE_LINE },
    });
    expect(facts[HEIGHT]).toMatchObject({
      status: 'evidenced',
      value: { kind: 'number', value: 35 },
    });
    expect(facts[USES]).toMatchObject({
      status: 'evidenced',
      value: { kind: 'list', value: ['Single-family dwelling', 'Farmworker housing'] },
    });
  });

  it('saves an honest status as a finding, and keeps a status missing what the output needs remaining', async () => {
    const taskId = 'lead-status-findings';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING_NAME, HEIGHT, USES, APN], TYPED_LINES);
    currentWorkspace = ws;
    const { runtime } = typedRuntime(taskId, ws, {
      [ZONING_NAME]: { value: NOTE_LINE, facts: [{ value: NOTE_LINE, line: 1 }] },
      [HEIGHT]: {
        status: 'not-found',
        notes: ['The zoning ordinance chapter fetched gives no height limit for this zone.'],
        cite: true,
      },
      [USES]: {
        status: 'requires-document',
        notes: ['The use table is in the full ordinance, which was not readable.'],
        cite: false,
        documents: ['zoning ordinance use table'],
      },
      // requires-document naming no document cannot say what to supply.
      [APN]: {
        status: 'requires-document',
        notes: ['The assessor page was not reached.'],
        cite: false,
        documents: [],
      },
    });
    const result = await runLeadResearch(ws, {
      runtime,
      taskId,
      inputBundleRoot: bundle,
      budgetLimits: LIMITS,
      maxRequests: UNLIMITED_REQUESTS,
      dispatch: realAgentDispatch,
      supportReviewer: reviewer,
      verifiedOn: ON,
    });
    expect(result.outcome).toBe('finished');
    const saved = readSavedResult(ws, taskId, result.researchResultPath!);
    expect(saved.attemptedFieldIds).toEqual([ZONING_NAME, HEIGHT, USES]);
    expect(saved.remainingFieldIds).toEqual([APN]);
    const facts = Object.fromEntries(
      saved.dossierPatches.flatMap((patch) => patch.facts).map((fact) => [fact.fieldId, fact]),
    );
    expect(facts[HEIGHT]).toMatchObject({
      status: 'not-found',
      searchNotes: 'The zoning ordinance chapter fetched gives no height limit for this zone.',
    });
    expect((facts[HEIGHT] as { sourceIds: string[] }).sourceIds).toHaveLength(1);
    expect(facts[USES]).toMatchObject({
      status: 'requires-document',
      documentTypes: ['zoning ordinance use table'],
      reason: 'The answer is recorded only in a document the run does not have.',
      sourceIds: [],
    });
    expect(facts[HEIGHT]).not.toHaveProperty('value');
    expect(result.compilationLimitations).toEqual([
      expect.stringMatching(new RegExp(`^${APN}: the packet's requires-document status lacks`)),
    ]);
    expect(saved.summary).toContain('2 field(s) carry an explicit status the specialist recorded');
  });

  it('PB-070: a value code cannot type stays remaining with its reason; the others still save', async () => {
    const taskId = 'pb070-untyped';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING_NAME, HEIGHT, USES], TYPED_LINES);
    currentWorkspace = ws;
    const { runtime } = typedRuntime(taskId, ws, {
      [ZONING_NAME]: { value: NOTE_LINE, facts: [{ value: NOTE_LINE, line: 1 }] },
      // No number in the reading: the model's word alone never becomes a value.
      [HEIGHT]: { value: 'about two stories', facts: [{ value: '35 feet', line: 2 }] },
      // A sentence is not a list.
      [USES]: {
        value: 'Single-family dwellings and farmworker housing',
        facts: [{ value: 'Single-family dwelling', line: 3 }],
      },
    });
    const result = await runLeadResearch(ws, {
      runtime,
      taskId,
      inputBundleRoot: bundle,
      budgetLimits: LIMITS,
      maxRequests: UNLIMITED_REQUESTS,
      dispatch: realAgentDispatch,
      supportReviewer: reviewer,
      verifiedOn: ON,
    });
    expect(result.outcome).toBe('finished');
    expect(result.compilationLimitations).toEqual([
      expect.stringMatching(
        new RegExp(`^${HEIGHT}: the packet's value "about two stories" could not be typed`),
      ),
      `${USES}: the packet's value "Single-family dwellings and farmworker housing" could not be typed: the reading is not a JSON list of values`,
    ]);
    // Coverage agrees with the result: the two fields are remaining, not
    // completed, so a resumed run can research them again.
    const records = Object.fromEntries(readFieldCoverage(ws).records.map((r) => [r.fieldId, r]));
    expect(records[HEIGHT]).toMatchObject({ state: 'remaining' });
    expect(records[USES]).toMatchObject({ state: 'remaining' });
    expect(records[HEIGHT]!.findingStatus).toBeUndefined();
    const saved = readSavedResult(ws, taskId, result.researchResultPath!);
    expect(saved.attemptedFieldIds).toEqual([ZONING_NAME]);
    expect(saved.remainingFieldIds).toEqual([HEIGHT, USES]);
    expect(saved.summary).toContain(
      `${HEIGHT}: the packet's value "about two stories" could not be typed`,
    );
    expect(saved.summary).toContain(`${USES}: the packet's value`);
  });

  it('PB-070: types a zone-dependent standard from the zone code the run found', async () => {
    const run = async (fieldIds: string[], taskId: string) => {
      const { ws, bundle } = buildWorkspace(taskId, fieldIds, TYPED_LINES);
      currentWorkspace = ws;
      const template = TYPED_LINES[5];
      const { runtime } = typedRuntime(taskId, ws, {
        [ZONING_CODE]: { value: 'AE20', facts: [{ value: 'AE20', line: 5 }] },
        // Table 2-3 gives a template, not a number: only the zone code types it.
        [MIN_LOT]: { value: template, facts: [{ value: template, line: 6 }] },
      });
      const result = await runLeadResearch(ws, {
        runtime,
        taskId,
        inputBundleRoot: bundle,
        budgetLimits: LIMITS,
        maxRequests: UNLIMITED_REQUESTS,
        dispatch: realAgentDispatch,
        supportReviewer: reviewer,
        verifiedOn: ON,
      });
      return { ws, result };
    };
    const withCode = await run([ZONING_CODE, MIN_LOT], 'pb070-zone');
    expect(withCode.result.compilationLimitations).toBeUndefined();
    const saved = readSavedResult(withCode.ws, 'pb070-zone', withCode.result.researchResultPath!);
    const fact = saved.dossierPatches.flatMap((p) => p.facts).find((f) => f.fieldId === MIN_LOT);
    expect(fact).toMatchObject({ status: 'evidenced', value: { kind: 'number', value: 20 } });

    // Without a zone code in the run, the same reading cannot be typed.
    const without = await run([MIN_LOT], 'pb070-no-zone');
    expect(without.result.compilationLimitations).toEqual([
      expect.stringContaining(`${MIN_LOT}: the packet's value`),
      'no packet compiled into a finding; no research result was saved',
    ]);
    expect(without.result.compilationLimitations![0]).toContain('missing-zone-code');
    expect(without.result.researchResultPath).toBeUndefined();
  });

  it('PB-070: refuses a number whose evidence types to a different value', async () => {
    const taskId = 'pb070-mismatch';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING_NAME, HEIGHT], TYPED_LINES);
    currentWorkspace = ws;
    const { runtime } = typedRuntime(taskId, ws, {
      [ZONING_NAME]: { value: NOTE_LINE, facts: [{ value: NOTE_LINE, line: 1 }] },
      [HEIGHT]: { value: '40 feet', facts: [{ value: '35 feet', line: 2 }] },
    });
    const result = await runLeadResearch(ws, {
      runtime,
      taskId,
      inputBundleRoot: bundle,
      budgetLimits: LIMITS,
      maxRequests: UNLIMITED_REQUESTS,
      dispatch: realAgentDispatch,
      supportReviewer: reviewer,
      verifiedOn: ON,
    });
    expect(result.compilationLimitations).toEqual([
      `${HEIGHT}: the evidence reads as 35 but the packet's value reads as 40`,
    ]);
    const saved = readSavedResult(ws, taskId, result.researchResultPath!);
    expect(saved.remainingFieldIds).toEqual([HEIGHT]);
  });

  it('PB-070: refuses a list whose evidence holds an item the list does not', async () => {
    const taskId = 'pb070-stray';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING_NAME, USES], TYPED_LINES);
    currentWorkspace = ws;
    const { runtime } = typedRuntime(taskId, ws, {
      [ZONING_NAME]: { value: NOTE_LINE, facts: [{ value: NOTE_LINE, line: 1 }] },
      [USES]: {
        value: JSON.stringify(['Single-family dwelling']),
        facts: [
          { value: 'Single-family dwelling', line: 3 },
          { value: 'Farmworker housing', line: 4 },
        ],
      },
    });
    const result = await runLeadResearch(ws, {
      runtime,
      taskId,
      inputBundleRoot: bundle,
      budgetLimits: LIMITS,
      maxRequests: UNLIMITED_REQUESTS,
      dispatch: realAgentDispatch,
      supportReviewer: reviewer,
      verifiedOn: ON,
    });
    expect(result.compilationLimitations).toEqual([
      `${USES}: the evidence value "Farmworker housing" is not an item of the packet's list`,
    ]);
  });

  it('PB-071: stops as budget-exhausted when the run cannot pay for a launch, without retrying it', async () => {
    const taskId = 'pb071-budget-refusal';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING_NAME, APN]);
    currentWorkspace = ws;
    const { runtime: base } = scriptedRuntime(taskId);
    const launched: string[] = [];
    const runtime: HarnessRuntime = {
      ...base,
      get tools() {
        return base.tools;
      },
      get denials() {
        return base.denials;
      },
      async launchSubagent(request: SubagentRequest): Promise<SubagentResult> {
        const fieldId = request.task.match(/Field: (\S+)\./)?.[1] ?? 'unknown';
        launched.push(fieldId);
        // The second field's launch does not fit what the run has left.
        if (launched.length > 1) {
          throw new RunBudgetRefusal(
            'Claude request exceeds the remaining run budget (PB-014); nothing was sent',
          );
        }
        return base.launchSubagent(request);
      },
    };
    const result = await runLeadResearch(ws, {
      runtime,
      taskId,
      inputBundleRoot: bundle,
      budgetLimits: LIMITS,
      maxRequests: UNLIMITED_REQUESTS,
      dispatch: realAgentDispatch,
      supportReviewer: reviewer,
      verifiedOn: ON,
    });
    // Before PB-071 the refused field was retried with the next role, then
    // dropped, and the run reported "finished".
    expect(result.outcome).toBe('budget-exhausted');
    expect(launched).toHaveLength(2);
    expect(result.coverage).toMatchObject({ completed: 1, remaining: 1 });
    // Code review fix: the field that finished before the budget ran out is
    // saved as a typed result, and the refused field is reported remaining
    // with the budget as its reason (it used to be lost: no result at all).
    expect(result.researchResultPath).toMatch(/^output\/research-result-/);
    const partial = readSavedResult(ws, taskId, result.researchResultPath!);
    expect(partial.dossierPatches.flatMap((patch) => patch.facts).map((f) => f.fieldId)).toEqual([
      ZONING_NAME,
    ]);
    expect(partial.attemptedFieldIds).toEqual([ZONING_NAME]);
    expect(partial.remainingFieldIds).toEqual([APN]);
    expect(partial.summary).toContain(
      `${APN}: the run budget ran out before this field was completed.`,
    );
    // Nothing was sent for the refused launch, so its attempt is undone (the
    // stop drops the open step; a resumed run reopens it, attempts left).
    const refused = readLeadPlan(ws)!.steps.find((step) => step.fieldId === APN)!;
    expect(refused).toMatchObject({ status: 'dropped', attempts: 0 });
    const history = readLeadPlan(ws)!.history.flatMap((entry) => entry.changes);
    expect(history).toContain(
      `${APN}: the run budget cannot pay for the launch; the attempt is undone`,
    );

    // Resumed with room in the budget, the stopped field is researched.
    const again = scriptedRuntime(taskId);
    const resumed = await runLeadResearch(ws, {
      runtime: again.runtime,
      taskId,
      inputBundleRoot: bundle,
      budgetLimits: LIMITS,
      maxRequests: UNLIMITED_REQUESTS,
      dispatch: realAgentDispatch,
      supportReviewer: reviewer,
      verifiedOn: ON,
    });
    expect(resumed.reopenedFieldIds).toEqual([APN]);
    expect(again.launches.map((launch) => launch.task.match(/Field: (\S+)\./)?.[1])).toEqual([APN]);
    expect(resumed.outcome).toBe('finished');
  });

  it('review fix: a refusal partway through a launch keeps the attempt it paid for', async () => {
    const taskId = 'review-midlaunch-refusal';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING_NAME]);
    currentWorkspace = ws;
    const { runtime: base } = scriptedRuntime(taskId);
    const runtime: HarnessRuntime = {
      ...base,
      get tools() {
        return base.tools;
      },
      get denials() {
        return base.denials;
      },
      async launchSubagent(): Promise<SubagentResult> {
        // Two turns were sent and paid for; the third did not fit.
        throw new RunBudgetRefusal(
          'Claude request exceeds the remaining run budget (PB-014); nothing was sent; 2 earlier turns were already sent in this launch',
          'claude-session',
          {
            inputTokens: 14_000,
            outputTokens: 1_000,
            toolCalls: 4,
            elapsedMs: 20,
            estimatedCostUsd: 4,
          },
        );
      },
    };
    const result = await runLeadResearch(ws, {
      runtime,
      taskId,
      inputBundleRoot: bundle,
      budgetLimits: LIMITS,
      maxRequests: UNLIMITED_REQUESTS,
      dispatch: realAgentDispatch,
      supportReviewer: reviewer,
      verifiedOn: ON,
    });
    expect(result.outcome).toBe('budget-exhausted');
    const step = readLeadPlan(ws)!.steps.find((entry) => entry.fieldId === ZONING_NAME)!;
    expect(step.attempts).toBe(1);
    const history = readLeadPlan(ws)!.history.flatMap((entry) => entry.changes);
    expect(history.join('\n')).toContain(
      `${ZONING_NAME}: the run budget ran out partway through the launch; the attempt counts`,
    );
    // Nothing compiled before the budget ran out, so no result is saved, and
    // the run says so (code review fix: a budget stop compiles too).
    expect(result.researchResultPath).toBeUndefined();
    expect(result.compilationLimitations).toEqual([
      'no packet compiled into a finding; no research result was saved',
    ]);
  });

  it('PB-073: verifies a number as its typed value, reviews a whole-passage quotation, and checks a list per item', async () => {
    const taskId = 'pb073-typed-verification';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING_NAME, HEIGHT, USES], TYPED_LINES);
    currentWorkspace = ws;
    const { runtime } = typedRuntime(taskId, ws, {
      // A quotation whose value is the whole passage (direct-source-quotation).
      [ZONING_NAME]: { value: NOTE_LINE, facts: [{ value: NOTE_LINE, line: 1 }] },
      [HEIGHT]: { value: '35 feet', facts: [{ value: '35 feet', line: 2 }] },
      [USES]: {
        value: JSON.stringify(['Single-family dwelling', 'Farmworker housing']),
        facts: [
          { value: 'Single-family dwelling', line: 3 },
          { value: 'Farmworker housing', line: 4 },
        ],
      },
    });
    const reviewed: PassageSupportRequest[] = [];
    const recording = {
      name: 'recording-reviewer',
      version: '1',
      reviewSupport: (request: PassageSupportRequest) => {
        reviewed.push(request);
        return { outcome: 'supports' as const, rationale: 'stub' };
      },
    };
    const result = await runLeadResearch(ws, {
      runtime,
      taskId,
      inputBundleRoot: bundle,
      budgetLimits: LIMITS,
      maxRequests: UNLIMITED_REQUESTS,
      dispatch: realAgentDispatch,
      supportReviewer: recording,
      verifiedOn: ON,
    });
    expect(result.outcome).toBe('finished');
    expect(result.finalVerificationReviewed).toBe(true);

    // The record parses. The number and the quotation verify.
    const record = parseClaimVerificationRecord(
      readArtifactJson(ws, result.verificationPath!) as unknown,
    );
    const subject = (fieldId: string) => record.subjects.find((s) => s.subjectId === fieldId)!;
    // The re-deriver for values computed in code is injected, as in the evaluation run.
    expect(record.rederiver).toEqual({
      name: LEAD_REDERIVER_NAME,
      version: `${DENSITY_CALC_VERSION}+${LOT_AREA_CALC_VERSION}+${LEAD_ACREAGE_CALC_VERSION}`,
    });
    expect(record.recordReader).toBeUndefined();
    expect(subject(ZONING_NAME).verdict).toBe('verified');
    expect(subject(HEIGHT).verdict).toBe('verified');
    // Every list item verifies on its own line, and so does the field: each
    // item of the packet's JSON list is anchored in its own reviewed fact.
    const uses = subject(USES);
    expect(uses.candidates.map((c) => c.verdict)).toEqual(['verified', 'verified']);
    expect(uses.verdict).toBe('verified');
    expect(uses.checks.find((c) => c.checkId.endsWith('value-anchor'))).toMatchObject({
      passed: true,
    });

    const byField = (fieldId: string) => reviewed.filter((r) => r.fieldId === fieldId);
    // The number is checked as the number 35, and the reviewer is shown that value.
    expect(byField(HEIGHT)).toEqual([
      expect.objectContaining({ passage: '35 feet', typedValue: { kind: 'number', value: 35 } }),
    ]);
    // The whole-passage quotation has a typed value, so it is reviewed, not set aside.
    expect(byField(ZONING_NAME)).toEqual([
      expect.objectContaining({
        passage: NOTE_LINE,
        proposedValue: NOTE_LINE,
        typedValue: { kind: 'text', value: NOTE_LINE },
      }),
    ]);
    // Each list item is reviewed on its own line, as a one-item list.
    expect(
      byField(USES)
        .map((r) => [r.passage, r.typedValue])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ).toEqual([
      ['Farmworker housing', { kind: 'list', value: ['Farmworker housing'] }],
      ['Single-family dwelling', { kind: 'list', value: ['Single-family dwelling'] }],
    ]);
  });

  it('PB-073 follow-up: a list verifies only when every item is carried by a fact that verified', async () => {
    const run = async (
      taskId: string,
      items: string[],
      rejects: string | undefined,
    ): Promise<ReturnType<typeof parseClaimVerificationRecord>['subjects'][number]> => {
      const { ws, bundle } = buildWorkspace(taskId, [USES], TYPED_LINES);
      currentWorkspace = ws;
      const { runtime } = typedRuntime(taskId, ws, {
        [USES]: {
          value: JSON.stringify(items),
          facts: [
            { value: 'Single-family dwelling', line: 3 },
            { value: 'Farmworker housing', line: 4 },
          ],
        },
      });
      const result = await runLeadResearch(ws, {
        runtime,
        taskId,
        inputBundleRoot: bundle,
        budgetLimits: LIMITS,
        maxRequests: UNLIMITED_REQUESTS,
        dispatch: realAgentDispatch,
        supportReviewer: {
          name: 'one-rejection',
          version: '1',
          reviewSupport: (request: PassageSupportRequest) =>
            request.passage === rejects
              ? { outcome: 'insufficient' as const, rationale: 'stub' }
              : { outcome: 'supports' as const, rationale: 'stub' },
        },
        verifiedOn: ON,
      });
      const record = parseClaimVerificationRecord(
        readArtifactJson(ws, result.verificationPath!) as unknown,
      );
      return record.subjects.find((s) => s.subjectId === USES)!;
    };

    // One item whose own fact fails review holds the whole list back.
    const rejected = await run(
      'pb073-list-one-rejected',
      ['Single-family dwelling', 'Farmworker housing'],
      'Farmworker housing',
    );
    expect(rejected.verdict).not.toBe('verified');
    expect(rejected.verdict).toBe(
      rejected.candidates.find((c) => c.verdict !== 'verified')!.verdict,
    );

    // An item no fact carries is not anchored, so nothing verifies the list.
    const unanchored = await run(
      'pb073-list-unanchored-item',
      ['Single-family dwelling', 'Farmworker housing', 'Duplex'],
      undefined,
    );
    expect(unanchored.verdict).toBe('unsupported');

    // Only a list field is anchored per item: a text field whose value
    // happens to be JSON is still anchored as text.
    const taskId = 'pb073-json-not-a-list';
    const { ws, bundle } = buildWorkspace(taskId, [HEIGHT], TYPED_LINES);
    currentWorkspace = ws;
    const { runtime } = typedRuntime(taskId, ws, {
      [HEIGHT]: { value: JSON.stringify(['35 feet']), facts: [{ value: '35 feet', line: 2 }] },
    });
    const result = await runLeadResearch(ws, {
      runtime,
      taskId,
      inputBundleRoot: bundle,
      budgetLimits: LIMITS,
      maxRequests: UNLIMITED_REQUESTS,
      dispatch: realAgentDispatch,
      supportReviewer: {
        name: 'supports',
        version: '1',
        reviewSupport: () => ({ outcome: 'supports' as const, rationale: 'stub' }),
      },
      verifiedOn: ON,
    });
    const height = parseClaimVerificationRecord(
      readArtifactJson(ws, result.verificationPath!) as unknown,
    ).subjects.find((s) => s.subjectId === HEIGHT)!;
    expect(height.verdict).toBe('unsupported');
    expect(unanchored.checks.find((c) => c.checkId.endsWith('value-anchor'))).toMatchObject({
      passed: false,
      note: 'the packet list has an item no reviewed fact carries ("Duplex"); nothing verifies it.',
    });
  });

  it('review fix: a retried field compiles from its adopted packet, not every attempt', async () => {
    const taskId = 'review-audit-retry';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING_NAME], TYPED_LINES);
    currentWorkspace = ws;
    const run = (runtime: HarnessRuntime) =>
      runLeadResearch(ws, {
        runtime,
        taskId,
        inputBundleRoot: bundle,
        budgetLimits: LIMITS,
        maxRequests: UNLIMITED_REQUESTS,
        dispatch: realAgentDispatch,
        supportReviewer: reviewer,
        verifiedOn: ON,
      });
    const first = typedRuntime(taskId, ws, {
      [ZONING_NAME]: { value: NOTE_LINE, facts: [{ value: NOTE_LINE, line: 1 }] },
    });
    expect((await run(first.runtime)).outcome).toBe('finished');
    const retry = retryField(ws, ZONING_NAME, {
      reason: 'the audit found it unsupported',
      auditCorrection: { auditId: 'audit-1', reviewId: 'review-1', correctionIds: ['c-1'] },
    });
    expect(retry.ok).toBe(true);
    // The corrected attempt names its packet and facts afresh, as a new launch does.
    const second = typedRuntime(taskId, ws, {
      [ZONING_NAME]: { value: 'AE20', facts: [{ value: 'AE20', line: 5 }] },
    });
    const renamed: HarnessRuntime = {
      ...second.runtime,
      get tools() {
        return second.runtime.tools;
      },
      get denials() {
        return second.runtime.denials;
      },
      async launchSubagent(request: SubagentRequest) {
        const reply = await second.runtime.launchSubagent(request);
        return {
          ...reply,
          finalText: reply.finalText
            .replace(/packet-land_use/g, 'packet2-land_use')
            .replace(/fact-land_use/g, 'fact2-land_use'),
        };
      },
    };
    const result = await run(renamed);
    expect(second.launches).toEqual([ZONING_NAME]);
    expect(result.outcome).toBe('finished');
    // Both attempts' evidence stays stored; only the adopted one compiles.
    expect(
      readEvidenceStore(ws, taskId)
        .evidence.map((item) => item.fact.value)
        .sort(),
    ).toEqual(['AE20', NOTE_LINE].sort());
    expect(result.compilationLimitations ?? []).toEqual([]);
    const saved = readSavedResult(ws, taskId, result.researchResultPath!);
    const facts = saved.dossierPatches.flatMap((patch) => patch.facts);
    expect(facts).toEqual([
      expect.objectContaining({
        fieldId: ZONING_NAME,
        status: 'evidenced',
        value: { kind: 'text', value: 'AE20' },
      }),
    ]);
    const record = parseClaimVerificationRecord(
      readArtifactJson(ws, result.verificationPath!) as unknown,
    );
    // Verification sets the replaced packet aside and verifies the new one.
    // The Lead stamps each attempt's packet id, whatever the reply wrote.
    expect(record.supersededPacketIds).toEqual([leadPacketId(ZONING_NAME, 1)]);
    const subject = record.subjects.find((entry) => entry.subjectId === ZONING_NAME)!;
    expect(subject.packetIds).toEqual([leadPacketId(ZONING_NAME, 2)]);
    expect(subject.verdict).toBe('verified');
    expect(subject.candidates.map((candidate) => candidate.factId)).toEqual([
      `fact2-${ZONING_NAME}-0@${leadPacketId(ZONING_NAME, 2)}`,
    ]);
    expect(subject.notes.join(' ')).toContain('replaced by a later attempt');
  });

  it('PB-073: hands an injected saved-record reader to verification', async () => {
    const taskId = 'pb073-record-reader';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING_NAME]);
    currentWorkspace = ws;
    const { runtime } = scriptedRuntime(taskId);
    const asked: string[] = [];
    const recordReader = {
      name: 'stub-record-reader',
      version: '1',
      rederive: (request: { fieldId: string }) => {
        asked.push(request.fieldId);
        return { outcome: 'not-mine' as const };
      },
    };
    const result = await runLeadResearch(ws, {
      runtime,
      taskId,
      inputBundleRoot: bundle,
      budgetLimits: LIMITS,
      maxRequests: UNLIMITED_REQUESTS,
      dispatch: realAgentDispatch,
      supportReviewer: reviewer,
      recordReader,
      verifiedOn: ON,
    });
    const record = parseClaimVerificationRecord(
      readArtifactJson(ws, result.verificationPath!) as unknown,
    );
    expect(record.recordReader).toEqual({ name: 'stub-record-reader', version: '1' });
  });

  it('refuses a workspace whose coverage was advanced outside the Lead', async () => {
    const taskId = 'pb066-owner';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING_NAME]);
    currentWorkspace = ws;
    // Coverage advanced (a record beyond pending) with NO Lead plan: another
    // driver moved it, and this driver refuses to double-drive.
    const { loadLeadState } = await import('../../src/orchestration/lead-state.js');
    const { transitionField } = await import('../../src/orchestration/field-coverage.js');
    const loaded = loadLeadState(ws);
    if (!loaded.ok) throw new Error('workspace state unreadable');
    // A legal two-step move: pending -> assigned -> attempted.
    const advanced = transitionField(
      transitionField(loaded.state.coverage, ZONING_NAME, 'assigned'),
      ZONING_NAME,
      'attempted',
    );
    saveFieldCoverage(ws, advanced);
    expect(() => assertLeadOwnsCoverage(ws)).toThrow(LeadRunError);
    await expect(
      runLeadResearch(ws, {
        runtime: scriptedRuntime(taskId).runtime,
        taskId,
        inputBundleRoot: bundle,
        budgetLimits: LIMITS,
        dispatch: realAgentDispatch,
        supportReviewer: reviewer,
        verifiedOn: ON,
      }),
    ).rejects.toMatchObject({ code: 'coverage-owner' });
    void mkdirSync;
  });

  it('refuses a second drive of the same workspace and writes a receipt', () => {
    const taskId = 'pb066-marker';
    const { ws } = buildWorkspace(taskId, [ZONING_NAME]);
    currentWorkspace = ws;
    writeAttemptMarker(ws, {
      taskId,
      authorizationSha256: 'auth-hash',
      startedAt: `${ON}T00:00:00.000Z`,
    });
    expect(() =>
      writeAttemptMarker(ws, {
        taskId,
        authorizationSha256: 'auth-hash-2',
        startedAt: `${ON}T01:00:00.000Z`,
      }),
    ).toThrow(/already exists/);
    const receiptPath = writeReceipt(ws, {
      taskId,
      outcome: 'budget-exhausted',
      steps: 2,
      rounds: 1,
      finishedAt: `${ON}T02:00:00.000Z`,
    });
    expect(receiptPath).toContain('lead-receipt.json');
  });
});

describe('code review fix: the final review spend is saved to the plan', () => {
  const REVIEW_REASON = "the final verification's support review was charged to the run budget";
  const REVIEW_USAGE = { inputTokens: 700, outputTokens: 60, estimatedCostUsd: 0.003 };

  /** A reviewer that reports what it spent, like ClaudeSupportReviewer, and
   * charges each call to `budget` when given one. */
  function spendingReviewer(budget?: LeadRunBudget) {
    const spent = { requests: 0, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 };
    const view = budget?.reviewerView();
    return {
      name: 'spending-reviewer',
      version: '1',
      get spending() {
        return { ...spent, incomplete: false };
      },
      reviewSupport: () => {
        spent.requests += 1;
        spent.inputTokens += REVIEW_USAGE.inputTokens;
        spent.outputTokens += REVIEW_USAGE.outputTokens;
        spent.estimatedCostUsd += REVIEW_USAGE.estimatedCostUsd;
        view?.record({ ...REVIEW_USAGE, toolCalls: 0, elapsedMs: 5 });
        return { outcome: 'supports' as const, rationale: 'stub' };
      },
    };
  }

  const reviewEntries = (ws: string) =>
    readLeadPlan(ws)!.history.filter((entry) => entry.reason === REVIEW_REASON);

  it('saves the run budget the review charged, with a history entry', async () => {
    const taskId = 'review-spend-run-budget';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING_NAME, APN]);
    currentWorkspace = ws;
    const runBudget = new LeadRunBudget(LIMITS, UNLIMITED_REQUESTS);
    const result = await runLeadResearch(ws, {
      runtime: scriptedRuntime(taskId).runtime,
      taskId,
      inputBundleRoot: bundle,
      budgetLimits: LIMITS,
      dispatch: realAgentDispatch,
      supportReviewer: spendingReviewer(runBudget),
      runBudget,
      verifiedOn: ON,
    });
    expect(result.outcome).toBe('finished');
    expect(result.finalVerificationReviewed).toBe(true);
    const plan = readLeadPlan(ws)!;
    // The plan carries what the run budget holds, review included, so a
    // resumed run continues from the same totals.
    expect(plan.budget).toEqual(runBudget.budget.resumeState());
    expect(plan.budget.totals.inputTokens).toBe(2 * REVIEW_USAGE.inputTokens);
    expect(plan.budget.totals.estimatedCostUsd).toBeCloseTo(2 * REVIEW_USAGE.estimatedCostUsd, 6);
    const entries = reviewEntries(ws);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.revision).toBe(plan.revision);
    expect(entries[0]!.changes).toEqual([
      'support review: 2 request(s), 1400 input and 120 output tokens, $0.006000',
    ]);
  });

  it("charges the reviewer's own spending to the plan when there is no run budget", async () => {
    const taskId = 'review-spend-reviewer';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING_NAME, APN]);
    currentWorkspace = ws;
    const result = await runLeadResearch(ws, {
      runtime: scriptedRuntime(taskId).runtime,
      taskId,
      inputBundleRoot: bundle,
      budgetLimits: LIMITS,
      maxRequests: UNLIMITED_REQUESTS,
      dispatch: realAgentDispatch,
      supportReviewer: spendingReviewer(),
      verifiedOn: ON,
    });
    expect(result.outcome).toBe('finished');
    const totals = readLeadPlan(ws)!.budget.totals;
    // Two launches (100 in, 20 out, $0.0004 each) and two reviews.
    expect(totals.inputTokens).toBe(2 * 100 + 2 * REVIEW_USAGE.inputTokens);
    expect(totals.outputTokens).toBe(2 * 20 + 2 * REVIEW_USAGE.outputTokens);
    expect(totals.estimatedCostUsd).toBeCloseTo(2 * 0.0004 + 2 * REVIEW_USAGE.estimatedCostUsd, 6);
    expect(reviewEntries(ws)).toHaveLength(1);
    expect(reviewEntries(ws)[0]!.changes[0]).toContain('2 request(s)');
  });

  it('records a limit the review crossed as the run exhaustion', async () => {
    const taskId = 'review-spend-crossed';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING_NAME, APN]);
    currentWorkspace = ws;
    const limits = { ...LIMITS, maxEstimatedCostUsd: 0.002 };
    const result = await runLeadResearch(ws, {
      runtime: scriptedRuntime(taskId).runtime,
      taskId,
      inputBundleRoot: bundle,
      budgetLimits: limits,
      maxRequests: UNLIMITED_REQUESTS,
      dispatch: realAgentDispatch,
      supportReviewer: spendingReviewer(),
      verifiedOn: ON,
    });
    expect(result.outcome).toBe('finished');
    const budget = readLeadPlan(ws)!.budget;
    expect(budget.totals.estimatedCostUsd).toBeGreaterThan(limits.maxEstimatedCostUsd);
    expect(budget.exhaustion?.limit).toBe('maxEstimatedCostUsd');
  });

  it('adds no entry when the review spent nothing it reports', async () => {
    const taskId = 'review-spend-none';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING_NAME, APN]);
    currentWorkspace = ws;
    await runLeadResearch(ws, {
      runtime: scriptedRuntime(taskId).runtime,
      taskId,
      inputBundleRoot: bundle,
      budgetLimits: LIMITS,
      maxRequests: UNLIMITED_REQUESTS,
      dispatch: realAgentDispatch,
      supportReviewer: reviewer,
      verifiedOn: ON,
    });
    expect(reviewEntries(ws)).toHaveLength(0);
    expect(readLeadPlan(ws)!.budget.totals.inputTokens).toBe(2 * 100);

    // With a run budget the review did not charge: no entry either.
    const second = buildWorkspace(`${taskId}-budget`, [ZONING_NAME, APN]);
    currentWorkspace = second.ws;
    const runBudget = new LeadRunBudget(LIMITS, UNLIMITED_REQUESTS);
    await runLeadResearch(second.ws, {
      runtime: scriptedRuntime(`${taskId}-budget`).runtime,
      taskId: `${taskId}-budget`,
      inputBundleRoot: second.bundle,
      budgetLimits: LIMITS,
      dispatch: realAgentDispatch,
      supportReviewer: reviewer,
      runBudget,
      verifiedOn: ON,
    });
    expect(reviewEntries(second.ws)).toHaveLength(0);
  });
});

describe('the specialist task text', () => {
  const request = {
    objective: 'Research the site.',
    subject: { apn: '332-100-04', county: 'Fresno County', state: 'CA' },
    projectContext: { developmentIntent: 'One site.', notes: ['332-100-04 is the anchor parcel.'] },
  } as unknown as NonNullable<NonNullable<Parameters<typeof realAgentTask>[3]>['request']>;
  const noDocuments: Parameters<typeof realAgentTask>[1] = {
    jurisdictions: ['County of Example'],
    availableDocumentIds: [],
  };
  const taskFor = (fieldId: string, plan = noDocuments) =>
    realAgentTask({ taskId: 't' }, plan, { fieldId }, { request });
  const task = taskFor('parcel.county');

  it('passes earlier findings of other fields as leads, and never the field itself', () => {
    const packet = (field: string, status: string, value?: string) => ({
      packet: {
        catalogRowId: field,
        resolutionStatus: status,
        ...(value !== undefined ? { value } : {}),
        sources: [{ sourceId: 's1', url: 'https://gis.example/zoning/query' }],
      },
    });
    const withEarlier = realAgentTask(
      {
        taskId: 'task-1',
        packets: [
          packet('land_use.base_zoning_code', 'evidenced', 'AE20'),
          packet('physical.flood_zone', 'not-found'),
          packet('parcel.county', 'evidenced', 'Fresno'),
        ] as unknown as NonNullable<Parameters<typeof realAgentTask>[0]['packets']>,
      },
      noDocuments,
      { fieldId: 'parcel.county' },
      { request },
    );
    expect(withEarlier).toContain(
      '- land_use.base_zoning_code = AE20 (from https://gis.example/zoning/query)',
    );
    expect(withEarlier).not.toContain('physical.flood_zone =');
    expect(withEarlier).not.toContain('parcel.county = Fresno');
    expect(task).not.toContain('Found earlier in this run');
  });

  it('says how to write the value for the field kind, and keeps caveats out of it', () => {
    const coverage = taskFor('standards.max_lot_coverage');
    expect(coverage).toContain('Value kind: number.');
    expect(coverage).toContain('digits only');
    expect(coverage).toContain("same string as one proposed fact's value");
    const uses = taskFor('standards.allowed_uses');
    expect(uses).toContain('Value kind: list.');
    expect(uses).toContain('"[\\"Crop production\\",\\"Single-family dwelling\\"]"');
    expect(uses).toContain('Give each item its own proposed fact');
    expect(task).toContain('limitations.inputLimitations, never in value');
    // A number with its own value-format rule follows that rule alone.
    const acres = taskFor('parcel.gross_acres');
    expect(acres).toContain('Shape__Area');
    expect(acres).not.toContain('digits only');
    expect(acres).toContain('limitations.inputLimitations, never in value');
  });

  it('asks for a setback or height with its unit, which code types, and the fact keeps the number', () => {
    const front = taskFor('standards.front_setback');
    expect(front).toContain('"(35) feet" from "thirty-five (35) feet"');
    expect(front).toContain("same string as one proposed fact's value");
    expect(front).toContain('that fact (not the packet) carries normalizedValue');
    expect(front).not.toContain('digits only');
    // Why the rule: a bare number does not type; the number and unit as the
    // ordinance writes them do, and stay inside the quoted passage.
    expect(readFieldReading('standards.front_setback', '35')).toEqual({ refused: 'missing-unit' });
    expect(readFieldReading('standards.front_setback', '(35) feet')).toEqual({
      kind: 'number',
      value: 35,
    });
    expect(task).toContain('the attribute value alone (for example X from');
  });

  it('tells a specialist with no documents to research public sources', () => {
    expect(task).toContain('No documents are readable in this workspace. If you have web_search');
    const withDocs = taskFor('parcel.county', {
      jurisdictions: ['County of Example'],
      availableDocumentIds: ['doc-1'],
    });
    expect(withDocs).not.toContain('No documents are readable');
  });

  it('asks for research first, and leaves the Lead-owned fields and supportingPassages out', () => {
    for (const status of ResolutionStatus.options) expect(task).toContain(status);
    expect(task).toContain('First research with your tools. When you are done, your final message');
    expect(task).toContain('"not-researched" only if your tools were missing or failed');
    expect(task).toMatch(/producedAt, and supportingPassages \(from your facts\) itself/);
    expect(task).not.toContain('"supportingPassages"');
  });
});

describe('the Lead publishes only what verification supports', () => {
  const DENSITY = 'standards.max_density';
  const ACRES = 'parcel.gross_acres';
  const OVERLAYS = 'land_use.overlay_zones';
  const TEMPLATE = '1 DU/based upon zone designation, as in 1/20 or 1/640';
  const LINES = [
    NOTE_LINE, // 1
    'Maximum building height: 35 feet', // 2
    'AE20', // 3
    'AE-20', // 4
    TEMPLATE, // 5
    'Shape__Area: 537,500 sq ft', // 6
    'Overlay zones: None', // 7
  ] as const;

  const lead = (
    ws: string,
    bundle: string,
    taskId: string,
    runtime: HarnessRuntime,
    /** null: the run has no support reviewer. */
    supportReviewer: PassageSupportReviewer | null = reviewer,
  ) =>
    runLeadResearch(ws, {
      runtime,
      taskId,
      inputBundleRoot: bundle,
      budgetLimits: LIMITS,
      maxRequests: UNLIMITED_REQUESTS,
      dispatch: realAgentDispatch,
      ...(supportReviewer !== null ? { supportReviewer } : {}),
      verifiedOn: ON,
    });
  const publishedFacts = (ws: string, taskId: string, path: string) =>
    Object.fromEntries(
      readSavedResult(ws, taskId, path)
        .dossierPatches.flatMap((patch) => patch.facts)
        .map((fact) => [fact.fieldId, fact]),
    );
  const recordOf = (ws: string, path: string) =>
    parseClaimVerificationRecord(readArtifactJson(ws, path) as unknown);

  it('holds back a field whose verdict is not verified, with the verdict as its reason', async () => {
    const taskId = 'gate-unsupported';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING_NAME, HEIGHT], TYPED_LINES);
    currentWorkspace = ws;
    const { runtime } = typedRuntime(taskId, ws, {
      [ZONING_NAME]: { value: NOTE_LINE, facts: [{ value: NOTE_LINE, line: 1 }] },
      [HEIGHT]: { value: '35 feet', facts: [{ value: '35 feet', line: 2 }] },
    });
    const result = await lead(ws, bundle, taskId, runtime, {
      name: 'rejects-height',
      version: '1',
      reviewSupport: (request: PassageSupportRequest) =>
        request.fieldId === HEIGHT
          ? { outcome: 'insufficient' as const, rationale: 'stub' }
          : { outcome: 'supports' as const, rationale: 'stub' },
    });
    expect(result.outcome).toBe('finished');
    const reason = `${HEIGHT}: not published: its verification verdict is unsupported (support review found the passage insufficient: stub)`;
    expect(result.compilationLimitations).toEqual([reason]);
    const saved = readSavedResult(ws, taskId, result.researchResultPath!);
    expect(saved.attemptedFieldIds).toEqual([ZONING_NAME]);
    expect(saved.remainingFieldIds).toEqual([HEIGHT]);
    expect(saved.summary).toContain(`${reason}.`);
    expect(saved.summary).toContain(
      'A field is published only when the final claim verification verified it',
    );
    expect(saved.summary).not.toContain('verified claims where the reviewer confirmed support');
    const records = Object.fromEntries(readFieldCoverage(ws).records.map((r) => [r.fieldId, r]));
    expect(records[HEIGHT]).toMatchObject({ state: 'remaining' });
  });

  it('holds back a field left unverifiable because its support review was refused', async () => {
    const taskId = 'gate-review-refused';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING_NAME, HEIGHT], TYPED_LINES);
    currentWorkspace = ws;
    const { runtime } = typedRuntime(taskId, ws, {
      [ZONING_NAME]: { value: NOTE_LINE, facts: [{ value: NOTE_LINE, line: 1 }] },
      [HEIGHT]: { value: '35 feet', facts: [{ value: '35 feet', line: 2 }] },
    });
    const result = await lead(ws, bundle, taskId, runtime, {
      name: 'refused-review',
      version: '1',
      reviewSupport: (request: PassageSupportRequest) => {
        if (request.fieldId === HEIGHT) {
          throw Object.assign(new Error('the run budget refused the review'), {
            supportReviewFailure: { category: 'budget-refused', skipped: false },
          });
        }
        return { outcome: 'supports' as const, rationale: 'stub' };
      },
    });
    expect(result.compilationLimitations).toEqual([
      expect.stringContaining(
        `${HEIGHT}: not published: its verification verdict is unverifiable (the support review call failed (budget-refused)`,
      ),
    ]);
    const saved = readSavedResult(ws, taskId, result.researchResultPath!);
    expect(saved.remainingFieldIds).toEqual([HEIGHT]);
  });

  it('saves no result when nothing verified because no reviewer ran', async () => {
    const taskId = 'gate-no-reviewer';
    const { ws, bundle } = buildWorkspace(taskId, [HEIGHT], TYPED_LINES);
    currentWorkspace = ws;
    const { runtime } = typedRuntime(taskId, ws, {
      [HEIGHT]: { value: '35 feet', facts: [{ value: '35 feet', line: 2 }] },
    });
    const result = await lead(ws, bundle, taskId, runtime, null);
    expect(result.researchResultPath).toBeUndefined();
    expect(result.compilationLimitations).toEqual([
      `${HEIGHT}: not published: its verification verdict is unverifiable (support review is not configured; containment alone never verifies a claim)`,
      'no packet compiled into a finding; no research result was saved',
    ]);
  });

  it('publishes max_density computed from the adopted zone code, verified by re-derivation', async () => {
    const taskId = 'derived-density';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING_CODE, DENSITY], LINES);
    currentWorkspace = ws;
    const { runtime } = typedRuntime(
      taskId,
      ws,
      {
        [ZONING_CODE]: { value: 'AE20', facts: [{ value: 'AE20', line: 3 }] },
        [DENSITY]: { value: TEMPLATE, facts: [{ value: TEMPLATE, line: 5 }] },
      },
      LINES,
    );
    const result = await lead(ws, bundle, taskId, runtime);
    expect(result.compilationLimitations).toBeUndefined();
    const facts = publishedFacts(ws, taskId, result.researchResultPath!);
    expect(facts[DENSITY]).toMatchObject({
      status: 'evidenced',
      value: { kind: 'number', value: 0.05 },
    });
    const subject = recordOf(ws, result.verificationPath!).subjects.find(
      (entry) => entry.subjectId === DENSITY,
    )!;
    const computed = subject.candidates.find((entry) => entry.basis === 'derivation')!;
    expect(computed).toMatchObject({ verdict: 'verified' });
    expect(computed.checks.find((check) => check.checkId.endsWith('derivation'))!.note).toContain(
      'the value matches',
    );
  });

  it('publishes a derived packet as a derived finding that names the zone code', async () => {
    const taskId = 'derived-status';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING_CODE, MIN_LOT], LINES);
    currentWorkspace = ws;
    const { runtime } = typedRuntime(
      taskId,
      ws,
      {
        [ZONING_CODE]: { value: 'AE-20', facts: [{ value: 'AE-20', line: 4 }] },
        [MIN_LOT]: { value: '20', status: 'derived', facts: [{ value: TEMPLATE, line: 5 }] },
      },
      LINES,
    );
    const result = await lead(ws, bundle, taskId, runtime);
    expect(result.compilationLimitations).toBeUndefined();
    const facts = publishedFacts(ws, taskId, result.researchResultPath!);
    expect(facts[MIN_LOT]).toMatchObject({
      status: 'derived',
      value: { kind: 'number', value: 20 },
      inputFactIds: [ZONING_CODE],
      method: expect.stringContaining(LOT_AREA_CALC_VERSION),
    });
  });

  it('reads the zone code from the adopted packet only, across a retry and "AE-20" vs "AE20"', async () => {
    const taskId = 'zone-retry';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING_CODE, DENSITY], LINES);
    currentWorkspace = ws;
    const first = typedRuntime(
      taskId,
      ws,
      {
        [ZONING_CODE]: { value: 'AE-20', facts: [{ value: 'AE-20', line: 4 }] },
        [DENSITY]: { value: TEMPLATE, facts: [{ value: TEMPLATE, line: 5 }] },
      },
      LINES,
    );
    expect((await lead(ws, bundle, taskId, first.runtime)).compilationLimitations).toBeUndefined();
    expect(
      retryField(ws, ZONING_CODE, {
        reason: 'the audit asked for the code as the map writes it',
        auditCorrection: { auditId: 'audit-1', reviewId: 'review-1', correctionIds: ['c-1'] },
      }).ok,
    ).toBe(true);
    const second = typedRuntime(
      taskId,
      ws,
      { [ZONING_CODE]: { value: 'AE20', facts: [{ value: 'AE20', line: 3 }] } },
      LINES,
    );
    const renamed: HarnessRuntime = {
      ...second.runtime,
      get tools() {
        return second.runtime.tools;
      },
      get denials() {
        return second.runtime.denials;
      },
      async launchSubagent(request: SubagentRequest) {
        const reply = await second.runtime.launchSubagent(request);
        return {
          ...reply,
          finalText: reply.finalText
            .replace(/packet-land_use/g, 'packet2-land_use')
            .replace(/fact-land_use/g, 'fact2-land_use'),
        };
      },
    };
    const result = await lead(ws, bundle, taskId, renamed);
    expect(second.launches).toEqual([ZONING_CODE]);
    // Both attempts' zone codes are stored; only the adopted one is read.
    const codes = readEvidenceStore(ws, taskId)
      .evidence.filter((item) => item.subjectId === ZONING_CODE)
      .map((item) => item.fact.value)
      .sort();
    expect(codes).toEqual(['AE-20', 'AE20']);
    expect(result.compilationLimitations).toBeUndefined();
    const facts = publishedFacts(ws, taskId, result.researchResultPath!);
    expect(facts[ZONING_CODE]).toMatchObject({ value: { kind: 'text', value: 'AE20' } });
    expect(facts[DENSITY]).toMatchObject({ value: { kind: 'number', value: 0.05 } });
  });

  it('publishes gross acres converted from a cited square-feet area', async () => {
    const taskId = 'derived-acres';
    const { ws, bundle } = buildWorkspace(taskId, [ACRES], LINES);
    currentWorkspace = ws;
    const { runtime } = typedRuntime(
      taskId,
      ws,
      {
        [ACRES]: {
          value: '12.34',
          facts: [{ value: '537,500 sq ft', line: 6, derivation: 'source-extracted-value' }],
        },
      },
      LINES,
    );
    const result = await lead(ws, bundle, taskId, runtime);
    expect(result.compilationLimitations).toBeUndefined();
    const facts = publishedFacts(ws, taskId, result.researchResultPath!);
    // 537,500 / 43,560 = 12.33930..., rounded to 4 places.
    expect(facts[ACRES]).toMatchObject({
      status: 'evidenced',
      value: { kind: 'number', value: 12.3393 },
    });
    const subject = recordOf(ws, result.verificationPath!).subjects.find(
      (entry) => entry.subjectId === ACRES,
    )!;
    expect(subject.candidates.find((entry) => entry.basis === 'derivation')).toMatchObject({
      verdict: 'verified',
    });
  });

  it('refuses a computed acreage the packet states differently', async () => {
    const taskId = 'derived-acres-disagree';
    const { ws, bundle } = buildWorkspace(taskId, [ACRES], LINES);
    currentWorkspace = ws;
    const { runtime } = typedRuntime(
      taskId,
      ws,
      {
        [ACRES]: {
          value: '15 acres',
          facts: [{ value: '537,500 sq ft', line: 6, derivation: 'source-extracted-value' }],
        },
      },
      LINES,
    );
    const result = await lead(ws, bundle, taskId, runtime);
    expect(result.compilationLimitations?.[0]).toBe(
      `${ACRES}: the packet's value "15 acres" does not agree with 12.3393 acres computed from the cited 537500 sq ft`,
    );
  });

  it('publishes an explicit empty overlay list a cited source states', async () => {
    const taskId = 'empty-overlays';
    const { ws, bundle } = buildWorkspace(taskId, [OVERLAYS], LINES);
    currentWorkspace = ws;
    const { runtime } = typedRuntime(
      taskId,
      ws,
      {
        [OVERLAYS]: {
          value: '[]',
          facts: [{ value: 'None', line: 7, derivation: 'source-extracted-value' }],
        },
      },
      LINES,
    );
    const result = await lead(ws, bundle, taskId, runtime);
    expect(result.compilationLimitations).toBeUndefined();
    const facts = publishedFacts(ws, taskId, result.researchResultPath!);
    expect(facts[OVERLAYS]).toMatchObject({
      status: 'evidenced',
      value: { kind: 'list', value: [] },
    });
    const subject = recordOf(ws, result.verificationPath!).subjects.find(
      (entry) => entry.subjectId === OVERLAYS,
    )!;
    expect(subject.verdict).toBe('verified');
    expect(subject.checks.find((check) => check.checkId.endsWith('value-anchor'))).toMatchObject({
      passed: true,
    });
  });

  it('compares only value-bearing facts: a context quotation does not refuse the field', async () => {
    const taskId = 'same-value-context';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING_NAME], LINES);
    currentWorkspace = ws;
    const { runtime } = typedRuntime(
      taskId,
      ws,
      {
        [ZONING_NAME]: {
          value: 'R-2 Medium Density Residential',
          facts: [
            {
              value: 'R-2 Medium Density Residential',
              line: 1,
              derivation: 'source-extracted-value',
            },
            // The whole sentence, quoted as context.
            { value: NOTE_LINE, line: 1 },
          ],
        },
      },
      LINES,
    );
    const result = await lead(ws, bundle, taskId, runtime);
    expect(result.compilationLimitations).toBeUndefined();
    const facts = publishedFacts(ws, taskId, result.researchResultPath!);
    expect(facts[ZONING_NAME]).toMatchObject({
      status: 'evidenced',
      value: { kind: 'text', value: 'R-2 Medium Density Residential' },
    });
  });
});
