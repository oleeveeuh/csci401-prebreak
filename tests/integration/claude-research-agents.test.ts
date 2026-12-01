/**
 * PB-065: every specialist research agent launches on the Claude runtime and
 * its valid result is accepted. The land-use specialist and the physical
 * services specialist each already have such a test (the PB-032 integration
 * test and the PB-034 synthesis test's first case, both on the real adapter
 * over a fake transport); this file closes the same gap for the site-parcel
 * researcher (PB-031), the document researcher (PB-035), the planning-history
 * researcher (PB-036), and the case scouts (PB-037).
 *
 * Everything is offline: the model is a stub transport that answers one turn
 * with the typed result each runner validates, over the real
 * `ClaudeHarnessRuntime` — the adapter that refuses a tool launch missing a
 * loop bound, so a completed launch here also proves the runners now launch
 * with complete bounds (specialist-launch-limits.ts). Upstream stage inputs
 * come from the repository's synthetic fixture resolvers. No request reaches
 * a model provider and no public site is contacted; every key is a dummy.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ClaudeHarnessRuntime } from '../../src/harness/claude-adapter.js';
import { makeResearchTools } from '../../src/tools/research-tools.js';
import { readEvidenceStore } from '../../src/evidence/store.js';
import { ingestResearchBatch } from '../../src/orchestration/packet-ingestion.js';
import { runDocumentResearch } from '../../src/orchestration/document-research.js';
import { runSiteParcelResearch } from '../../src/orchestration/site-parcel-research.js';
import { runPlanningHistoryResearch } from '../../src/orchestration/planning-history-research.js';
import { runCaseScout } from '../../src/orchestration/case-scout.js';
import { dispatchDocumentWork } from '../../src/documents/dispatch.js';
import { extractWorkspaceDocuments } from '../../src/documents/extraction.js';
import { runConditionalOcr, type OcrEngine } from '../../src/documents/ocr.js';
import {
  lookupPlanningHistory,
  readPlanningHistory,
} from '../../src/orchestration/planning-history.js';
import { normalizeSubjectLocation } from '../../src/orchestration/subject-location.js';
import { buildDocumentManifestFromDocuments } from '../../src/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import {
  documentRef,
  documentResearchPacketId,
  documentResearchTaskId,
  documentSourceId,
} from '../../src/schemas/document-research.js';
import {
  siteParcelResearchPacketId,
  siteParcelResearchTaskId,
} from '../../src/schemas/site-parcel-research.js';
import type { ResearchPacket, ResearchTask } from '../../src/schemas/research-packet.js';
import type { SourceRecord } from '../../src/schemas/evidence.js';
import { evidenceRecordId } from '../../src/evidence/store.js';
import { tempRoots, sponsorRequest, stakeholderWorkspace } from '../helpers/lead-fixtures.js';
// @ts-expect-error plain ESM
import { fixtureJurisdictionResolver } from '../../scripts/fixture-jurisdictions.mjs';
// @ts-expect-error plain ESM
import { fixturePlanningHistoryResolver } from '../../scripts/fixture-planning-history.mjs';

const roots = tempRoots('pb065-claude-');
afterEach(roots.cleanupRoots);

const AT = '2026-11-30T00:00:00.000Z';
const RETRIEVED_ON = '2026-11-30' as const;
const JURISDICTIONS = ['City of Example', 'Example County', 'CA'];
const now = (): Date => new Date(AT);

interface TurnBody {
  model: string;
  system: string;
  messages: { role: string; content: unknown }[];
  tools?: unknown[];
}

/**
 * One ClaudeHarnessRuntime on a stub transport. The stub answers the first
 * turn of each launch with `replyFor(taskText)` as the final text; the
 * adapter parses it against the launch's outputSchema, exactly as a real
 * structured reply arrives. Only the injected transport is used for HTTP,
 * and the global fetch is guarded so nothing else can reach the network.
 */
