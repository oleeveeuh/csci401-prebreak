/**
 * PB-069: the Lead command's own wiring (src/orchestration/lead-command.ts),
 * driven offline. The model is a stub transport that scripts each turn the
 * way an agent following the task text would; web pages come from a local
 * loopback server; the support reviewer is a stub or the real reviewer on a
 * fake transport. No request reaches a model provider and no public site is
 * contacted; every key is a dummy.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { Buffer } from 'node:buffer';
import {
  closeLeadRun,
  driveLeadRun,
  leadReceipt,
  leadRunFigures,
  planLeadDryRun,
  prepareLeadRun,
  reviewHoldback,
  type LeadRunOptions,
} from '../../src/orchestration/lead-command.js';
import {
  LEAD_RECEIPT_FILE,
  LeadRunError,
  budgetLimitsFromAuthorization,
  runLeadResearch,
  writeReceipt,
} from '../../src/orchestration/lead-run.js';
import {
  makeAgentDispatch,
  packetTaskId,
  realAgentDispatch,
} from '../../src/orchestration/lead-dispatch.js';
import { LeadRunBudget } from '../../src/orchestration/lead-run-budget.js';
import {
  LEAD_DEFAULT_ELAPSED_MINUTES,
  LEAD_LAUNCH,
  LEAD_RUN_CEILING,
  LEAD_RUNTIME,
  launchReserveUsd,
} from '../../src/orchestration/lead-launch-limits.js';
import { ClaudeHarnessRuntime } from '../../src/harness/claude-adapter.js';
import { documentSourceId } from '../../src/schemas/document-research.js';
import { LangfuseDiagnosticRecorder } from '../../src/orchestration/diagnostics-langfuse.js';
import type { LangfuseOtlpBody } from '../../src/orchestration/diagnostics-langfuse.js';
import { buildDocumentManifestFromDocuments } from '../../src/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import { readCapturedManifest } from '../../src/orchestration/source-capture.js';
import { readLeadPlan } from '../../src/orchestration/lead-plan.js';
import {
  initializeFieldCoverage,
  readFieldCoverage,
} from '../../src/orchestration/field-coverage.js';
import { makeResearchTools } from '../../src/tools/research-tools.js';
import { readArtifactJson } from '../../src/orchestration/task-artifacts.js';
import type { PassageSupportReviewer } from '../../src/evidence/verify-claims.js';
import { startLoopback, type LoopbackServer } from '../helpers/loopback-server.js';
import { tempRoots } from '../helpers/lead-fixtures.js';
import { pagedPdf } from '../helpers/paged-pdf.js';

const roots = tempRoots('pb069-');
const servers: LoopbackServer[] = [];
let realFetch: typeof globalThis.fetch;
let globalFetchCalls: string[] = [];
beforeEach(() => {
  // Nothing in the wiring may reach the network except through the injected
  // model transport and the loopback server.
  realFetch = globalThis.fetch;
  globalFetchCalls = [];
  const guarded: typeof globalThis.fetch = (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    globalFetchCalls.push(url);
    if (!url.startsWith('http://127.0.0.1:')) {
      throw new Error(`test network guard: refused ${url}`);
    }
    return realFetch(input, init);
  };
  globalThis.fetch = guarded;
});
afterEach(async () => {
  globalThis.fetch = realFetch;
  for (const server of servers.splice(0)) await server.close();
  roots.cleanupRoots();
});

const ON = '2026-11-21';
const now = () => new Date(`${ON}T12:00:00.000Z`);
const ZONING = 'land_use.base_zoning_name';
const APN = 'parcel.apn';
const ZONING_VALUE = 'RS-5 Residential Single Family';
const ZONING_LINE = `Parcel 0123-456-789 is zoned ${ZONING_VALUE}.`;
const APN_VALUE = '0123-456-789';
const APN_LINE = `Assessor parcel number ${APN_VALUE} is recorded for this site.`;

function buildWorkspace(taskId: string, fieldIds: string[]): { ws: string; bundle: string } {
  const bundle = roots.newRoot();
  writeFileSync(join(bundle, 'notes.md'), 'Pre-run notes.', 'utf8');
  const documents = [{ id: 'notes', name: 'notes', path: 'notes.md' }];
  const built = buildDocumentManifestFromDocuments({ taskId, documents }, bundle);
  if (!built.ok) throw new Error(JSON.stringify(built));
  const ws = initializeStakeholderWorkspace(
    {
      version: 1,
      taskId,
      objective: 'PB-069 Lead command test task',
      subject: {
        apn: APN_VALUE,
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

/** Pages the loopback server serves, one per field. */
function pages(lines: { zoning?: string[]; apn?: string[] } = {}) {
  const html = (body: string[]) =>
    ['<html><body>', '<h1>Example lookup</h1>', ...body, '</body></html>'].join('\n');
  return {
    '/zoning': {
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: html(lines.zoning ?? [`<p>${ZONING_LINE}</p>`]),
    },
    '/apn': {
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      body: (lines.apn ?? ['Assessor record', APN_LINE]).join('\n'),
    },
  };
}

interface ScriptOptions {
  server: LoopbackServer;
  taskId: string;
  /** Usage every turn reports. */
  usage?: { input_tokens: number; output_tokens: number };
  /** Page through the saved copy before answering (the oversized-page test). */
  pageThrough?: boolean;
  /** Called after each reply is built. */
  onTurn?: (turn: { field: string; index: number }) => void;
  /** Reply as the task text asks: no Lead-owned fields, sources as bare ids. */
  shortReply?: boolean;
}

interface Turn {
  field: string;
  bytes: number;
  body: { model: string; system: string; messages: unknown[]; tools?: unknown[] };
}

/**
 * A stub model that follows the task text: fetch the field's page, (page
 * through the saved copy when asked), then reply with one Research Packet
 * citing the captured page by line, exactly as the task text says.
 */
