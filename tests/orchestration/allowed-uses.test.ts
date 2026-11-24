/**
 * PB-059 tests: ingesting a use table's column as standards.allowed_uses
 * evidence, one item per use, and PB-033 skipping its paid launch once the
 * list is in the store. Fictional table, real workspaces.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendEvidence, readEvidenceStore } from '../../src/evidence/store.js';
import { decideFindings } from '../../src/evidence/finding-rules.js';
import { ALLOWED_USES_FIELD, ingestUseTable } from '../../src/orchestration/allowed-uses.js';
import {
  runStandardsSynthesis,
  type StandardsSynthesisInputs,
} from '../../src/orchestration/standards-stage.js';
import {
  searchCodesAndStatutes,
  type CodeStatuteResolver,
} from '../../src/orchestration/code-statute-search.js';
import type { LoadedUseTable } from '../../src/documents/use-table.js';
import {
  PRODUCED_AT,
  RETRIEVED_ON,
  now,
  cleanupLookupWorkspaces,
  prepareLookupWorkspace,
} from '../helpers/land-use-fixtures.js';
// @ts-expect-error plain ESM
import { fixtureStandardsResolver } from '../../scripts/fixture-standards.mjs';

afterEach(cleanupLookupWorkspaces);

const SHA = 'a'.repeat(64);
const RECORDED_AT = '2026-11-23T06:00:00.000Z';

const TABLE: LoadedUseTable = {
  recordId: 'fictional-ordinance',
  sha256: SHA,
  spec: {
    title: 'TABLE X',
    columns: ['AE', 'AL'],
    codes: { P: 'permitted use', C: 'conditional use permit required' },
    keyHeading: 'Key',
  },
  reading: {
    pages: [3, 4],
    refusals: [],
    rows: [
      { page: 3, use: 'Crop Production', codes: { AE: 'P', AL: 'P' } },
      { page: 3, use: 'Golf Courses', codes: { AL: 'C' } },
      { page: 4, use: 'Single-Family Dwelling', codes: { AE: 'P' } },
      { page: 4, use: 'Racetracks', codes: { AE: 'C' } },
    ],
  },
};

/** The PB-029 quotation the list items cite the source of. */
function seedQuotation(ws: string, taskId: string, sha256 = SHA): void {
  appendEvidence(ws, {
    taskId,
    sources: [
      {
        sourceId: 'ordinance-src',
        citation: `document:doc-1;sha256:${sha256}`,
        publisher: 'Fictional County',
        authority: 'municipal-code',
        retrievedOn: RETRIEVED_ON,
      },
    ],
    evidence: [
      {
        evidenceId: 'quote-ev',
        subjectId: ALLOWED_USES_FIELD,
        fact: {
          factId: 'quote-fact',
          value: 'Table X lists the uses allowed in each zone (fictional).',
          supportingPassage: 'Table X lists the uses allowed in each zone (fictional).',
          supportingLocator: 'page 3',
          sourceId: 'ordinance-src',
          claimType: 'regulatory-standard',
          derivation: 'direct-source-quotation',
        },
        confidence: 'high',
        confidenceRationale: 'Direct code quotation (fictional test).',
        recordedAt: RECORDED_AT,
      },
    ],
  });
}

async function workspace(taskId: string) {
  return prepareLookupWorkspace(taskId, { requestedFieldIds: [ALLOWED_USES_FIELD] });
}

