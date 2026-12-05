/**
 * PB-075 tests: scoring a Lead research run's workspace with the evaluation
 * scorer. The workspace comes from an offline Lead run (stub model, loopback
 * pages); the reference is fictional and written to a temporary directory.
 */
import { getField } from '../../src/schemas/field-catalog.js';
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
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
