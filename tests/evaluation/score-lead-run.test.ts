/**
 * PB-075 tests: scoring a Lead research run's workspace with the evaluation
 * scorer. The workspace comes from an offline Lead run (stub model, loopback
 * pages); the reference is fictional and written to a temporary directory.
 */
import { getField } from '../../src/schemas/field-catalog.js';
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  LeadRunNotScorable,
  renderSourceOrigins,
  scoreLeadRun,
  sourceOrigins,
} from '../../src/evaluation/score-lead-run.js';
import { renderComparisonTable, renderScorecardSummary } from '../../src/evaluation/score-run.js';
import { LEAD_RECEIPT_FILE } from '../../src/orchestration/lead-run.js';
import { readTaskContext } from '../../src/orchestration/task-artifacts.js';
import { addSuppliedSource } from '../../src/orchestration/source-capture.js';
import { REFUSED_FETCHES_PATH } from '../../src/schemas/refused-fetch.js';
import { documentRef } from '../../src/schemas/document-research.js';
import type { SourceRecord } from '../../src/schemas/evidence.js';
import { tempRoots } from '../helpers/lead-fixtures.js';
import type { LoopbackServer } from '../helpers/loopback-server.js';
import {
  LEAD_FIXTURE_DATE,
  buildLeadWorkspace,
  finishedLeadRun,
  type FixtureField,
} from '../helpers/lead-run-workspace.js';

const roots = tempRoots('pb075-');
const servers: LoopbackServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  roots.cleanupRoots();
});

const ZONING: FixtureField = {
  fieldId: 'land_use.base_zoning_name',
  path: '/zoning',
  value: 'RS-5 Residential Single Family',
  line: 'Parcel 0123-456-789 is zoned RS-5 Residential Single Family.',
};
const CODE: FixtureField = {
  fieldId: 'land_use.base_zoning_code',
  path: '/code',
  value: 'RS-5',
  line: 'Zoning district code: RS-5',
};

function writeReference(entries: unknown[]): string {
  const dir = roots.newRoot();
  const path = join(dir, 'reference.json');
  writeFileSync(
    path,
    JSON.stringify({
      formatVersion: 'run-reference-1',
      caseId: 'lead-fixture',
      description: 'Fictional reference for the PB-075 Lead scoring fixture.',
      referenceAsOf: LEAD_FIXTURE_DATE,
      fictional: true,
      entries,
    }),
  );
  return path;
}

const entry = (fieldId: string, value: string) => ({
  fieldId,
  outcome: 'value',
  values: [
    getField(fieldId)?.valueKind === 'list'
      ? { kind: 'list', value: [value] }
      : { kind: 'text', value },
  ],
  referenceLocator: 'fictional report, p. 1',
});

async function finished(taskId: string) {
  const run = await finishedLeadRun(roots.newRoot, taskId, [ZONING, CODE]);
  servers.push(run.server);
  return run;
}

describe('PB-075: scoring a Lead run', () => {
  it('scores the saved result against the reference with the evaluation scorecard', async () => {
    const { ws, server } = await finished('pb075-score');
    const referencePath = writeReference([
      entry(ZONING.fieldId, ZONING.value),
      entry(CODE.fieldId, 'RS-7'),
      entry('land_use.overlay_zones', 'none'),
    ]);

    const score = scoreLeadRun(ws, { referencePath });
    expect(score).toMatchObject({
      taskId: 'pb075-score',
      apn: '0123-456-789',
      outcome: 'finished',
      finalVerificationReviewed: true,
      reference: { caseId: 'lead-fixture', fictional: true },
    });
    expect(score.resultPath).toMatch(/^output\/research-result-[a-f0-9]{64}\.json$/);
    expect(score.limitations[0]).toMatch(/nothing in the workspace binds this reference/);

    const card = score.scorecard;
    expect(card.gate.passed).toBe(true);
    expect(card.scores!.coverage).toMatchObject({ requested: 2, attempted: 2, remaining: 0 });
    expect(card.scores!.accuracy).toMatchObject({ compared: 2, agree: 1, disagree: 1 });
    // The field the run did not request is not scored as missed.
    expect(card.fields!.map((field) => [field.fieldId, field.accuracy])).toEqual(
      expect.arrayContaining([
        [ZONING.fieldId, 'agree'],
        [CODE.fieldId, 'disagree'],
      ]),
    );

    // The same comparison table and summary an evaluation run prints.
    const table = renderComparisonTable(card);
    expect(table.split('\n')[0]).toBe(
      '| Field | Our run | Reference | Result | Support | Category |',
    );
    expect(table).toContain(`| \`${CODE.fieldId}\` | RS-5 | RS-7 | disagree |`);
    expect(renderScorecardSummary(card)[0]).toBe('Contract gate: passed');

    // Both answers came from pages an agent fetched during the run, in request order.
    expect(score.origins).toEqual([
      {
        fieldId: ZONING.fieldId,
        status: 'evidenced',
        sources: [
          expect.objectContaining({ origin: 'fetched-by-agent', name: `${server.url}/zoning` }),
        ],
      },
      {
        fieldId: CODE.fieldId,
        status: 'evidenced',
        sources: [
          expect.objectContaining({ origin: 'fetched-by-agent', name: `${server.url}/code` }),
        ],
      },
    ]);
    expect(renderSourceOrigins(score.origins)).toContain(
      `| \`${ZONING.fieldId}\` | fetched by an agent | ${server.url}/zoning |`,
    );
  }, 60_000);

  it('scores without a reference: coverage, citations, and support, no accuracy', async () => {
    const { ws } = await finished('pb075-no-reference');
    const score = scoreLeadRun(ws);
    expect(score.reference).toBeNull();
    expect(score.limitations).toContain('No reference was supplied, so accuracy is not scored.');
    expect(score.scorecard.scores!.accuracy.compared).toBe(0);
    expect(score.scorecard.scores!.support.verified).toBe(2);
    expect(score.origins).toHaveLength(2);
  }, 60_000);
});