async function claudeRuntime(
  workspaceRoot: string,
  taskId: string,
  replyFor: (taskText: string) => string,
) {
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as TurnBody;
    const taskText =
      typeof body.messages[0]?.content === 'string' ? String(body.messages[0]!.content) : '';
    return new Response(
      JSON.stringify({
        id: 'msg_pb065',
        type: 'message',
        role: 'assistant',
        model: body.model,
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: replyFor(taskText) }],
        usage: { input_tokens: 1_500, output_tokens: 400 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  });
  const runtime = new ClaudeHarnessRuntime(workspaceRoot, {
    apiKey: 'test-only-dummy-key',
    fetch,
    config: { maxRequests: 10, maxInputBytes: 32_768, maxOutputTokens: 16_384 },
  });
  // The runners launch with the `read` tool (the scouts may configure more);
  // every allowlisted tool must be registered on the runtime or the adapter
  // refuses the launch before anything is sent.
  for (const tool of makeResearchTools({ workspaceRoot, capture: () => {} })) {
    runtime.registerTool(tool);
  }
  await runtime.start({ taskId });
  return { runtime, fetch };
}

/** The assignment hash exactly as the task letter states it (the model reads it there). */
const assignmentShaFrom = (taskText: string): string => {
  const match = /assignmentSha256: ([0-9a-f]{64})/.exec(taskText);
  if (match === null) throw new Error(`no assignment hash in task letter: ${taskText}`);
  return match[1]!;
};

// ─── PB-031: the site-parcel researcher ──────────────────────────────────────

const SP_TASK_ID = 'pb065-site-parcel';
const SP_FIELDS = ['parcel.apn'];

/** A real workspace with PB-024 run over it; the reply cites the saved request subject. */
async function siteParcelWorkspace(): Promise<{ ws: string; bundle: string }> {
  const bundle = roots.newRoot();
  const request = {
    version: 1,
    taskId: SP_TASK_ID,
    objective: 'PB-065 site-parcel research on the Claude runtime',
    subject: {
      apn: '0123-456-789',
      address: '100 North Main Street, Example, CA 90000',
      jurisdiction: 'City of Example',
      county: 'Example County',
      state: 'CA',
    },
    projectContext: {},
    requestedFieldIds: SP_FIELDS,
    existingFindings: [],
    documents: [],
  };
  const built = buildDocumentManifestFromDocuments({ taskId: SP_TASK_ID, documents: [] }, bundle);
  if (!built.ok) throw new Error(`manifest build failed: ${JSON.stringify(built)}`);
  const ws = initializeStakeholderWorkspace(request, built.manifest, roots.newRoot());
  if (!ws.ok) throw new Error(`workspace init failed: ${JSON.stringify(ws)}`);
  const location = await normalizeSubjectLocation(ws.workspacePath, SP_TASK_ID, {
    resolver: fixtureJurisdictionResolver(),
    retrievedOn: RETRIEVED_ON,
    now,
  });
  void location;
  return { ws: ws.workspacePath, bundle };
}