function scriptedModel(options: ScriptOptions) {
  const turns: Turn[] = [];
  const usage = options.usage ?? { input_tokens: 1500, output_tokens: 400 };
  const transport: typeof globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Turn['body'];
    const first = body.messages[0] as { content: string };
    const field = /Field: (\S+)\./.exec(first.content)?.[1] ?? 'unknown';
    const bytes = Buffer.byteLength(
      body.system + JSON.stringify(body.messages) + JSON.stringify(body.tools ?? []),
      'utf8',
    );
    turns.push({ field, bytes, body });
    const index = turns.filter(
      (turn) => turn.field === field && turn.body.messages.length === body.messages.length,
    ).length;
    void index;
    const results = body.messages
      .filter(
        (m): m is { role: string; content: { type: string; content: string }[] } =>
          Array.isArray((m as { content: unknown }).content) &&
          (m as { role: string }).role === 'user',
      )
      .map((m) => JSON.parse(m.content[0]!.content) as Record<string, unknown>);
    const reply = (content: unknown[], stop: string) =>
      new Response(
        JSON.stringify({
          id: `msg_${turns.length}`,
          type: 'message',
          role: 'assistant',
          model: body.model,
          stop_reason: stop,
          content,
          usage,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    const tool = (name: string, input: unknown) =>
      reply([{ type: 'tool_use', id: `toolu_${turns.length}`, name, input }], 'tool_use');
    const path = field === ZONING ? '/zoning' : '/apn';
    const target = field === ZONING ? ZONING_LINE : APN_LINE;
    const value = field === ZONING ? ZONING_VALUE : APN_VALUE;
    options.onTurn?.({ field, index: results.length });
    if (results.length === 0) return tool('web_fetch', { url: `${options.server.url}${path}` });
    const fetched = results[0] as {
      captured: {
        storedPath: string;
        cite: { source: { sourceId: string }; locatorPrefix: string };
      };
      window: { next: { startLine: number; startChar: number } | null };
    };
    if (options.pageThrough === true && results.length === 1) {
      return tool('read', {
        path: fetched.captured.storedPath,
        startLine: fetched.window.next!.startLine,
      });
    }
    if (options.pageThrough === true && results.length === 2) {
      return tool('read', { path: fetched.captured.storedPath, find: 'is zoned' });
    }
    // Find the cited line in the numbered text the tools handed back.
    const shown = results
      .flatMap((r) => String((r as { text: string | null }).text ?? '').split('\n'))
      .find((line) => line.includes(target));
    if (shown === undefined) throw new Error(`the stub model never saw "${target}"`);
    const lineNumber = Number(shown.split('\t')[0]);
    const cite = fetched.captured.cite;
    const locator = `${cite.locatorPrefix}line:${lineNumber}`;
    const packet = {
      packetVersion: 1,
      packetId: `packet-${field}-${turns.length}`,
      task: {
        taskId: packetTaskId(options.taskId, field),
        catalogRowId: field,
        question: `Research ${field}`,
        jurisdictions: ['City of Example'],
        assignedRole: 'scout',
        createdAt: ON,
      },
      catalogRowId: field,
      value,
      resolutionStatus: 'evidenced',
      proposedFacts: [
        {
          factId: 'fact-1',
          value,
          supportingPassage: target,
          supportingLocator: locator,
          sourceId: cite.source.sourceId,
          claimType: 'document-extract',
          derivation: 'source-extracted-value',
        },
      ],
      sources: [cite.source],
      supportingPassages: [
        { factId: 'fact-1', sourceId: cite.source.sourceId, passage: target, locator },
      ],
      usage: { toolCalls: results.length, elapsedMs: 0 },
      producedAt: ON,
    };
    if (options.shortReply === true) {
      const {
        packetVersion: _v,
        packetId: _id,
        task: _task,
        usage: _usage,
        producedAt: _at,
        ...research
      } = packet;
      // A slipped copy of the passage list, as a live reply sent: the Lead
      // rebuilds the list from the facts, so the packet still ingests.
      const text = JSON.stringify({
        ...research,
        sources: [cite.source.sourceId],
        supportingPassages: [
          { factId: 'fact-1', sourceId: cite.source.sourceId, passage: target, locator: 'line:1' },
        ],
      });
      return reply(
        [
          {
            type: 'text',
            text: `\`\`\`json
${text}
\`\`\``,
          },
        ],
        'end_turn',
      );
    }
    return reply([{ type: 'text', text: JSON.stringify(packet) }], 'end_turn');
  };
  return { transport, turns };
}

function countingReviewer(): PassageSupportReviewer & { calls: string[] } {
  const calls: string[] = [];
  return {
    name: 'stub-reviewer',
    version: '1',
    calls,
    reviewSupport: (request) => {
      calls.push(`${request.fieldId}|${request.passage}`);
      return { outcome: 'supports', rationale: 'stub' };
    },
  };
}

const authorization = (overrides: Partial<{ ceilingUsd: number; maxRequests: number }> = {}) => ({
  ceilingUsd: 2,
  maxRequests: 40,
  authorizedBy: 'pb069-test',
  date: ON,
  ...overrides,
});

async function startPages(lines?: Parameters<typeof pages>[0]): Promise<LoopbackServer> {
  const server = await startLoopback(pages(lines));
  servers.push(server);
  return server;
}

function baseOptions(
  ws: string,
  bundle: string,
  transport: typeof globalThis.fetch,
  extra: Partial<LeadRunOptions> = {},
): LeadRunOptions {
  return {
    workspacePath: ws,
    bundleRoot: bundle,
    authorization: authorization(),
    apiKey: 'test-only-dummy-key',
    elapsedMs: 30 * 60_000,
    runDate: ON,
    now,
    modelFetch: transport,
    testing: { allowLoopback: true, searchEndpointPrefix: 'http://127.0.0.1:9/search?q=' },
    ...extra,
  };
}

/** Sum of the recorded turns, field by field. */
function sumTurns(budget: LeadRunBudget) {
  const turns = budget.recordedTurns();
  return {
    requests: turns.length,
    inputTokens: turns.reduce((sum, turn) => sum + turn.inputTokens, 0),
    outputTokens: turns.reduce((sum, turn) => sum + turn.outputTokens, 0),
    toolCalls: turns.reduce((sum, turn) => sum + turn.toolCalls, 0),
    estimatedCostUsd:
      Math.round(turns.reduce((sum, turn) => sum + turn.estimatedCostUsd, 0) * 1e6) / 1e6,
  };
}

/**
 * PB-071: a stub model that fetches a PDF, reads the page after the first
 * with `read`, and replies with a packet citing that page by `page:<n>`, all
 * inside one launch.
 */
function pdfScriptedModel(server: LoopbackServer, taskId: string) {
  const turns: unknown[] = [];
  const toolResults: Record<string, unknown>[] = [];
  const transport: typeof globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: unknown[] };
    turns.push(body);
    const results = body.messages
      .filter(
        (m): m is { role: string; content: { type: string; content: string }[] } =>
          Array.isArray((m as { content: unknown }).content) &&
          (m as { role: string }).role === 'user',
      )
      .map((m) => JSON.parse(m.content[0]!.content) as Record<string, unknown>);
    toolResults.splice(0, toolResults.length, ...results);
    const reply = (content: unknown[], stop: string) =>
      new Response(
        JSON.stringify({
          id: `msg_${turns.length}`,
          type: 'message',
          role: 'assistant',
          model: body.model,
          stop_reason: stop,
          content,
          usage: { input_tokens: 1500, output_tokens: 400 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    const tool = (name: string, input: unknown) =>
      reply([{ type: 'tool_use', id: `toolu_${turns.length}`, name, input }], 'tool_use');
    if (results.length === 0) return tool('web_fetch', { url: `${server.url}/zoning.pdf` });
    const fetched = results[0] as {
      captured: {
        storedPath: string;
        cite: { source: { sourceId: string }; locatorPrefix: string };
      };
      pdf: { nextPage: number };
    };
    if (results.length === 1) {
      return tool('read', { path: fetched.captured.storedPath, page: fetched.pdf.nextPage });
    }
    const read = results[1] as { text: string; pdf: { locator: string } };
    if (!read.text.includes(ZONING_LINE)) throw new Error('the stub model never read the line');
    const cite = fetched.captured.cite;
    const locator = `${cite.locatorPrefix}${read.pdf.locator}`;
    const packet = {
      packetVersion: 1,
      packetId: `packet-pdf-${turns.length}`,
      task: {
        taskId: packetTaskId(taskId, ZONING),
        catalogRowId: ZONING,
        question: `Research ${ZONING}`,
        jurisdictions: ['City of Example'],
        assignedRole: 'scout',
        createdAt: ON,
      },
      catalogRowId: ZONING,
      value: ZONING_VALUE,
      resolutionStatus: 'evidenced',
      proposedFacts: [
        {
          factId: 'fact-1',
          value: ZONING_VALUE,
          supportingPassage: ZONING_LINE,
          supportingLocator: locator,
          sourceId: cite.source.sourceId,
          claimType: 'document-extract',
          derivation: 'source-extracted-value',
        },
      ],
      sources: [cite.source],
      supportingPassages: [
        { factId: 'fact-1', sourceId: cite.source.sourceId, passage: ZONING_LINE, locator },
      ],
      usage: { toolCalls: results.length, elapsedMs: 0 },
      producedAt: ON,
    };
    return reply([{ type: 'text', text: JSON.stringify(packet) }], 'end_turn');
  };
  return { transport, turns, toolResults };
}

describe('PB-071: a PDF read in the launch that fetched it', () => {
  it('fetches a loopback PDF, reads a page, cites it by page, and the claim verifies', async () => {
    const taskId = 'pb071-e2e';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING]);
    const server = await startLoopback({
      '/zoning.pdf': {
        headers: { 'content-type': 'application/pdf' },
        body: pagedPdf([
          ['City of Example Zoning Ordinance', 'Chapter 1 General provisions.'],
          ['Chapter 2 Zoning map designations.', ZONING_LINE],
          ['Chapter 3 Development standards.'],
        ]),
      },
    });
    servers.push(server);
    const model = pdfScriptedModel(server, taskId);
    const reviewer = countingReviewer();
    const prepared = await prepareLeadRun(
      baseOptions(ws, bundle, model.transport, { supportReviewer: reviewer }),
    );
    const end = await driveLeadRun(prepared);
    await closeLeadRun(prepared);
    if (end.outcome === 'failed') throw new Error(end.error);

    // One launch: fetch, read page 2, answer.
    expect(end.outcome).toBe('finished');
    expect(end.figures.launches).toBe(1);
    expect(model.turns).toHaveLength(3);
    expect(end.figures.toolCalls).toBe(2);
    expect(server.requests.map((request) => request.path)).toEqual(['/zoning.pdf']);
    const [fetched, read] = model.toolResults as [
      { pdf: { page: number; locator: string } },
      { text: string; pdf: { page: number; locator: string } },
    ];
    expect(fetched.pdf).toMatchObject({ page: 1, locator: 'page:1' });
    expect(read.pdf).toMatchObject({ page: 2, locator: 'page:2' });

    // The claim cites page 2, and verification confirms it with the reviewer.
    const verification = readArtifactJson(resolve(ws), end.result.verificationPath!) as {
      subjects: { subjectId: string; verdict: string }[];
    };
    expect(verification.subjects.find((s) => s.subjectId === ZONING)?.verdict).toBe('verified');
    expect(reviewer.calls).toEqual([`${ZONING}|${ZONING_LINE}`]);
    expect(end.result.researchResultPath).toMatch(/^output\/research-result-/);
    expect(globalFetchCalls.every((url) => url.startsWith(server.url))).toBe(true);
  });
});

describe('PB-069: the Lead command wiring, end to end', () => {
  it('fetches a loopback page with a tool, captures and extracts it, and verifies the cited claim', async () => {
    const taskId = 'pb069-e2e';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING]);
    const server = await startPages();
    const model = scriptedModel({ server, taskId });
    const reviewer = countingReviewer();
    const prepared = await prepareLeadRun(
      baseOptions(ws, bundle, model.transport, { supportReviewer: reviewer }),
    );
    const end = await driveLeadRun(prepared);
    await closeLeadRun(prepared);
    if (end.outcome === 'failed') throw new Error(end.error);

    // Every launch sent; one tool call ran against the loopback page.
    expect(end.outcome).toBe('finished');
    expect(end.figures.launches).toBe(1);
    expect(end.figures.launchesThatSent).toBe(1);
    expect(model.turns).toHaveLength(2);
    expect(end.figures.toolCalls).toBe(1);
    expect(server.requests.map((request) => request.path)).toEqual(['/zoning']);

    // The page was captured (PB-064) and extracted for verification. The
    // request's own document is registered beside it as a copy "supplied
    // with the request", never as a fetch.
    const manifest = readCapturedManifest(ws, taskId);
    const fetchedEntries = manifest.entries.filter((entry) => entry.supplied === undefined);
    expect(fetchedEntries).toHaveLength(1);
    expect(manifest.entries.filter((entry) => entry.supplied !== undefined)).toEqual([
      expect.objectContaining({
        displayName: 'notes',
        url: 'urn:prebreak:request-document:notes',
        supplied: expect.objectContaining({
          how: 'supplied with the request',
          by: 'the research request',
        }),
      }),
    ]);
    const extraction = readArtifactJson(resolve(ws), end.result.extractionPath) as {
      captured?: { baseline: { documentId: string }; status: string }[];
    };
    const fetchedExtraction = extraction.captured?.find(
      (r) => r.baseline.documentId === fetchedEntries[0]!.documentId,
    );
    expect(extraction.captured?.map((r) => r.baseline.documentId).sort()).toEqual(
      manifest.entries.map((entry) => entry.documentId).sort(),
    );
    expect(fetchedExtraction?.status).toBe('success');

    // The packet was accepted and ingested, and its claim verified.
    expect(end.result.coverage.completed).toBe(1);
    const verification = readArtifactJson(resolve(ws), end.result.verificationPath!) as {
      subjects: { subjectId: string; verdict: string }[];
    };
    expect(verification.subjects.find((s) => s.subjectId === ZONING)?.verdict).toBe('verified');
    expect(end.result.researchResultPath).toMatch(/^output\/research-result-/);
    expect(end.result.finalVerificationReviewed).toBe(true);
    expect(reviewer.calls).toEqual([`${ZONING}|${ZONING_LINE}`]);
    // Only the loopback page was fetched through the global transport.
    expect(globalFetchCalls.every((url) => url.startsWith(server.url))).toBe(true);
  });

  it('verifies a fenced reply that cites its page by source id, leaves out the Lead-owned fields, and slips its passage copy', async () => {
    const taskId = 'lead-short-reply';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING]);
    const server = await startPages();
    const model = scriptedModel({ server, taskId, shortReply: true });
    const prepared = await prepareLeadRun(
      baseOptions(ws, bundle, model.transport, { supportReviewer: countingReviewer() }),
    );
    const end = await driveLeadRun(prepared);
    await closeLeadRun(prepared);
    if (end.outcome === 'failed') throw new Error(end.error);
    expect(end.result.coverage.completed).toBe(1);
    const verification = readArtifactJson(resolve(ws), end.result.verificationPath!) as {
      subjects: { subjectId: string; verdict: string }[];
    };
    expect(verification.subjects.find((s) => s.subjectId === ZONING)?.verdict).toBe('verified');
  });

  it('answers a page larger than the conversation cap in windows, and the launch is not refused', async () => {
    const taskId = 'pb069-oversized';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING]);
    const filler = Array.from(
      { length: 1200 },
      (_, i) =>
        `<p>Row ${i + 1}: unrelated municipal text that fills the page to a large size.</p>`,
    );
    filler.splice(450, 0, `<p>${ZONING_LINE}</p>`);
    const server = await startPages({ zoning: filler });
    const model = scriptedModel({ server, taskId, pageThrough: true });
    const prepared = await prepareLeadRun(
      baseOptions(ws, bundle, model.transport, { supportReviewer: countingReviewer() }),
    );
    const end = await driveLeadRun(prepared);
    await closeLeadRun(prepared);
    if (end.outcome === 'failed') throw new Error(end.error);
    expect(end.outcome).toBe('finished');

    // fetch, next window, find, answer: four turns, every one under the cap.
    expect(model.turns).toHaveLength(4);
    for (const turn of model.turns)
      expect(turn.bytes).toBeLessThanOrEqual(LEAD_RUNTIME.maxInputBytes);
    const results = model.turns[3]!.body.messages.filter(
      (m) =>
        Array.isArray((m as { content: unknown }).content) &&
        (m as { role: string }).role === 'user',
    ).map(
      (m) =>
        JSON.parse((m as { content: { content: string }[] }).content[0]!.content) as {
          text: string;
          window: {
            startLine: number;
            totalBytes: number;
            next: { startLine: number } | null;
            matchLines?: number[];
          };
        },
    );
    const [fetched, next, found] = results;
    expect(fetched!.window.totalBytes).toBeGreaterThan(LEAD_RUNTIME.maxInputBytes);
    expect(Buffer.byteLength(fetched!.text, 'utf8')).toBeLessThanOrEqual(4_000);
    expect(next!.window.startLine).toBe(fetched!.window.next!.startLine);
    // The page is read as its readable text: the markup line is dropped, so
    // one heading line precedes the 600 rows and the zoning line is line 452.
    expect(found!.window.matchLines).toContain(452);
    const verification = readArtifactJson(resolve(ws), end.result.verificationPath!) as {
      subjects: { subjectId: string; verdict: string }[];
    };
    expect(verification.subjects.find((s) => s.subjectId === ZONING)?.verdict).toBe('verified');
  });
});