describe('PB-075: workspaces that cannot be scored', () => {
  it('refuses a workspace with no Lead receipt', () => {
    const { ws } = buildLeadWorkspace(roots.newRoot, 'pb075-no-receipt', [ZONING.fieldId]);
    expect(() => scoreLeadRun(ws)).toThrow(LeadRunNotScorable);
    expect(() => scoreLeadRun(ws)).toThrow(/has no research\/lead-receipt\.json/);
  });

  it('refuses a run that saved no result, saying why', () => {
    const { ws } = buildLeadWorkspace(roots.newRoot, 'pb075-no-result', [ZONING.fieldId]);
    mkdirSync(join(ws, 'research'), { recursive: true });
    writeFileSync(
      join(ws, LEAD_RECEIPT_FILE),
      JSON.stringify({
        taskId: 'pb075-no-result',
        outcome: 'finished',
        compilationLimitations: ['no packet compiled into a finding; no research result was saved'],
      }),
    );
    expect(() => scoreLeadRun(ws)).toThrow(
      'the Lead run (outcome finished) saved no research result, so there is nothing to score: no packet compiled into a finding; no research result was saved',
    );

    writeFileSync(
      join(ws, LEAD_RECEIPT_FILE),
      JSON.stringify({ taskId: 'pb075-no-result', outcome: 'failed', error: 'configuration' }),
    );
    expect(() => scoreLeadRun(ws)).toThrow(/outcome failed.*: configuration$/);
  });
});

describe('PB-075: where a source came from', () => {
  it('tells a supplied document, the request, and an unsaved source apart', () => {
    const taskId = 'pb075-origins';
    const { ws } = buildLeadWorkspace(roots.newRoot, taskId, [ZONING.fieldId]);
    const notes = readTaskContext(ws, taskId).manifest.entries[0]!;
    const source = (sourceId: string, citation: string, url?: string): SourceRecord => ({
      sourceId,
      citation,
      publisher: 'Example',
      authority: 'municipal-code',
      retrievedOn: LEAD_FIXTURE_DATE,
      ...(url ? { url } : {}),
    });
    const origins = sourceOrigins(ws, taskId, [
      source('supplied', documentRef({ documentId: notes.documentId, sha256: notes.sha256! })),
      source('changed', documentRef({ documentId: notes.documentId, sha256: 'c'.repeat(64) })),
      source('request', 'inputs/research-request.json (validated subject)'),
      source('named', 'County zoning page', 'https://example.org/zoning'),
    ]);
    expect(
      [...origins.values()].map((entry) => [entry.sourceId, entry.origin, entry.name]),
    ).toEqual([
      ['supplied', 'supplied-by-hand', 'notes'],
      [
        'changed',
        'not-a-saved-document',
        documentRef({ documentId: notes.documentId, sha256: 'c'.repeat(64) }),
      ],
      ['request', 'request', 'inputs/research-request.json'],
      ['named', 'not-a-saved-document', 'https://example.org/zoning'],
    ]);
  });
});