function siteParcelReply(taskText: string): string {
  const requestSource: SourceRecord = {
    sourceId: evidenceRecordId('source', SP_TASK_ID, {
      kind: 'stakeholder-request',
      retrievedOn: RETRIEVED_ON,
    }),
    citation: 'inputs/research-request.json (validated subject; customer-supplied values)',
    publisher: 'Stakeholder request',
    authority: 'primary-document',
    retrievedOn: RETRIEVED_ON,
  };
  const task: ResearchTask = {
    taskId: siteParcelResearchTaskId(SP_TASK_ID, 'parcel.apn'),
    catalogRowId: 'parcel.apn',
    question:
      'Research the field parcel.apn for task pb065-site-parcel from the available jurisdiction, parcel-assessor, and subject proposals.',
    jurisdictions: JURISDICTIONS,
    assignedRole: 'site-parcel-researcher',
    createdAt: AT,
  };
  const packet: ResearchPacket = {
    packetVersion: 1,
    packetId: siteParcelResearchPacketId(SP_TASK_ID, 'parcel.apn'),
    task,
    catalogRowId: 'parcel.apn',
    value: '0123-456-789',
    resolutionStatus: 'evidenced',
    proposedFacts: [
      {
        factId: 'fact-apn',
        value: '0123-456-789',
        supportingPassage: 'Supplied subject APN: 0123-456-789',
        supportingLocator: 'subject.apn',
        sourceId: requestSource.sourceId,
        claimType: 'document-extract',
        derivation: 'source-extracted-value',
      },
    ],
    sources: [requestSource],
    supportingPassages: [
      {
        factId: 'fact-apn',
        sourceId: requestSource.sourceId,
        passage: 'Supplied subject APN: 0123-456-789',
        locator: 'subject.apn',
      },
    ],
    conflicts: [],
    authoritiesSearched: [],
    openQuestions: [],
    limitations: { toolLimitations: [], inputLimitations: [] },
    usage: { toolCalls: 0, elapsedMs: 0 },
    producedAt: AT,
  };
  return JSON.stringify({
    formatVersion: 'site-parcel-research-1',
    taskId: SP_TASK_ID,
    assignmentSha256: assignmentShaFrom(taskText),
    packets: [packet],
  });
}

// ─── PB-035: the document researcher ─────────────────────────────────────────

const DR_TASK_ID = 'pb065-document-research';
const NOTES_LINES = [
  'Recorder cover page for the parcel file.',
  'Recorder note: the APN was renumbered to 987-654-321.',
];

async function documentTask(): Promise<{
  ws: string;
  bundle: string;
  notesSha: string;
  dispatchPath: string;
  extractionPath: string;
}> {
  const bundle = roots.newRoot();
  writeFileSync(join(bundle, 'notes.txt'), NOTES_LINES.join('\n'));
  const documents = [{ id: 'doc-notes', name: 'Notes', path: 'notes.txt' }];
  const request = {
    version: 1,
    taskId: DR_TASK_ID,
    objective: 'PB-065 document research on the Claude runtime',
    subject: {
      apn: '0123-456-789',
      address: '100 North Main Street, Example, CA 90000',
      jurisdiction: 'City of Example',
      county: 'Example County',
      state: 'CA',
    },
    projectContext: {},
    requestedFieldIds: ['parcel.apn'],
    existingFindings: [],
    documents,
  };
  const built = buildDocumentManifestFromDocuments(
    { taskId: DR_TASK_ID, documents: request.documents },
    bundle,
  );
  if (!built.ok) throw new Error(`manifest build failed: ${JSON.stringify(built)}`);
  const ws = initializeStakeholderWorkspace(request, built.manifest, roots.newRoot());
  if (!ws.ok) throw new Error(`workspace init failed: ${JSON.stringify(ws)}`);
  // The established PB-022 -> PB-020 -> PB-023 chain; no supplied PDF, so the
  // conditional OCR stage has nothing to recognize and publishes no artifact.
  const dispatch = dispatchDocumentWork(ws.workspacePath, DR_TASK_ID);
  const extraction = await extractWorkspaceDocuments(ws.workspacePath, DR_TASK_ID, bundle);
  await runConditionalOcr(ws.workspacePath, DR_TASK_ID, bundle, {
    extractionPath: extraction.relativePath,
    engine: ocrEngine,
  });
  const notesSha = built.manifest.entries.find(
    (entry) => entry.documentId === 'doc-notes',
  )!.sha256!;
  return {
    ws: ws.workspacePath,
    bundle,
    notesSha,
    dispatchPath: dispatch.relativePath,
    extractionPath: extraction.relativePath,
  };
}

const ocrEngine: OcrEngine = {
  name: 'synthetic-ocr',
  version: '1',
  async recognizePage() {
    throw new Error('the fixture has no image-only page');
  },
};