describe('PB-065: a scout candidate source becomes a finding in the research result', () => {
  it('captures both fetched pages, ingests the accepted packets, and compiles verified findings', async () => {
    const taskId = 'pb065-scout-through';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING, APN]);
    const server = await startPages();
    const model = scriptedModel({ server, taskId });
    const reviewer = countingReviewer();
    const prepared = await prepareLeadRun(
      baseOptions(ws, bundle, model.transport, { supportReviewer: reviewer }),
    );
    const end = await driveLeadRun(prepared);
    await closeLeadRun(prepared);
    if (end.outcome === 'failed') throw new Error(end.error);
    expect(end.outcome).toBe('finished');

    // Each scout launch fetched one candidate source, captured by PB-064
    // (beside the request document's "supplied with the request" copy).
    const manifest = readCapturedManifest(ws, taskId);
    expect(manifest.entries.filter((entry) => entry.supplied === undefined)).toHaveLength(2);
    const sourceIdFor = (suffix: string): string => {
      const entry = manifest.entries.find((e) => e.url.endsWith(suffix));
      if (entry === undefined) throw new Error(`no captured entry for ${suffix}`);
      return documentSourceId(taskId, entry.documentId);
    };

    // The candidate sources ARE the findings' sources in the saved result.
    const result = readArtifactJson(resolve(ws), end.result.researchResultPath!) as {
      output: {
        dossierPatches: {
          facts: {
            status: string;
            fieldId: string;
            value: { kind: string; value: string };
            sourceIds: string[];
          }[];
        }[];
      };
    };
    const findings = result.output.dossierPatches.flatMap((patch) => patch.facts);
    expect(findings.map((f) => [f.fieldId, f.status, f.value.value])).toEqual([
      [ZONING, 'evidenced', ZONING_VALUE],
      [APN, 'evidenced', APN_VALUE],
    ]);
    expect(findings.map((f) => f.sourceIds)).toEqual([
      [sourceIdFor('/zoning')],
      [sourceIdFor('/apn')],
    ]);

    // Each claim has a verification record, and both verify.
    const verification = readArtifactJson(resolve(ws), end.result.verificationPath!) as {
      subjects: { subjectId: string; verdict: string }[];
    };
    for (const fieldId of [ZONING, APN]) {
      expect(verification.subjects.find((s) => s.subjectId === fieldId)?.verdict).toBe('verified');
    }
    expect(reviewer.calls).toEqual([`${ZONING}|${ZONING_LINE}`, `${APN}|${APN_LINE}`]);
  });
});

