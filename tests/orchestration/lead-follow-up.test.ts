/**
 * PB-076: refused downloads and hand-supplied documents, driven offline.
 * The model is a stub transport scripting each turn; the refusing source
 * is a local loopback server answering 403; the support reviewer is a
 * stub. No request reaches a model provider and no public site is
 * contacted; every key is a dummy.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  closeLeadRun,
  driveLeadRun,
  leadReceipt,
  prepareLeadRun,
  type LeadRunOptions,
} from '../../src/orchestration/lead-command.js';
import {
  LEAD_ATTEMPT_FILE,
  LEAD_RECEIPT_FILE,
  writeAttemptMarker,
  writeReceipt,
} from '../../src/orchestration/lead-run.js';
import { packetTaskId } from '../../src/orchestration/lead-dispatch.js';
import { buildDocumentManifestFromDocuments } from '../../src/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import { addSuppliedSource, readCapturedManifest } from '../../src/orchestration/source-capture.js';
import {
  leadFollowUpReceipt,
  prepareLeadFollowUp,
  waitingOnDocumentFieldsIn,
  writeFollowUpReceipt,
} from '../../src/orchestration/lead-follow-up.js';
import { readRefusedFetches } from '../../src/orchestration/fetch-refusals.js';
import { readArtifactJson } from '../../src/orchestration/task-artifacts.js';
import { readFieldCoverage } from '../../src/orchestration/field-coverage.js';
import type { PassageSupportReviewer } from '../../src/evidence/verify-claims.js';
import { startLoopback, type LoopbackServer } from '../helpers/loopback-server.js';
import { tempRoots } from '../helpers/lead-fixtures.js';

const roots = tempRoots('pb076-');
const servers: LoopbackServer[] = [];
let realFetch: typeof globalThis.fetch;
let globalFetchCalls: string[] = [];
beforeEach(() => {
  // Nothing may reach the network except the loopback server.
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
      objective: 'PB-076 refused-source test task',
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

interface Turn {
  field: string;
  body: { model: string; system: string; messages: unknown[]; tools?: unknown[] };
}

const reply = (body: Turn['body'], content: unknown[], stop: string, id: number) =>
  new Response(
    JSON.stringify({
      id: `msg_${id}`,
      type: 'message',
      role: 'assistant',
      model: body.model,
      stop_reason: stop,
      content,
      usage: { input_tokens: 1500, output_tokens: 400 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
const toolUse = (body: Turn['body'], name: string, input: unknown, id: number) =>
  reply(body, [{ type: 'tool_use', id: `toolu_${id}`, name, input }], 'tool_use', id);

const toolResultsOf = (body: Turn['body']): Record<string, unknown>[] =>
  body.messages
    .filter(
      (m): m is { role: string; content: { type: string; content: string }[] } =>
        Array.isArray((m as { content: unknown }).content) &&
        (m as { role: string }).role === 'user',
    )
    .map((m) => JSON.parse(m.content[0]!.content) as Record<string, unknown>);

/**
 * The main run's stub model. The zoning field's page refuses (403): the
 * stub reports the honest not-found. The parcel field's page answers and
 * is cited like the PB-069 tests cite.
 */
