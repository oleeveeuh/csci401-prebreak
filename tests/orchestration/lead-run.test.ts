/**
 * PB-066: the Lead loop driver over a scripted runtime. The runtime is a
 * hand-rolled fake: every launch returns a valid Research Packet for the
 * delegated field and counts launches, so the tests can prove a resumed run
 * does not relaunch finished fields. Nothing here spends anything.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  HarnessRunResult,
  HarnessRuntime,
  SubagentRequest,
  SubagentResult,
} from '../../src/harness/types.js';
import { HarnessRuntimeError } from '../../src/harness/types.js';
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
import { realAgentDispatch } from '../../src/orchestration/lead-dispatch.js';
import { buildDocumentManifestFromDocuments } from '../../src/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import { readTaskContext } from '../../src/orchestration/task-artifacts.js';
import { tempRoots } from '../helpers/lead-fixtures.js';

const roots = tempRoots('pb066-');
afterEach(roots.cleanupRoots);

const ON = '2026-11-21';
const ZONING_NAME = 'land_use.base_zoning_name';
const APN = 'parcel.apn';
const NOTE_LINE = 'The parcel is zoned R-2 Medium Density Residential.';

/** A standard workspace: one pre-run document the packets can cite. */
function buildWorkspace(taskId: string, fieldIds: string[]): { ws: string; bundle: string } {
  const bundle = roots.newRoot();
  writeFileSync(join(bundle, 'notes.md'), NOTE_LINE, 'utf8');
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
    // Every launch across both runs is for a distinct field attempt: the
    // finished field was not relaunched.
    const allTasks = [...first.launches, ...second.launches].map((l) => l.task);
    const fields = allTasks.map((task) => task.match(/Field: (\S+)\./)?.[1]);
    expect(new Set(fields).size).toBe(fields.length);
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
    // No result artifact: a partial result would misrepresent the run. The
    // disagreement is declared on the result object, never silent.
    expect(result.researchResultPath).toBeUndefined();
    expect(result.compilationLimitations).toHaveLength(1);
    expect(result.compilationLimitations![0]).toContain(
      'carries 2 different values; the disagreement is not compiled',
    );
    // The workspace skeleton ships an output/ directory; the assertion is
    // that no research-result artifact was published into it.
    const outputs = existsSync(join(ws, 'output'))
      ? (await import('node:fs')).readdirSync(join(ws, 'output'))
      : [];
    expect(outputs).toEqual([]);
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