describe('PB-074: the optional trace', () => {
  it('shows every launch, turn, tool call, and review on one trace, with no key, path, or reply content', async () => {
    const taskId = 'pb074-trace';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING, APN]);
    const server = await startPages();
    const model = scriptedModel({ server, taskId });
    const bodies: string[] = [];
    // The Langfuse recorder as the CLI builds it, with the network captured:
    // every POST body is kept for the assertions below.
    const recorder = new LangfuseDiagnosticRecorder({
      publicKey: 'pk-lf-test',
      secretKey: 'sk-lf-test',
      fetch: async (_url, init) => {
        bodies.push(String(init?.body));
        return new Response('{}', { status: 200 });
      },
      redactRoots: [ws, bundle],
      batchSize: 1000,
      maxBuffered: 1000,
      trace: { name: 'lead-run', sessionId: taskId, tags: ['live', 'lead'] },
    });
    const reviewer = countingReviewer();
    const prepared = await prepareLeadRun(
      baseOptions(ws, bundle, model.transport, {
        supportReviewer: reviewer,
        diagnostics: recorder,
        runId: `lead-${ON}`,
      }),
    );
    const end = await driveLeadRun(prepared);
    await closeLeadRun(prepared);
    if (end.outcome === 'failed') throw new Error(end.error);
    expect(end.outcome).toBe('finished');

    // Two launches, each with a fetch turn and a reply turn; one claim each
    // was reviewed.
    expect(end.figures.launches).toBe(2);
    expect(model.turns).toHaveLength(4);
    expect(end.figures.toolCalls).toBe(2);
    expect(reviewer.calls).toHaveLength(2);

    const stats = await recorder.flush();
    expect(stats.dropped).toBe(0);
    expect(stats.rejected).toBe(0);
    expect(stats.sent).toBeGreaterThan(0);

    // Flatten every exported OTLP span.
    const spans = bodies
      .flatMap((body) => JSON.parse(body) as LangfuseOtlpBody)
      .flatMap((parsed) => parsed.resourceSpans)
      .flatMap((resource) => resource.scopeSpans)
      .flatMap((scope) => scope.spans) as {
      traceId: string;
      name: string;
      attributes: { key: string; value: Record<string, unknown> }[];
    }[];
    const attr = (
      span: { attributes: { key: string; value: Record<string, unknown> }[] },
      key: string,
    ) => span.attributes.find((attribute) => attribute.key === key)?.value;

    // One trace per run: every span of the run shares the run's trace id.
    expect(new Set(spans.map((span) => span.traceId))).toHaveLength(1);

    // Launches: the Lead step's delegation events exported as spans.
    const launchSpans = spans.filter((span) =>
      span.attributes.some(
        (attribute) =>
          attribute.key === 'langfuse.observation.metadata.event' &&
          JSON.stringify(attribute.value).includes('lead.step.delegation-started'),
      ),
    );
    expect(launchSpans).toHaveLength(2);

    // Turns: one generation per Messages request, model and usage named.
    const turnSpans = spans.filter((span) => span.name === 'lead-turn-model-call');
    expect(turnSpans).toHaveLength(4);
    for (const span of turnSpans) {
      expect(attr(span, 'langfuse.observation.model.name')).toEqual({
        stringValue: 'claude-sonnet-5-5',
      });
      expect(JSON.stringify(span.attributes)).toContain('usage_details');
    }
    // Tool calls: one event observation per executed call, named by code.
    const toolSpans = spans.filter((span) => span.name === 'lead.launch.tool-call-completed');
    expect(toolSpans).toHaveLength(2);
    // Reviews: the wrapped reviewer exported as generations on the same trace.
    const reviewSpans = spans.filter((span) => span.name === 'support-review-model-call');
    expect(reviewSpans).toHaveLength(2);

    // Safety: no key material, no absolute path, no model content.
    const raw = bodies.join('\n');
    expect(raw).not.toContain('test-only-dummy-key');
    expect(raw).not.toContain('pk-lf-test');
    expect(raw).not.toContain('sk-lf-test');
    expect(raw).not.toContain(ws);
    expect(raw).not.toContain(bundle);
    expect(raw).not.toContain(ZONING_LINE);
    expect(raw).not.toContain(ZONING_VALUE);
    expect(raw).not.toContain('Research one site-dossier field');

    // Content capture off by default: no generation carried an input side of
    // prompt text (the content channel never delivered one).
    for (const span of [...turnSpans, ...reviewSpans]) {
      const input = attr(span, 'langfuse.observation.input');
      expect(JSON.stringify(input)).not.toContain('systemPrompt');
    }
  });
});

