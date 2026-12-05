/**
 * A finished Lead run's workspace, built offline (PB-075). The model is a stub
 * transport that fetches each field's page from a loopback server and replies
 * with a packet citing the captured copy by line, as PB-069's command tests
 * do; the support reviewer is a stub that accepts every claim. No request
 * reaches a model provider or a public site.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  closeLeadRun,
  driveLeadRun,
  leadReceipt,
  prepareLeadRun,
} from '../../src/orchestration/lead-command.js';
import { writeReceipt } from '../../src/orchestration/lead-run.js';
import { packetTaskId } from '../../src/orchestration/lead-dispatch.js';
import { buildDocumentManifestFromDocuments } from '../../src/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import type { PassageSupportReviewer } from '../../src/evidence/verify-claims.js';
import { startLoopback, type LoopbackServer } from './loopback-server.js';

export const LEAD_FIXTURE_DATE = '2026-11-21';
const now = () => new Date(`${LEAD_FIXTURE_DATE}T12:00:00.000Z`);

/** Field → the page path the stub fetches and the line it cites. */
export interface FixtureField {
  fieldId: string;
  path: string;
  value: string;
  line: string;
}

/** A workspace whose request supplies one document, `notes.md`, by hand. */
export function buildLeadWorkspace(
  newRoot: () => string,
  taskId: string,
  fieldIds: string[],
): { ws: string; bundle: string } {
  const bundle = newRoot();
  writeFileSync(join(bundle, 'notes.md'), 'Pre-run notes.', 'utf8');
  const documents = [{ id: 'notes', name: 'notes', path: 'notes.md' }];
  const built = buildDocumentManifestFromDocuments({ taskId, documents }, bundle);
  if (!built.ok) throw new Error(JSON.stringify(built));
  const ws = initializeStakeholderWorkspace(
    {
      version: 1,
      taskId,
      objective: 'PB-075 Lead scoring fixture',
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
    newRoot(),
  );
  if (!ws.ok) throw new Error(JSON.stringify(ws));
  return { ws: ws.workspacePath, bundle };
}

/** A stub model: fetch the field's page, then cite the line holding its value. */
function scriptedModel(server: LoopbackServer, taskId: string, fields: readonly FixtureField[]) {
  const transport: typeof globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: unknown[] };
    const first = body.messages[0] as { content: string };
    const fieldId = /Field: (\S+)\./.exec(first.content)?.[1] ?? 'unknown';
    const field = fields.find((entry) => entry.fieldId === fieldId);
    if (field === undefined) throw new Error(`the fixture has no page for ${fieldId}`);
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
          id: `msg_${fieldId}_${results.length}`,
          type: 'message',
          role: 'assistant',
          model: body.model,
          stop_reason: stop,
          content,
          usage: { input_tokens: 1500, output_tokens: 400 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    if (results.length === 0) {
      return reply(
        [
          {
            type: 'tool_use',
            id: `toolu_${fieldId}`,
            name: 'web_fetch',
            input: { url: `${server.url}${field.path}` },
          },
        ],
        'tool_use',
      );
    }
    const fetched = results[0] as {
      text: string;
      captured: { cite: { source: { sourceId: string }; locatorPrefix: string } };
    };
    const shown = fetched.text.split('\n').find((line) => line.includes(field.line));
    if (shown === undefined) throw new Error(`the stub model never saw "${field.line}"`);
    const locator = `${fetched.captured.cite.locatorPrefix}line:${Number(shown.split('\t')[0])}`;
    const source = fetched.captured.cite.source;
    const packet = {
      packetVersion: 1,
      packetId: `packet-${fieldId}`,
      task: {
        taskId: packetTaskId(taskId, fieldId),
        catalogRowId: fieldId,
        question: `Research ${fieldId}`,
        jurisdictions: ['City of Example'],
        assignedRole: 'scout',
        createdAt: LEAD_FIXTURE_DATE,
      },
      catalogRowId: fieldId,
      value: field.value,
      resolutionStatus: 'evidenced',
      proposedFacts: [
        {
          factId: 'fact-1',
          value: field.value,
          supportingPassage: field.line,
          supportingLocator: locator,
          sourceId: source.sourceId,
          claimType: 'document-extract',
          derivation: 'source-extracted-value',
        },
      ],
      sources: [source],
      supportingPassages: [
        { factId: 'fact-1', sourceId: source.sourceId, passage: field.line, locator },
      ],
      usage: { toolCalls: 1, elapsedMs: 0 },
      producedAt: LEAD_FIXTURE_DATE,
    };
    return reply([{ type: 'text', text: JSON.stringify(packet) }], 'end_turn');
  };
  return transport;
}

const acceptingReviewer: PassageSupportReviewer = {
  name: 'stub-reviewer',
  version: '1',
  reviewSupport: () => ({ outcome: 'supports', rationale: 'stub' }),
};

/**
 * Drive one Lead run over loopback pages, then write its receipt as
 * `lead:run` does. Returns the workspace and the server, which the caller
 * closes.
 */
export async function finishedLeadRun(
  newRoot: () => string,
  taskId: string,
  fields: readonly FixtureField[],
): Promise<{ ws: string; server: LoopbackServer }> {
  const pages = Object.fromEntries(
    fields.map((field) => [
      field.path,
      {
        headers: { 'content-type': 'text/plain; charset=utf-8' },
        body: ['Example lookup', field.line].join('\n'),
      },
    ]),
  );
  const server = await startLoopback(pages);
  const { ws, bundle } = buildLeadWorkspace(
    newRoot,
    taskId,
    fields.map((field) => field.fieldId),
  );
  const prepared = await prepareLeadRun({
    workspacePath: ws,
    bundleRoot: bundle,
    authorization: {
      ceilingUsd: 2,
      maxRequests: 40,
      authorizedBy: 'pb075-test',
      date: LEAD_FIXTURE_DATE,
    },
    apiKey: 'test-only-dummy-key',
    elapsedMs: 30 * 60_000,
    runDate: LEAD_FIXTURE_DATE,
    now,
    modelFetch: scriptedModel(server, taskId, fields),
    supportReviewer: acceptingReviewer,
    testing: { allowLoopback: true, searchEndpointPrefix: 'http://127.0.0.1:9/search?q=' },
  });
  const end = await driveLeadRun(prepared);
  await closeLeadRun(prepared);
  if (end.outcome === 'failed') throw new Error(end.error);
  writeReceipt(ws, leadReceipt(prepared, end, now().toISOString()));
  return { ws, server };
}