describe('PB-075 fix: a copy supplied by hand (PB-076)', () => {
  it('labels a supplied capture supplied by hand, with who supplied it and when', () => {
    const taskId = 'pb075-supplied';
    const { ws } = buildLeadWorkspace(roots.newRoot, taskId, [ZONING.fieldId]);
    const dir = roots.newRoot();
    const supply = (name: string, url: string, suppliedBy: string) => {
      const filePath = join(dir, `${name}.txt`);
      writeFileSync(filePath, `${name}: ${ZONING.line}\n`);
      const outcome = addSuppliedSource(ws, taskId, { filePath, url, suppliedBy });
      if (!outcome.ok) throw new Error(outcome.reason);
      return outcome.record;
    };
    const refusedUrl = 'https://county.example.org/zoning';
    const afterRefusal = supply('refused', refusedUrl, 'Jin');
    const unrecorded = supply('unrecorded', 'https://county.example.org/other', 'Jin');
    const withRequest = supply(
      'request-doc',
      'https://county.example.org/plan',
      'supplied with the request',
    );
    writeFileSync(
      join(ws, REFUSED_FETCHES_PATH),
      JSON.stringify({
        formatVersion: 'refused-fetch-record-1',
        taskId,
        updatedAt: '2026-11-21T00:00:00.000Z',
        entries: [
          {
            tool: 'web-fetch',
            url: refusedUrl,
            reason: 'http-error',
            status: 403,
            detail: 'HTTP 403',
            at: '2026-11-21T00:00:00.000Z',
          },
        ],
      }),
    );
    const cite = (sourceId: string, record: typeof afterRefusal): SourceRecord => ({
      sourceId,
      citation: documentRef({ documentId: record.documentId, sha256: record.sha256 }),
      publisher: 'Example',
      authority: 'municipal-code',
      retrievedOn: LEAD_FIXTURE_DATE,
    });
    const origins = sourceOrigins(ws, taskId, [
      cite('after-refusal', afterRefusal),
      cite('unrecorded', unrecorded),
      cite('with-request', withRequest),
    ]);
    expect([...origins.values()]).toEqual([
      {
        sourceId: 'after-refusal',
        origin: 'supplied-by-hand',
        name: 'refused.txt',
        supplied: { when: 'after-a-refused-fetch', by: 'Jin', url: refusedUrl },
      },
      {
        sourceId: 'unrecorded',
        origin: 'supplied-by-hand',
        name: 'unrecorded.txt',
        supplied: { when: 'not-recorded', by: 'Jin', url: 'https://county.example.org/other' },
      },
      {
        sourceId: 'with-request',
        origin: 'supplied-by-hand',
        name: 'request-doc.txt',
        supplied: {
          when: 'with-the-request',
          by: 'supplied with the request',
          url: 'https://county.example.org/plan',
        },
      },
    ]);

    const table = renderSourceOrigins([
      {
        fieldId: ZONING.fieldId,
        status: 'evidenced',
        sources: [origins.get('after-refusal')!],
      },
      { fieldId: CODE.fieldId, status: 'evidenced', sources: [origins.get('unrecorded')!] },
    ]);
    expect(table).toContain(
      `| \`${ZONING.fieldId}\` | supplied by hand by Jin, after a refused fetch | refused.txt (copy of ${refusedUrl}) |`,
    );
    expect(table).toContain(`| \`${CODE.fieldId}\` | supplied by hand by Jin |`);
  });
});

describe('PB-075 fix: a run with follow-up passes', () => {
  const writeFollowUp = (ws: string, pass: number, receipt: Record<string, unknown>) =>
    writeFileSync(
      join(ws, 'research', `lead-follow-up-receipt-${pass}.json`),
      JSON.stringify({ ...receipt, followUp: { pass, researchedFieldIds: [CODE.fieldId] } }),
    );

  it('scores the latest pass that saved a result, and says which pass it is', async () => {
    const { ws } = await finished('pb075-follow-up');
    const main = JSON.parse(readFileSync(join(ws, LEAD_RECEIPT_FILE), 'utf8')) as Record<
      string,
      unknown
    >;
    expect(scoreLeadRun(ws)).toMatchObject({ pass: 0, receiptPath: LEAD_RECEIPT_FILE });

    // Passes 2 and 10: 10 is the latest by number, not by name.
    writeFollowUp(ws, 2, { ...main, stopReason: 'pass 2' });
    writeFollowUp(ws, 10, { ...main, stopReason: 'pass 10' });
    expect(scoreLeadRun(ws)).toMatchObject({
      pass: 10,
      receiptPath: 'research/lead-follow-up-receipt-10.json',
      stopReason: 'pass 10',
    });

    // A later pass that saved no result: the latest result is scored, and
    // the limitation says so.
    const { researchResultPath: _result, ...noResult } = main;
    writeFollowUp(ws, 11, { ...noResult, outcome: 'interrupted' });
    const score = scoreLeadRun(ws);
    expect(score).toMatchObject({ pass: 10, stopReason: 'pass 10' });
    expect(score.limitations).toContain(
      'follow-up pass 11 (outcome interrupted) saved no research result, so this scores the result of follow-up pass 10.',
    );
  }, 60_000);

  it('refuses when no pass saved a result, naming the latest pass', () => {
    const { ws } = buildLeadWorkspace(roots.newRoot, 'pb075-follow-up-none', [ZONING.fieldId]);
    mkdirSync(join(ws, 'research'), { recursive: true });
    const receipt = { taskId: 'pb075-follow-up-none', outcome: 'failed', error: 'configuration' };
    writeFileSync(join(ws, LEAD_RECEIPT_FILE), JSON.stringify(receipt));
    writeFollowUp(ws, 1, { ...receipt, error: 'no document was supplied' });
    expect(() => scoreLeadRun(ws)).toThrow(
      "the Lead run's follow-up pass 1 (outcome failed) saved no research result, so there is nothing to score: no document was supplied",
    );
  });
});