describe('PB-069: a wiring error is not a spent budget', () => {
  it('refuses a run with no tool registered before anything is sent', async () => {
    const taskId = 'pb069-no-tools';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING]);
    let sent = 0;
    const transport: typeof globalThis.fetch = async () => {
      sent += 1;
      throw new Error('must not be called');
    };
    const refusal = prepareLeadRun(
      baseOptions(ws, bundle, transport, { testing: { registerNoTools: true } }),
    );
    await expect(refusal).rejects.toBeInstanceOf(LeadRunError);
    await expect(refusal).rejects.toMatchObject({ code: 'configuration' });
    expect(sent).toBe(0);
    expect(readLeadPlan(ws)).toBeUndefined();
  });

  it('refuses a run whose launches miss a loop bound before anything is sent', async () => {
    const taskId = 'pb069-missing-bound';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING]);
    let sent = 0;
    const transport: typeof globalThis.fetch = async () => {
      sent += 1;
      throw new Error('must not be called');
    };
    const refusal = prepareLeadRun(
      baseOptions(ws, bundle, transport, {
        testing: {
          limitsOverride: (limits) => {
            const { maxToolCalls: _dropped, ...rest } = limits;
            void _dropped;
            return rest;
          },
        },
      }),
    );
    await expect(refusal).rejects.toMatchObject({
      code: 'configuration',
      message: expect.stringContaining('maxToolCalls'),
    });
    expect(sent).toBe(0);
  });

  for (const scenario of ['missing bound', 'no tool registered'] as const) {
    it(`stops at the launch with a configuration error and no step counted (${scenario})`, async () => {
      const taskId = `pb069-adapter-${scenario.replace(/ /g, '-')}`;
      const { ws, bundle } = buildWorkspace(taskId, [ZONING, APN]);
      const { limits, maxRequests } = budgetLimitsFromAuthorization(authorization(), 30 * 60_000);
      const budget = new LeadRunBudget(limits, maxRequests);
      let sent = 0;
      const runtime = new ClaudeHarnessRuntime(ws, {
        apiKey: 'test-only-dummy-key',
        budget,
        config: { maxRequests: 40, maxTotalCostUsd: 2, maxInputBytes: 32_768 },
        fetch: async () => {
          sent += 1;
          throw new Error('must not be called');
        },
      });
      if (scenario === 'missing bound') {
        for (const tool of makeResearchTools({ workspaceRoot: ws, capture: () => {} })) {
          runtime.registerTool(tool);
        }
      }
      await runtime.start({ taskId });
      const dispatch =
        scenario === 'missing bound'
          ? makeAgentDispatch({
              runBudget: budget,
              limitsOverride: ({ maxRequests: _r, ...rest }) => {
                void _r;
                return rest;
              },
            })
          : realAgentDispatch;
      const run = runLeadResearch(ws, {
        runtime,
        taskId,
        inputBundleRoot: bundle,
        budgetLimits: limits,
        runBudget: budget,
        dispatch,
        verifiedOn: ON,
        now,
      });
      await expect(run).rejects.toMatchObject({ name: 'LeadRunError', code: 'configuration' });
      await runtime.close();
      expect(sent).toBe(0);
      // The attempt was undone: the field is pending again and its step was
      // never counted as an attempt; nothing was spent.
      const plan = readLeadPlan(ws)!;
      expect(plan.steps.every((step) => step.attempts === 0 && step.status === 'planned')).toBe(
        true,
      );
      expect(readFieldCoverage(ws).records.every((record) => record.state === 'pending')).toBe(
        true,
      );
      expect(plan.budget.totals.estimatedCostUsd).toBe(0);
      expect(budget.snapshot().counters.requests).toBe(0);
    });
  }
});