function refusingThenNotFoundModel(server: LoopbackServer, taskId: string) {
  const turns: Turn[] = [];
  const transport: typeof globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Turn['body'];
    const first = body.messages[0] as { content: string };
    const field = /Field: (\S+)\./.exec(first.content)?.[1] ?? 'unknown';
    turns.push({ field, body });
    const results = toolResultsOf(body);
    if (field === ZONING) {
      if (results.length === 0)
        return toolUse(body, 'web_fetch', { url: `${server.url}/zoning` }, turns.length);
      const refusal = results[0] as { outcome: string; reason: string; status: number };
      if (
        refusal.outcome !== 'refused' ||
        refusal.reason !== 'http-error' ||
        refusal.status !== 403
      )
        throw new Error(`the stub expected a 403 refusal, got ${JSON.stringify(refusal)}`);
      const packet = {
        packetVersion: 1,
        packetId: `packet-${field}-${turns.length}`,
        task: {
          taskId: packetTaskId(taskId, field),
          catalogRowId: field,
          question: `Research ${field}`,
          jurisdictions: ['City of Example'],
          assignedRole: 'scout',
          createdAt: ON,
        },
        catalogRowId: field,
        resolutionStatus: 'not-found',
        usage: { toolCalls: results.length, elapsedMs: 0 },
        producedAt: ON,
      };
      return reply(
        body,
        [{ type: 'text', text: JSON.stringify(packet) }],
        'end_turn',
        turns.length,
      );
    }
    if (results.length === 0)
      return toolUse(body, 'web_fetch', { url: `${server.url}/apn` }, turns.length);
    const fetched = results[0] as {
      captured: { cite: { source: { sourceId: string }; locatorPrefix: string } };
    };
    const shown = results
      .flatMap((r) => String((r as { text: string | null }).text ?? '').split('\n'))
      .find((line) => line.includes(APN_LINE));
    if (shown === undefined) throw new Error('the stub model never saw the APN line');
    const locator = `${fetched.captured.cite.locatorPrefix}line:${Number(shown.split('\t')[0])}`;
    const packet = {
      packetVersion: 1,
      packetId: `packet-${field}-${turns.length}`,
      task: {
        taskId: packetTaskId(taskId, field),
        catalogRowId: field,
        question: `Research ${field}`,
        jurisdictions: ['City of Example'],
        assignedRole: 'scout',
        createdAt: ON,
      },
      catalogRowId: field,
      value: APN_VALUE,
      resolutionStatus: 'evidenced',
      proposedFacts: [
        {
          factId: 'fact-1',
          value: APN_VALUE,
          supportingPassage: APN_LINE,
          supportingLocator: locator,
          sourceId: fetched.captured.cite.source.sourceId,
          claimType: 'document-extract',
          derivation: 'source-extracted-value',
        },
      ],
      sources: [fetched.captured.cite.source],
      supportingPassages: [
        {
          factId: 'fact-1',
          sourceId: fetched.captured.cite.source.sourceId,
          passage: APN_LINE,
          locator,
        },
      ],
      usage: { toolCalls: results.length, elapsedMs: 0 },
      producedAt: ON,
    };
    return reply(body, [{ type: 'text', text: JSON.stringify(packet) }], 'end_turn', turns.length);
  };
  return { transport, turns };
}

/** The follow-up pass's stub model: read the hand-supplied document, then
 * answer with an evidenced packet citing it by line. */
function suppliedDocumentModel(taskId: string, expectedUrl: string) {
  const turns: Turn[] = [];
  let brief: {
    storedPath: string;
    source: { sourceId: string };
    locatorPrefix: string;
  } | null = null;
  const transport: typeof globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Turn['body'];
    const taskText = (body.messages[0] as { content: string }).content;
    const field = /Field: (\S+)\./.exec(taskText)?.[1] ?? ZONING;
    turns.push({ field, body });
    const line = taskText
      .split('\n')
      .find((candidate) => candidate.startsWith('supplied-source: '));
    if (line === undefined) throw new Error('the task text never named the supplied document');
    const parsed = JSON.parse(line.slice('supplied-source: '.length)) as typeof brief & {
      url: string;
    };
    if (parsed.url !== expectedUrl) throw new Error(`the brief named ${parsed.url}`);
    expect(taskText).toContain('supplied by hand');
    brief = parsed;
    const results = toolResultsOf(body);
    if (results.length === 0)
      return toolUse(body, 'read', { path: brief!.storedPath }, turns.length);
    const shown = results
      .flatMap((r) => String((r as { text: string | null }).text ?? '').split('\n'))
      .find((candidate) => candidate.includes(ZONING_LINE));
    if (shown === undefined) throw new Error('the stub model never read the zoning line');
    const locator = `${brief!.locatorPrefix}line:${Number(shown.split('\t')[0])}`;
    const packet = {
      packetVersion: 1,
      packetId: `packet-followup-${turns.length}`,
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
          sourceId: brief!.source.sourceId,
          claimType: 'document-extract',
          derivation: 'source-extracted-value',
        },
      ],
      sources: [brief!.source],
      supportingPassages: [
        { factId: 'fact-1', sourceId: brief!.source.sourceId, passage: ZONING_LINE, locator },
      ],
      usage: { toolCalls: results.length, elapsedMs: 0 },
      producedAt: ON,
    };
    return reply(body, [{ type: 'text', text: JSON.stringify(packet) }], 'end_turn', turns.length);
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

const authorization = () => ({
  ceilingUsd: 2,
  maxRequests: 40,
  authorizedBy: 'pb076-test',
  date: ON,
});

function baseOptions(
  ws: string,
  bundle: string,
  transport: typeof globalThis.fetch,
  reviewer: PassageSupportReviewer,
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
    supportReviewer: reviewer,
    testing: { allowLoopback: true, searchEndpointPrefix: 'http://127.0.0.1:9/search?q=' },
  };
}