describe('PB-059: ingestUseTable', () => {
  it('writes one cited item per use the zone allows, which the rules merge into one list', async () => {
    const taskId = 'pb059-ingest';
    const w = await workspace(taskId);
    seedQuotation(w.ws, taskId);

    const result = ingestUseTable(w.ws, taskId, TABLE, ['AE20']);
    expect(result.kind).toBe('ingested');
    if (result.kind !== 'ingested') return;
    expect(result.column).toBe('AE');
    expect(result.evidenceIds).toHaveLength(3);

    const state = readEvidenceStore(w.ws, taskId);
    const items = state.evidence.filter((item) => result.evidenceIds.includes(item.evidenceId));
    expect(items.map((item) => item.fact.supportingLocator).sort()).toEqual([
      'TABLE X, page 3, column AE, row "Crop Production"',
      'TABLE X, page 4, column AE, row "Racetracks"',
      'TABLE X, page 4, column AE, row "Single-Family Dwelling"',
    ]);
    expect(items.every((item) => item.fact.sourceId === 'ordinance-src')).toBe(true);
    expect(items.every((item) => item.fact.derivation === 'source-extracted-value')).toBe(true);

    const { decisions } = decideFindings(state, [ALLOWED_USES_FIELD], {
      exclude: { evidenceIds: new Set(['quote-ev']), reason: 'PB-029 quotation' },
    });
    expect(decisions[0]!.finding).toMatchObject({
      status: 'evidenced',
      value: {
        kind: 'list',
        value: [
          'Crop Production: P (permitted use)',
          'Racetracks: C (conditional use permit required)',
          'Single-Family Dwelling: P (permitted use)',
        ],
      },
      sourceIds: ['ordinance-src'],
    });
  });

  it('adds nothing when run again', async () => {
    const taskId = 'pb059-idempotent';
    const w = await workspace(taskId);
    seedQuotation(w.ws, taskId);
    const first = ingestUseTable(w.ws, taskId, TABLE, ['AE20']);
    const second = ingestUseTable(w.ws, taskId, TABLE, ['AE20']);
    expect(second).toEqual({ ...first, kind: 'idempotent' });
    const items = readEvidenceStore(w.ws, taskId).evidence.filter(
      (item) => item.fact.derivation === 'source-extracted-value',
    );
    expect(items).toHaveLength(3);
  });

  it('refuses the whole list when the table was not read in full', () => {
    const partial = { ...TABLE, reading: { ...TABLE.reading, refusals: ['page 4: a stray mark'] } };
    const result = ingestUseTable('/unused', 'unused', partial, ['AE20']);
    expect(result).toEqual({
      kind: 'skipped',
      reason: 'TABLE X could not be read in full: page 4: a stray mark',
    });
  });

  it('reads no list for a split-zoned site or a district without a column', () => {
    expect(ingestUseTable('/unused', 'unused', TABLE, ['AE20', 'AL20']).kind).toBe('skipped');
    const other = ingestUseTable('/unused', 'unused', TABLE, ['RS-5']);
    expect(other).toMatchObject({ kind: 'skipped', reason: expect.stringMatching(/no column/) });
  });

  it('cites nothing it cannot tie to the saved document', async () => {
    const taskId = 'pb059-no-quote';
    const w = await workspace(taskId);
    seedQuotation(w.ws, taskId, 'b'.repeat(64));
    const result = ingestUseTable(w.ws, taskId, TABLE, ['AE20']);
    expect(result).toMatchObject({
      kind: 'skipped',
      reason: expect.stringMatching(/no PB-029 quotation/),
    });
  });
});

describe('PB-059: PB-033 with the list in the store', () => {
  it('skips the paid launch for allowed_uses', async () => {
    const taskId = 'pb059-skip-launch';
    const w = await workspace(taskId);
    const law = await searchCodesAndStatutes(w.ws, w.taskId, {
      resolver: fixtureStandardsResolver({ mode: 'found' }) as CodeStatuteResolver,
      locationPath: w.locationPath,
      retrievedOn: RETRIEVED_ON,
      now,
    });
    seedQuotation(w.ws, taskId);
    const ingested = ingestUseTable(w.ws, taskId, TABLE, ['AE20']);
    expect(ingested.kind).toBe('ingested');

    const launchSpy = vi.fn();
    const runtime: StandardsSynthesisInputs['runtime'] = { launchSubagent: launchSpy };
    const result = await runStandardsSynthesis(
      w.ws,
      taskId,
      { handoffs: { law }, runtime },
      {
        requestedFieldIds: [ALLOWED_USES_FIELD],
        producedAt: PRODUCED_AT,
        recordedAt: RECORDED_AT,
        limits: { maxElapsedMs: 5_000 },
      },
    );
    expect(launchSpy).not.toHaveBeenCalled();
    const skipped = result.outcomes.find((outcome) => outcome.kind === 'deterministic-skipped');
    expect(skipped).toMatchObject({
      fieldId: ALLOWED_USES_FIELD,
      reason: expect.stringMatching(/ingestUseTable/),
    });
    expect(result.attemptedFieldIds).toContain(ALLOWED_USES_FIELD);
  });
});