describe('review fix: time is held back for the final review', () => {
  it('holds back 15 s per review, at most a quarter of the run time', () => {
    expect(reviewHoldback('claude-sonnet-5-5', 22, 160, 90 * 60_000).elapsedMs).toBe(330_000);
    // A quarter of a 60-second run is 15 s, below 2 × 15 s.
    expect(reviewHoldback('claude-sonnet-5-5', 2, 40, 60_000).elapsedMs).toBe(15_000);
    expect(reviewHoldback('claude-sonnet-5-5', 0, 40, 60_000).elapsedMs).toBe(0);
  });

  it('sizes each launch to the time left less the holdback, and only with a reviewer', async () => {
    for (const withReviewer of [true, false]) {
      const taskId = `time-holdback-${withReviewer}`;
      const { ws, bundle } = buildWorkspace(taskId, [ZONING, APN]);
      const server = await startPages();
      const model = scriptedModel({ server, taskId });
      const launchElapsed: number[] = [];
      // The preflight also calls the override (with the unlowered bounds);
      // only the launches' own sizing is recorded.
      let driving = false;
      const prepared = await prepareLeadRun(
        baseOptions(ws, bundle, model.transport, {
          supportReviewer: withReviewer ? countingReviewer() : null,
          // A 60-second run: two reviews hold back min(30 s, 15 s).
          elapsedMs: 60_000,
          testing: {
            allowLoopback: true,
            searchEndpointPrefix: 'http://127.0.0.1:9/search?q=',
            limitsOverride: (limits) => {
              if (driving) launchElapsed.push(limits.maxElapsedMs);
              return limits;
            },
          },
        }),
      );
      expect(prepared.holdback.elapsedMs).toBe(withReviewer ? 15_000 : 0);
      driving = true;
      const end = await driveLeadRun(prepared);
      await closeLeadRun(prepared);
      expect(end.outcome).toBe('finished');
      expect(launchElapsed.length).toBeGreaterThan(0);
      // The first launch: 60 s of run time (nothing spent yet), less the
      // holdback; under LEAD_LAUNCH.maxElapsedMs either way.
      expect(launchElapsed[0]).toBe(withReviewer ? 45_000 : 60_000);
      for (const elapsed of launchElapsed)
        expect(elapsed).toBeLessThanOrEqual(withReviewer ? 45_000 : 60_000);
    }
  });

  it('raises the per-launch wall clock to 300 s, within the adapter maximum', () => {
    expect(LEAD_RUNTIME.maxElapsedMs).toBe(300_000);
    expect(LEAD_LAUNCH.maxElapsedMs).toBe(300_000);
    expect(LEAD_DEFAULT_ELAPSED_MINUTES).toBe(90);
  });
});