describe('PB-076: a refused download is recorded, and a hand-supplied copy completes the field', () => {
  it('records the 403 with its launch, ends the field waiting, and the follow-up pass cites the supplied copy', async () => {
    const taskId = 'pb076-e2e';
    const { ws, bundle } = buildWorkspace(taskId, [ZONING, APN]);
    const server = await startLoopback({
      '/zoning': {
        status: 403,
        headers: { 'content-type': 'text/plain' },
        body: 'Access denied: automated downloads are not permitted.',
      },
      '/apn': {
        headers: { 'content-type': 'text/plain; charset=utf-8' },
        body: ['Assessor record', APN_LINE].join('\n'),
      },
    });
    servers.push(server);

    // ── The main run: one field refused, one field answered ──────────────
    const mainModel = refusingThenNotFoundModel(server, taskId);
    const mainReviewer = countingReviewer();
    const prepared = await prepareLeadRun(
      baseOptions(ws, bundle, mainModel.transport, mainReviewer),
    );
    // The CLI writes the attempt marker between prepare and drive.
    writeAttemptMarker(ws, {
      taskId,
      authorizationSha256: 'c'.repeat(64),
      startedAt: now().toISOString(),
    });
    const end = await driveLeadRun(prepared);
    await closeLeadRun(prepared);
    if (end.outcome === 'failed') throw new Error(end.error);
    expect(end.outcome).toBe('finished');
    expect(end.figures.launches).toBe(2);
    expect(server.requests.map((request) => request.path).sort()).toEqual(['/apn', '/zoning']);

    // The refusal is recorded with the URL, the reason, the status, and
    // the launch and field it belonged to.
    const refusals = readRefusedFetches(ws, taskId);
    expect(refusals.entries).toHaveLength(1);
    expect(refusals.entries[0]).toMatchObject({
      tool: 'web-fetch',
      url: `${server.url}/zoning`,
      reason: 'http-error',
      status: 403,
      fieldId: ZONING,
      attempt: 1,
    });

    // The refused field ends waiting on a document — not "not found": the
    // run compiled it out with a reason that names the URL (below), the
    // result and receipt carry it in waitingOnDocument, and coverage ends
    // remaining (the PB-070 end-of-run finality for an uncompiled field),
    // so the follow-up pass can select exactly it. The answered field
    // stays evidenced.
    const coverage = readFieldCoverage(ws);
    const zoning = coverage.records.find((record) => record.fieldId === ZONING);
    const apn = coverage.records.find((record) => record.fieldId === APN);
    expect(zoning).toMatchObject({ state: 'remaining' });
    expect(apn).toMatchObject({ state: 'completed', findingStatus: 'evidenced' });

    // The result and the receipt name the URL and say a document is needed.
    expect(end.result.waitingOnDocument).toEqual([
      { fieldId: ZONING, urls: [`${server.url}/zoning`] },
    ]);
    expect(end.result.refusedFetches).toHaveLength(1);
    const summary = readArtifactJson(resolve(ws), end.result.researchResultPath!) as {
      output: { summary: string };
    };
    expect(summary.output.summary).toContain('waiting on a document');
    expect(summary.output.summary).toContain(`${server.url}/zoning`);
    const receiptPath = writeReceipt(ws, leadReceipt(prepared, end, now().toISOString()));
    expect(receiptPath).toBe(LEAD_RECEIPT_FILE);
    const receipt = JSON.parse(readFileSync(join(ws, receiptPath), 'utf8')) as {
      refusedFetches: { url: string; status: number }[];
      waitingOnDocument: { fieldId: string; urls: string[] }[];
    };
    expect(receipt.refusedFetches).toHaveLength(1);
    expect(receipt.waitingOnDocument).toEqual([
      { fieldId: ZONING, urls: [`${server.url}/zoning`] },
    ]);
    expect(existsSync(join(ws, LEAD_ATTEMPT_FILE))).toBe(true);

    // ── A person saves the page in a browser and supplies it ─────────────
    const suppliedPath = join(roots.newRoot(), 'zoning-ordinance.txt');
    writeFileSync(
      suppliedPath,
      ['City of Example Zoning Ordinance', ZONING_LINE].join('\n'),
      'utf8',
    );
    const supplied = addSuppliedSource(
      ws,
      taskId,
      {
        filePath: suppliedPath,
        url: `${server.url}/zoning`,
        suppliedBy: 'Olivia (by hand, in a browser)',
        displayName: 'City of Example Zoning Ordinance (Article 2)',
      },
      { now },
    );
    if (!supplied.ok) throw new Error(supplied.reason);
    expect(supplied.record.supplied).toEqual({
      how: 'supplied by hand',
      by: 'Olivia (by hand, in a browser)',
      at: now().toISOString(),
    });
    expect(
      readCapturedManifest(ws, taskId).entries.find(
        (e) => e.documentId === supplied.record.documentId,
      )?.supplied,
    ).toEqual(supplied.record.supplied);

    // The waiting field is exactly the one the pass selects.
    expect(waitingOnDocumentFieldsIn(ws).map((entry) => entry.fieldId)).toEqual([ZONING]);

    // ── The follow-up pass: its own authorization, only the waiting field ─
    const followUpModel = suppliedDocumentModel(taskId, `${server.url}/zoning`);
    const followUpReviewer = countingReviewer();
    const followUp = await prepareLeadFollowUp({
      ...baseOptions(ws, bundle, followUpModel.transport, followUpReviewer),
      authorization: { ceilingUsd: 1, maxRequests: 20, authorizedBy: 'pb076-followup', date: ON },
      authorizationSha256: 'a'.repeat(64),
    });
    expect(followUp.pass).toBe(1);
    expect(followUp.waiting.map((entry) => entry.fieldId)).toEqual([ZONING]);
    const followUpEnd = await driveLeadRun(followUp.prepared);
    await closeLeadRun(followUp.prepared);
    if (followUpEnd.outcome === 'failed') throw new Error(followUpEnd.error);
    expect(followUpEnd.outcome).toBe('finished');
    // Only the waiting field launched.
    expect(followUpEnd.figures.launches).toBe(1);
    expect(followUpModel.turns.map((turn) => turn.field)).toEqual([ZONING, ZONING]);
    expect(existsSync(join(ws, 'research/lead-follow-up-attempt-1.json'))).toBe(true);
    // The main drive's marker is untouched.
    expect(existsSync(join(ws, LEAD_ATTEMPT_FILE))).toBe(true);

    // The claim from the hand-supplied copy verifies with the reviewer.
    const verification = readArtifactJson(resolve(ws), followUpEnd.result.verificationPath!) as {
      subjects: { subjectId: string; verdict: string }[];
    };
    expect(verification.subjects.find((s) => s.subjectId === ZONING)?.verdict).toBe('verified');
    // The final verification re-reviews every stored claim, the follow-up's
    // own and the main run's, one bounded review each.
    expect(followUpReviewer.calls).toEqual([`${ZONING}|${ZONING_LINE}`, `${APN}|${APN_LINE}`]);

    // The result compiles the field now and marks the source as supplied
    // by hand.
    const followUpSummary = readArtifactJson(
      resolve(ws),
      followUpEnd.result.researchResultPath!,
    ) as {
      output: { summary: string };
    };
    expect(followUpSummary.output.summary).toContain('supplied by hand');
    expect(followUpSummary.output.summary).toContain('Olivia (by hand, in a browser)');
    expect(followUpSummary.output.summary).toContain(`${server.url}/zoning`);
    const followUpCoverage = readFieldCoverage(ws);
    expect(followUpCoverage.records.find((record) => record.fieldId === ZONING)).toMatchObject({
      state: 'completed',
      findingStatus: 'evidenced',
    });

    // The pass's receipt names the pass, and the sources supplied by hand.
    const followUpReceipt = writeFollowUpReceipt(
      ws,
      leadFollowUpReceipt(followUp.prepared, followUpEnd, now().toISOString(), {
        pass: followUp.pass,
        waiting: followUp.waiting,
      }),
      followUp.pass,
    );
    const receiptJson = JSON.parse(readFileSync(join(ws, followUpReceipt), 'utf8')) as {
      followUp: { pass: number; researchedFieldIds: string[] };
      suppliedSources: { url: string; suppliedBy: string }[];
    };
    expect(receiptJson.followUp.pass).toBe(1);
    expect(receiptJson.followUp.researchedFieldIds).toEqual([ZONING]);
    expect(receiptJson.suppliedSources?.[0]).toMatchObject({
      url: `${server.url}/zoning`,
      suppliedBy: 'Olivia (by hand, in a browser)',
    });
    // Every request stayed on the loopback.
    expect(globalFetchCalls.every((url) => url.startsWith('http://127.0.0.1:'))).toBe(true);
  });

  it('refuses a follow-up pass when nothing is waiting', async () => {
    const taskId = 'pb076-none';
    const { ws, bundle } = buildWorkspace(taskId, [APN]);
    const transport: typeof globalThis.fetch = async () => {
      throw new Error('no request may be sent');
    };
    await expect(
      prepareLeadFollowUp({
        ...baseOptions(ws, bundle, transport, countingReviewer()),
        authorizationSha256: 'b'.repeat(64),
      }),
    ).rejects.toThrow(/no field is waiting/);
  });
});