function documentReply(taskText: string, notesSha: string): string {
  const source: SourceRecord = {
    sourceId: documentSourceId(DR_TASK_ID, 'doc-notes'),
    citation: documentRef({ documentId: 'doc-notes', sha256: notesSha }),
    publisher: 'Stakeholder supplied document',
    authority: 'primary-document',
    retrievedOn: RETRIEVED_ON,
  };
  const locator = `${documentRef({ documentId: 'doc-notes', sha256: notesSha })};line:2`;
  const packet: ResearchPacket = {
    packetVersion: 1,
    packetId: documentResearchPacketId(DR_TASK_ID, 'parcel.apn'),
    task: {
      taskId: documentResearchTaskId(DR_TASK_ID, 'parcel.apn'),
      catalogRowId: 'parcel.apn',
      question:
        'Research the field parcel.apn using only the assigned stakeholder documents for task pb065-document-research.',
      jurisdictions: JURISDICTIONS,
      assignedRole: 'document-researcher',
      createdAt: AT,
    },
    catalogRowId: 'parcel.apn',
    value: '987-654-321',
    resolutionStatus: 'evidenced',
    proposedFacts: [
      {
        factId: 'fact-apn',
        value: '987-654-321',
        supportingPassage: NOTES_LINES[1]!,
        supportingLocator: locator,
        sourceId: source.sourceId,
        claimType: 'document-extract',
        derivation: 'source-extracted-value',
      },
    ],
    sources: [source],
    supportingPassages: [
      { factId: 'fact-apn', sourceId: source.sourceId, passage: NOTES_LINES[1]!, locator },
    ],
    conflicts: [],
    authoritiesSearched: [],
    openQuestions: [],
    limitations: { toolLimitations: [], inputLimitations: [] },
    usage: { toolCalls: 0, elapsedMs: 0 },
    producedAt: AT,
  };
  return JSON.stringify({
    formatVersion: 'document-research-1',
    taskId: DR_TASK_ID,
    assignmentSha256: assignmentShaFrom(taskText),
    packets: [packet],
  });
}

// ─── PB-036: the planning-history researcher ─────────────────────────────────

const PH_TASK_ID = 'pb065-planning-history';
const PH_FIELD = 'history.code_enforcement';

async function planningHistoryWorkspace(): Promise<{ ws: string; historyPath: string }> {
  const bundle = roots.newRoot();
  const request = {
    version: 1,
    taskId: PH_TASK_ID,
    objective: 'PB-065 planning-history research on the Claude runtime',
    subject: {
      apn: '0123-456-789',
      address: '100 Main Street, Example, CA 90000',
      jurisdiction: 'City of Example',
      county: 'Example County',
      state: 'CA',
    },
    projectContext: {},
    requestedFieldIds: [PH_FIELD],
    existingFindings: [],
    documents: [],
  };
  const built = buildDocumentManifestFromDocuments({ taskId: PH_TASK_ID, documents: [] }, bundle);
  if (!built.ok) throw new Error(`manifest build failed: ${JSON.stringify(built)}`);
  const ws = initializeStakeholderWorkspace(request, built.manifest, bundle);
  if (!ws.ok) throw new Error(`workspace init failed: ${JSON.stringify(ws)}`);
  const location = await normalizeSubjectLocation(ws.workspacePath, PH_TASK_ID, {
    resolver: fixtureJurisdictionResolver(),
    retrievedOn: RETRIEVED_ON,
    now,
  });
  const history = await lookupPlanningHistory(ws.workspacePath, PH_TASK_ID, {
    resolver: fixturePlanningHistoryResolver(),
    locationPath: location.relativePath,
    retrievedOn: RETRIEVED_ON,
    now,
  });
  return { ws: ws.workspacePath, historyPath: history.relativePath };
}