describe('PB-069: one budget, each turn counted once', () => {
  it('records every turn once: the totals, the receipt, and the sum of the turns agree', async () => {
    const taskId = 'pb069-totals';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING, APN]);
    const server = await startPages();
    const model = scriptedModel({ server, taskId });
    const prepared = await prepareLeadRun(
      baseOptions(ws, bundle, model.transport, { supportReviewer: countingReviewer() }),
    );
    const end = await driveLeadRun(prepared);
    await closeLeadRun(prepared);
    expect(end.outcome).toBe('finished');
    const sums = sumTurns(prepared.runBudget);
    expect(sums.requests).toBe(model.turns.length);
    expect(end.figures).toMatchObject({
      requests: sums.requests,
      inputTokens: sums.inputTokens,
      outputTokens: sums.outputTokens,
      toolCalls: sums.toolCalls,
      estimatedCostUsd: sums.estimatedCostUsd,
    });
    // Each turn reported 1,500 + 400 tokens: exactly once each.
    expect(sums.inputTokens).toBe(1_500 * model.turns.length);
    // The Lead's saved plan carries the same totals (nothing double-counted).
    const plan = readLeadPlan(ws)!;
    expect(plan.budget.totals.inputTokens).toBe(sums.inputTokens);
    expect(plan.budget.totals.estimatedCostUsd).toBeCloseTo(sums.estimatedCostUsd, 6);
    // The receipt's figures are the budget's.
    const receipt = leadReceipt(prepared, end, now().toISOString());
    expect(receipt['spent']).toEqual(leadRunFigures(prepared.runBudget));
    writeReceipt(ws, receipt);
    const written = JSON.parse(readFileSync(join(ws, LEAD_RECEIPT_FILE), 'utf8')) as {
      outcome: string;
      spent: unknown;
    };
    expect(written).toMatchObject({ outcome: 'finished', spent: end.figures });
  });

  it('continues the same totals when an interrupted run is resumed', async () => {
    const taskId = 'pb069-resume';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING, APN]);
    const server = await startPages();
    const controller = new AbortController();
    const first = scriptedModel({
      server,
      taskId,
      // Ctrl+C while the first field's answer is being written: the run
      // stops before the next step.
      onTurn: ({ index }) => {
        if (index === 1) controller.abort();
      },
    });
    const one = await prepareLeadRun(
      baseOptions(ws, bundle, first.transport, { supportReviewer: countingReviewer() }),
    );
    const stopped = await driveLeadRun(one, { signal: controller.signal });
    await closeLeadRun(one);
    expect(stopped.outcome).toBe('interrupted');
    expect(stopped.figures.requests).toBe(2);
    if (stopped.outcome === 'interrupted')
      expect(stopped.result.finalVerificationReviewed).toBe(false);

    const second = scriptedModel({ server, taskId });
    const reviewer = countingReviewer();
    const two = await prepareLeadRun(
      baseOptions(ws, bundle, second.transport, { supportReviewer: reviewer }),
    );
    const resumed = await driveLeadRun(two);
    await closeLeadRun(two);
    expect(resumed.outcome).toBe('finished');
    // The second drive launched only the field the first did not finish,
    // and its totals continue the first drive's.
    expect(new Set(second.turns.map((turn) => turn.field))).toEqual(new Set([APN]));
    expect(resumed.figures.requests).toBe(first.turns.length + second.turns.length);
    expect(resumed.figures.launches).toBe(2);
    const allCost =
      sumTurns(one.runBudget).estimatedCostUsd + sumTurns(two.runBudget).estimatedCostUsd;
    expect(resumed.figures.estimatedCostUsd).toBeCloseTo(allCost, 6);
    expect(resumed.figures.inputTokens).toBe(1_500 * (first.turns.length + second.turns.length));
    // The final review ran once, in the resumed drive, once per claim.
    expect([...reviewer.calls].sort()).toEqual(
      [`${APN}|${APN_LINE}`, `${ZONING}|${ZONING_LINE}`].sort(),
    );
  });

  it('stops at the request cap with a receipt', async () => {
    const taskId = 'pb069-request-cap';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING, APN]);
    const server = await startPages();
    const model = scriptedModel({ server, taskId });
    const prepared = await prepareLeadRun(
      baseOptions(ws, bundle, model.transport, {
        authorization: authorization({ maxRequests: 3 }),
        supportReviewer: null,
      }),
    );
    const end = await driveLeadRun(prepared);
    await closeLeadRun(prepared);
    expect(end.outcome).toBe('budget-exhausted');
    expect(end.figures.requests).toBe(3);
    expect(model.turns).toHaveLength(3);
    const receipt = leadReceipt(prepared, end, now().toISOString());
    expect(receipt).toMatchObject({ outcome: 'budget-exhausted', spent: { requests: 3 } });
  });

  it('PB-072: a run whose measured cost is far below its reservations is not stopped by them', async () => {
    const taskId = 'pb072-cheap';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING, APN]);
    const server = await startPages();
    // Every turn measures one input and one output token.
    const model = scriptedModel({ server, taskId, usage: { input_tokens: 1, output_tokens: 1 } });
    // Four turns (two per field) reserve about $0.07 each: about $0.28 in
    // all, more than this ceiling. Counted by measured cost they fit.
    const ceilingUsd = 0.2;
    const prepared = await prepareLeadRun(
      baseOptions(ws, bundle, model.transport, {
        authorization: authorization({ ceilingUsd }),
        supportReviewer: null,
      }),
    );
    const end = await driveLeadRun(prepared);
    await closeLeadRun(prepared);
    if (end.outcome === 'failed') throw new Error(end.error);
    expect(end.outcome).toBe('finished');
    expect(end.figures.requests).toBe(4);
    // Both fields were researched to the end. With no support reviewer
    // nothing verifies, so the verification gate publishes neither: both are
    // remaining with the unverifiable verdict as the reason.
    expect(end.result.coverage).toMatchObject({ completed: 0, remaining: 2 });
    expect(end.result.compilationLimitations).toEqual(
      expect.arrayContaining([
        expect.stringContaining('not published: its verification verdict is unverifiable'),
      ]),
    );
    expect(end.figures.estimatedCostUsd).toBeLessThan(0.001);
  });

  it('stops at the cost ceiling with a receipt, never spending past it', async () => {
    const taskId = 'pb069-cost-cap';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING, APN]);
    const server = await startPages();
    // Each turn reports a heavy (but within-reservation) usage: about $0.05.
    const model = scriptedModel({
      server,
      taskId,
      usage: { input_tokens: 20_000, output_tokens: 1_000 },
    });
    const ceilingUsd = 0.2;
    const prepared = await prepareLeadRun(
      baseOptions(ws, bundle, model.transport, {
        authorization: authorization({ ceilingUsd }),
        supportReviewer: null,
      }),
    );
    const end = await driveLeadRun(prepared);
    await closeLeadRun(prepared);
    expect(['budget-exhausted', 'finished']).toContain(end.outcome);
    expect(end.outcome).toBe('budget-exhausted');
    expect(end.figures.estimatedCostUsd).toBeLessThanOrEqual(ceilingUsd);
    expect(end.figures.requests).toBeLessThan(model.turns.length + 1);
    const receipt = leadReceipt(prepared, end, now().toISOString());
    expect(receipt['spent']).toEqual(end.figures);
  });

  it('charges the real support reviewer to the same totals, once per claim, in the final verification only', async () => {
    const taskId = 'pb069-reviewer';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING, APN]);
    const server = await startPages();
    const model = scriptedModel({ server, taskId });
    const reviewBodies: string[] = [];
    const prepared = await prepareLeadRun(
      baseOptions(ws, bundle, model.transport, {
        reviewerTransport: (input) => {
          reviewBodies.push(input.body);
          const body = JSON.parse(input.body) as { model: string; max_tokens: number };
          expect(body.max_tokens).toBe(2_048);
          return {
            status: 200,
            text: JSON.stringify({
              id: `msg_review_${reviewBodies.length}`,
              type: 'message',
              role: 'assistant',
              model: body.model,
              stop_reason: 'end_turn',
              content: [
                { type: 'text', text: JSON.stringify({ outcome: 'supports', rationale: 'stub' }) },
              ],
              usage: { input_tokens: 700, output_tokens: 60 },
            }),
          };
        },
      }),
    );
    const end = await driveLeadRun(prepared);
    await closeLeadRun(prepared);
    expect(end.outcome).toBe('finished');
    // Two fields, two rounds of verification (after round 1, and final):
    // only the final one reviewed, one call per claim.
    expect(reviewBodies).toHaveLength(2);
    expect(new Set(reviewBodies).size).toBe(2);
    expect(end.figures.reviewRequests).toBe(2);
    expect(end.figures.requests).toBe(model.turns.length + 2);
    const sums = sumTurns(prepared.runBudget);
    expect(end.figures.inputTokens).toBe(sums.inputTokens);
    expect(sums.inputTokens).toBe(1_500 * model.turns.length + 700 * 2);
    // Code review fix: the plan's saved totals include the final review.
    const plan = readLeadPlan(ws)!;
    expect(plan.budget).toEqual(prepared.runBudget.budget.resumeState());
    expect(plan.budget.totals.inputTokens).toBe(sums.inputTokens);
    expect(plan.history.at(-1)!.changes[0]).toMatch(/^support review: 2 request\(s\), 1400 input/);
  });
});

/** sha256 of every file under a root, keyed by relative path. */
function treeHashes(root: string): Map<string, string> {
  const hashes = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else
        hashes.set(
          relative(root, path),
          createHash('sha256').update(readFileSync(path)).digest('hex'),
        );
    }
  };
  walk(root);
  return hashes;
}