/** The honest one-field reply: the fixture's empty code-enforcement search, walled. */
function planningHistoryReply(taskText: string, emptySearchSourceId: string): string {
  return JSON.stringify({
    formatVersion: 'planning-history-research-1',
    taskId: PH_TASK_ID,
    assignmentSha256: assignmentShaFrom(taskText),
    completion: 'complete',
    fieldSummaries: [
      {
        fieldId: PH_FIELD,
        outcome: 'no-records',
        findings: [],
        noRecordsSourceIds: [emptySearchSourceId],
        openQuestions: [],
        limitations: [
          'The code-enforcement search returned no cases; an empty search is not proof that none exist.',
        ],
      },
    ],
    comparables: [],
    excludedComparables: [],
    conflicts: [],
    limitations: [],
  });
}

// ─── PB-037: a case scout ────────────────────────────────────────────────────

const CS_FIELD = 'land_use.base_zoning_code';
const CS_QUESTION = 'What base zoning district applies to the parcel under the current ordinance?';

/** The assignment identities the scout's task letter states, as the model reads them. */
function scoutIdentities(taskText: string): {
  assignmentSha256: string;
  findingsId: string;
  createdAt: string;
  question: string;
} {
  const assignmentSha256 = assignmentShaFrom(taskText);
  const findingsId = /^findingsId: (.+)$/m.exec(taskText)?.[1];
  const createdAt = /^createdAt: (\S+) \(echo exactly\)$/m.exec(taskText)?.[1];
  const question = /restate it EXACTLY[^\n]*\n([^\n]+)\n/.exec(taskText)?.[1];
  if (findingsId === undefined || createdAt === undefined || question === undefined) {
    throw new Error(`scout task letter is missing its identities: ${taskText}`);
  }
  return { assignmentSha256, findingsId, createdAt, question };
}

// ─── The tests ───────────────────────────────────────────────────────────────

describe('PB-065: each research agent launches on the Claude runtime (stub transport)', () => {
  it('site-parcel researcher: launched, valid result accepted, and ingested through the PB-039 site-parcel kind', async () => {
    const { ws } = await siteParcelWorkspace();
    const { runtime, fetch } = await claudeRuntime(ws, SP_TASK_ID, siteParcelReply);
    try {
      const run = await runSiteParcelResearch(ws, runtime, {
        taskId: SP_TASK_ID,
        fieldIds: SP_FIELDS,
        retrievedOn: RETRIEVED_ON,
        now,
      });
      expect(run.status).toBe('completed');
      if (run.status !== 'completed') return;
      expect(run.assignment.tools).toEqual(['read']);
      expect(run.result.packets).toHaveLength(1);
      expect(run.result.packets[0]).toMatchObject({
        catalogRowId: 'parcel.apn',
        resolutionStatus: 'evidenced',
        value: '0123-456-789',
      });
      expect(run.usage.estimatedCostUsd).toBeGreaterThan(0);
      expect(existsSync(run.resultPath)).toBe(true);
      // One turn: the structured reply was accepted on the first response.
      expect(fetch).toHaveBeenCalledOnce();

      // The result carries into the evidence store through the PB-039 kind.
      const ingested = ingestResearchBatch(ws, SP_TASK_ID, {
        kind: 'site-parcel-result',
        proposals: run.proposals,
      });
      expect(ingested.kind).toBe('site-parcel-result');
      const store = readEvidenceStore(ws, SP_TASK_ID);
      expect(store.packets.map((packet) => packet.catalogRowId)).toEqual(['parcel.apn']);
      expect(store.evidence.map((item) => item.subjectId)).toEqual(['parcel.apn']);
    } finally {
      await runtime.close();
    }
  });

  it('document researcher: launched over the PB-022/PB-020 chain, valid result accepted', async () => {
    const { ws, notesSha, dispatchPath, extractionPath } = await documentTask();
    const { runtime, fetch } = await claudeRuntime(ws, DR_TASK_ID, (taskText) =>
      documentReply(taskText, notesSha),
    );
    try {
      const run = await runDocumentResearch(ws, runtime, {
        taskId: DR_TASK_ID,
        fieldIds: ['parcel.apn'],
        dispatchPath,
        extractionPath,
        retrievedOn: RETRIEVED_ON,
        now,
      });
      expect(run.status).toBe('completed');
      if (run.status !== 'completed') return;
      expect(run.assignment.documents.map((document) => document.documentId)).toEqual([
        'doc-notes',
      ]);
      expect(run.result.packets[0]).toMatchObject({
        catalogRowId: 'parcel.apn',
        resolutionStatus: 'evidenced',
        value: '987-654-321',
      });
      expect(run.usage.estimatedCostUsd).toBeGreaterThan(0);
      expect(existsSync(run.resultPath)).toBe(true);
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      await runtime.close();
    }
  });

  it('planning-history researcher: launched over the PB-024/PB-030 chain, valid result accepted', async () => {
    const { ws, historyPath } = await planningHistoryWorkspace();
    const emptySearch = readPlanningHistory(ws, PH_TASK_ID, historyPath).result;
    if (emptySearch.kind !== 'found' || emptySearch.emptySearches[0] === undefined) {
      throw new Error('fixture empty search missing');
    }
    const { runtime, fetch } = await claudeRuntime(ws, PH_TASK_ID, (taskText) =>
      planningHistoryReply(taskText, emptySearch.emptySearches[0]!.sourceId),
    );
    try {
      const run = await runPlanningHistoryResearch(ws, runtime, {
        taskId: PH_TASK_ID,
        fieldIds: [PH_FIELD],
        historyPath,
        historyQuestions: [
          'Which code-enforcement cases exist for the subject, and what were their outcomes?',
        ],
        retrievedOn: RETRIEVED_ON,
        now,
      });
      expect(run.status).toBe('completed');
      if (run.status !== 'completed') return;
      expect(run.result.fieldSummaries[0]).toMatchObject({
        fieldId: PH_FIELD,
        outcome: 'no-records',
      });
      expect(run.usage.estimatedCostUsd).toBeGreaterThan(0);
      expect(existsSync(run.resultPath)).toBe(true);
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      await runtime.close();
    }
  });

  it('case scout: launched with its assignment allowlist, valid findings accepted and published', async () => {
    const request = sponsorRequest();
    const ws = stakeholderWorkspace(() => roots.newRoot(), request);
    const { runtime, fetch } = await claudeRuntime(ws, request.taskId, (taskText) => {
      const { assignmentSha256, findingsId, createdAt, question } = scoutIdentities(taskText);
      return JSON.stringify({
        recordVersion: 1,
        findingsId,
        taskId: request.taskId,
        question,
        scoutedBy: 'zoning-scout',
        sourceCandidates: [
          {
            candidateId: 'cand-1',
            citation: 'Example Municipal Code 18.20.030 (2024)',
            publisher: 'City of Example',
            authority: 'municipal-code',
            relevance: 'Sets the base zoning district for the parcel.',
            retrievedOn: RETRIEVED_ON,
          },
        ],
        openQuestions: [],
        createdAt,
        assignmentSha256,
        fieldIds: [CS_FIELD],
        completion: 'complete',
        limitations: [],
        failures: [],
      });
    });
    try {
      const run = await runCaseScout(ws, runtime, {
        taskId: request.taskId,
        role: 'zoning-scout',
        question: CS_QUESTION,
        fieldIds: [CS_FIELD],
        tools: ['read'],
        retrievedOn: RETRIEVED_ON,
        now,
      });
      expect(run.status).toBe('completed');
      if (run.status !== 'completed') return;
      expect(run.completion).toBe('complete');
      expect(run.assignment.tools).toEqual(['read']);
      expect(run.resultRelativePath).toMatch(/^research\/scout-runs\/scout-[a-f0-9]{64}\.json$/);
      expect(existsSync(join(ws, run.resultRelativePath))).toBe(true);
      expect(run.handoff.proposals.sources).toHaveLength(1);
      expect(run.usage.estimatedCostUsd).toBeGreaterThan(0);
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      await runtime.close();
    }
  });
});