describe('PB-069: the dry run', () => {
  it('sends nothing, needs no key, leaves the workspace unchanged, and prints the reservation bound', () => {
    const taskId = 'pb069-dry-run';
    const { ws } = buildWorkspace(taskId, [ZONING, APN]);
    const before = treeHashes(ws);
    globalThis.fetch = () => {
      throw new Error('the dry run must not send anything');
    };
    const plan = planLeadDryRun(ws, {
      authorization: authorization({ ceilingUsd: 3, maxRequests: 40 }),
    });
    expect(treeHashes(ws)).toEqual(before);
    expect(plan.planned.map((launch) => [launch.fieldId, launch.role])).toEqual([
      [ZONING, 'zoning-scout'],
      [APN, 'document-scout'],
    ]);
    expect(plan.maxLaunches).toBe(4);
    // 4 launches × 7 turns × $0.241664, plus 2 reviews × $0.155648.
    expect(plan.fromLimits.launchUsd).toBeCloseTo(launchReserveUsd('claude-sonnet-5-5'), 5);
    expect(plan.fromLimits.fromLimitsUsd).toBeCloseTo(4 * 1.691648 + 2 * 0.155648, 5);
    expect(plan.underAuthorization?.boundUsd).toBeCloseTo(3, 6);
    expect(plan.lines.join('\n')).toContain('the run can reserve at most $3.0000');
    expect(plan.lines.join('\n')).toContain(`${LEAD_LAUNCH.maxRequests} requests`);
    // Without an authorization the bound is the per-launch figure.
    const unbounded = planLeadDryRun(ws);
    expect(unbounded.underAuthorization).toBeUndefined();
    expect(unbounded.lines.join('\n')).toContain(
      `could reserve at most $${unbounded.fromLimits.fromLimitsUsd.toFixed(4)}`,
    );
    expect(treeHashes(ws)).toEqual(before);
  });

  it('PB-072: shows whether every launch of the 22-field Sanger request fits the decided ceiling', () => {
    const site = JSON.parse(
      readFileSync(resolve('examples/evaluation/sanger-run-01/requests/request-site.json'), 'utf8'),
    ) as { requestedFieldIds: string[] };
    expect(site.requestedFieldIds).toHaveLength(22);
    const { ws } = buildWorkspace('pb072-sanger-dry-run', site.requestedFieldIds);
    globalThis.fetch = () => {
      throw new Error('the dry run must not send anything');
    };
    // The decided ceiling: $5 and 240 requests.
    const decided = planLeadDryRun(ws, {
      authorization: authorization({
        ceilingUsd: LEAD_RUN_CEILING.ceilingUsd,
        maxRequests: LEAD_RUN_CEILING.maxRequests,
      }),
    });
    expect(decided.maxLaunches).toBe(44);
    const under = decided.underAuthorization!;
    // 22 reviews held back at $0.073728: $1.622016, leaving $3.377984; and
    // 22 × 15 s of the default 90 minutes (a quarter at most) for their time.
    expect(under.holdback).toEqual({
      requests: 22,
      elapsedMs: 330_000,
      costUsd: expect.closeTo(1.622016, 6) as number,
    });
    // Counted by reservations, only 1 full 7-turn launch would fit.
    expect(under.launchesByCost).toBe(1);
    // Counted by measured cost at the estimate: (3.377984 - 1.691648) / 0.05 + 1
    // = 34 by the ceiling, (240 - 22) / 3 = 72 by the request cap. The
    // estimate keeps one whole launch's reservation back; a live launch needs
    // only its first turn to fit, and paid runs made 31 to 38 launches.
    expect(under.atEstimate).toEqual({
      costPerLaunchUsd: 0.05,
      turnsPerLaunch: 3,
      launchesByCost: 34,
      launchesByRequests: 72,
      launchesThatFit: 34,
      everyLaunchFits: false,
    });
    const text = decided.lines.join('\n');
    expect(text).toContain('could reserve at most $77.8568');
    expect(text).toContain('34 of the 44 planned launches fit.');

    // At the old 100-request cap the request cap binds: 26 of 44 fit.
    const old = planLeadDryRun(ws, {
      authorization: authorization({ ceilingUsd: 5, maxRequests: 100 }),
    });
    expect(old.underAuthorization!.atEstimate).toMatchObject({
      launchesByRequests: 26,
      launchesThatFit: 26,
      everyLaunchFits: false,
    });
    expect(old.lines.join('\n')).toContain('26 of the 44 planned launches fit.');
  });

  it('PB-072: refuses an authorization above the decided request maximum', () => {
    const { ws } = buildWorkspace('pb072-over-cap', [ZONING]);
    expect(() =>
      planLeadDryRun(ws, {
        authorization: authorization({ maxRequests: LEAD_RUN_CEILING.maxRequests + 1 }),
      }),
    ).toThrow(/above the runtime's maximum of 240/);
    expect(() =>
      planLeadDryRun(ws, { authorization: authorization({ maxRequests: 240 }) }),
    ).not.toThrow();
  });

  const HAS_BUILD = existsSync(resolve('dist/orchestration/lead-command.js'));
  it.skipIf(!HAS_BUILD)(
    'runs as `lead:run --dry-run` with no key in the environment (needs dist/)',
    () => {
      const taskId = 'pb069-dry-run-cli';
      const { ws, bundle } = buildWorkspace(taskId, [ZONING]);
      const before = treeHashes(ws);
      const authPath = join(roots.newRoot(), 'authorization.json');
      writeFileSync(authPath, JSON.stringify(authorization({ ceilingUsd: 1, maxRequests: 20 })));
      const env = { ...process.env };
      delete env['ANTHROPIC_API_KEY'];
      const child = spawnSync(
        process.execPath,
        [
          resolve('scripts/run-lead-research.mjs'),
          ws,
          '--bundle',
          bundle,
          '--dry-run',
          '--authorization',
          authPath,
        ],
        { encoding: 'utf8', env, timeout: 60_000 },
      );
      expect(child.status).toBe(0);
      expect(child.stdout).toContain('Nothing was sent');
      expect(child.stdout).toContain('the run can reserve at most $1.0000');
      expect(treeHashes(ws)).toEqual(before);
      expect(existsSync(join(ws, 'research/lead-attempt.json'))).toBe(false);
    },
  );
});

describe('PB-069: the receipt for a run that fails', () => {
  it('still records the figures, from the budget, when the run cannot start', async () => {
    const taskId = 'pb069-failed';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING]);
    // Coverage advanced outside the Lead: the driver refuses to start.
    const created = initializeFieldCoverage(ws);
    if (!created.ok) throw new Error(JSON.stringify(created.errors));
    const coverage = created.coverage;
    writeFileSync(
      join(ws, 'coverage/field-coverage.json'),
      `${JSON.stringify(
        {
          ...coverage,
          records: coverage.records.map((record) => ({ ...record, state: 'assigned' })),
        },
        null,
        2,
      )}\n`,
    );
    const transport: typeof globalThis.fetch = async () => {
      throw new Error('must not be called');
    };
    const prepared = await prepareLeadRun(
      baseOptions(ws, bundle, transport, { supportReviewer: null }),
    );
    const end = await driveLeadRun(prepared);
    await closeLeadRun(prepared);
    expect(end.outcome).toBe('failed');
    const receipt = leadReceipt(prepared, end, now().toISOString());
    expect(receipt).toMatchObject({
      outcome: 'failed',
      errorCode: 'coverage-owner',
      spent: { launches: 0, requests: 0, estimatedCostUsd: 0 },
    });
  });
});
