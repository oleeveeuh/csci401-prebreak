import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  decideAdoptedPackets,
  decideFindings,
  limitToRequested,
  readAdoptedValue,
  toFindingValue,
  type PacketValueReader,
} from '../../src/evidence/finding-rules.js';
import { appendEvidence, readEvidenceStore, type EvidenceState } from '../../src/evidence/store.js';
import { prepareEvidenceOutput } from '../../src/evidence/prepare-output.js';
import { fieldCatalog } from '../../src/schemas/field-catalog.js';
import { buildDocumentManifestFromDocuments } from '../../src/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import { normalizeSubjectLocation } from '../../src/orchestration/subject-location.js';
import { lookupParcelAssessor } from '../../src/orchestration/parcel-assessor.js';
import { lookupSiteGis } from '../../src/orchestration/site-gis.js';
import { searchCodesAndStatutes } from '../../src/orchestration/code-statute-search.js';
import {
  initializeFieldCoverage,
  markUnfinishedRemaining,
  saveFieldCoverage,
  transitionField,
} from '../../src/orchestration/field-coverage.js';
import { saveResearchResult } from '../../src/output/research-result.js';
// @ts-expect-error plain ESM
import { fixtureJurisdictionResolver } from '../../scripts/fixture-jurisdictions.mjs';
// @ts-expect-error plain ESM
import { fixtureAssessorResolver } from '../../scripts/fixture-assessor.mjs';
// @ts-expect-error plain ESM
import { fixtureGisResolver } from '../../scripts/fixture-gis.mjs';
// @ts-expect-error plain ESM
import { fixtureCodeStatuteResolver } from '../../scripts/fixture-code-statute.mjs';

// ─── Hand-built store state ──────────────────────────────────────────────────

const TASK = '11111111-1111-4111-8111-111111111111';

function item(
  evidenceId: string,
  subjectId: string,
  value: string,
  sourceId = `src-${evidenceId}`,
) {
  return {
    evidenceId,
    subjectId,
    fact: {
      factId: `fact-${evidenceId}`,
      value,
      supportingPassage: value,
      sourceId,
      claimType: 'document-extract',
      derivation: 'source-extracted-value',
    },
    confidence: 'medium',
    confidenceRationale: 'test',
    recordedAt: '2026-11-01',
  };
}

function state(evidence: unknown[], conflicts: unknown[] = []): EvidenceState {
  return {
    taskId: TASK,
    assignments: [],
    sources: [],
    facts: [],
    evidence,
    conflicts,
    packets: [],
    exportSources: [],
  } as unknown as EvidenceState;
}

function conflict(subjectId: string, evidenceIds: string[]) {
  return {
    conflictId: `conflict-${subjectId}`,
    subjectId,
    evidenceIds,
    description: 'test',
    recordedAt: '2026-11-01',
  };
}

// ─── toFindingValue ──────────────────────────────────────────────────────────

describe('toFindingValue', () => {
  const read = (kind: Parameters<typeof toFindingValue>[0], value: string, numeric?: number) =>
    toFindingValue(kind, {
      value,
      ...(numeric !== undefined ? { normalizedValue: { numeric, unit: 'acre' } } : {}),
    });

  it('reads each value kind from the stages’ serialized strings', () => {
    expect(read('text', ' R-1 ')).toEqual({ kind: 'text', value: 'R-1' });
    expect(read('number', '0.25')).toEqual({ kind: 'number', value: 0.25 });
    expect(read('number', '0.25 acres', 0.25)).toEqual({ kind: 'number', value: 0.25 });
    expect(read('boolean', 'Yes')).toEqual({ kind: 'boolean', value: true });
    expect(read('boolean', 'false')).toEqual({ kind: 'boolean', value: false });
    expect(read('date', '2020-06-15')).toEqual({ kind: 'date', value: '2020-06-15' });
    expect(read('list', '["a","b"]')).toEqual({ kind: 'list', value: ['a', 'b'] });
    expect(read('list', 'one item')).toEqual({ kind: 'list', value: ['one item'] });
    expect(read('range', '{"min":1,"max":4}')).toEqual({
      kind: 'range',
      value: { min: 1, max: 4 },
    });
    expect(read('location', '34.0556,-117.1825')).toEqual({
      kind: 'location',
      value: { lat: 34.0556, lon: -117.1825 },
    });
    expect(read('location', '{"lat":34.0556,"lon":-117.1825}')).toEqual(
      read('location', '34.0556, -117.1825'),
    );
  });

  it('returns null instead of guessing', () => {
    expect(read('number', 'about a quarter acre')).toBeNull();
    expect(read('boolean', 'maybe')).toBeNull();
    expect(read('date', 'June 2020')).toBeNull();
    expect(read('range', '{"min":5,"max":1}')).toBeNull();
    expect(read('location', '91,0')).toBeNull();
  });
});

// ─── decideFindings ──────────────────────────────────────────────────────────

describe('decideFindings', () => {
  it('makes agreeing values one evidenced finding citing every source', () => {
    const { decisions, skipped } = decideFindings(
      state([item('e1', 'parcel.apn', '0123-456-789'), item('e2', 'parcel.apn', '0123-456-789')]),
      ['parcel.apn'],
    );
    expect(skipped).toEqual([]);
    expect(decisions).toHaveLength(1);
    const [decision] = decisions;
    expect(decision!.finding).toMatchObject({
      status: 'evidenced',
      value: { kind: 'text', value: '0123-456-789' },
      sourceIds: ['src-e1', 'src-e2'],
      candidates: [],
    });
    expect(decision!.valueMappings.map((m) => m.evidenceId)).toEqual(['e1', 'e2']);
  });

  it('keeps every candidate with its own sources when values disagree', () => {
    const { decisions } = decideFindings(
      state([item('e1', 'parcel.gross_acres', '0.25'), item('e2', 'parcel.gross_acres', '0.52')]),
      ['parcel.gross_acres'],
    );
    expect(decisions[0]!.finding).toMatchObject({
      status: 'conflicting',
      sourceIds: ['src-e1', 'src-e2'],
      candidates: [
        { value: { kind: 'number', value: 0.25 }, sourceIds: ['src-e1'] },
        { value: { kind: 'number', value: 0.52 }, sourceIds: ['src-e2'] },
      ],
    });
  });

  it('marks a stored conflict conflicting, and sends agreeing values under one to review', () => {
    const differing = decideFindings(
      state(
        [
          item('e1', 'land_use.base_zoning_code', 'R-1'),
          item('e2', 'land_use.base_zoning_code', 'MU-2'),
        ],
        [conflict('land_use.base_zoning_code', ['e1', 'e2'])],
      ),
      ['land_use.base_zoning_code'],
    );
    expect(differing.decisions[0]!.finding.status).toBe('conflicting');

    const agreeing = decideFindings(
      state(
        [item('e1', 'parcel.apn', 'X-1'), item('e2', 'parcel.apn', 'X-1')],
        [conflict('parcel.apn', ['e1', 'e2'])],
      ),
      ['parcel.apn'],
    );
    expect(agreeing.decisions).toEqual([]);
    expect(agreeing.skipped[0]!.reason).toMatch(/needs review/);
  });

  it('combines list items from several evidence items into one sorted list', () => {
    const { decisions } = decideFindings(
      state([
        item('e1', 'history.permits', 'BLD-2020-1'),
        item('e2', 'history.permits', '["ADU-2023-7"]'),
      ]),
      ['history.permits'],
    );
    expect(decisions[0]!.finding).toMatchObject({
      status: 'evidenced',
      value: { kind: 'list', value: ['ADU-2023-7', 'BLD-2020-1'] },
    });
  });

  it('never reads excluded evidence as a value', () => {
    const exclude = { evidenceIds: new Set(['q1']), reason: 'quotation only' };
    const onlyQuote = decideFindings(
      state([item('q1', 'standards.max_height', 'No building shall exceed 35 feet')]),
      ['standards.max_height'],
      { exclude },
    );
    expect(onlyQuote.decisions).toEqual([]);
    expect(onlyQuote.skipped).toEqual([
      { fieldId: 'standards.max_height', reason: 'quotation only' },
    ]);

    const mixed = decideFindings(
      state([
        item('q1', 'land_use.base_zoning_code', 'Sec. 17.20 text'),
        item('e1', 'land_use.base_zoning_code', 'R-1'),
      ]),
      ['land_use.base_zoning_code'],
      { exclude },
    );
    expect(mixed.decisions[0]!.evidenceIds).toEqual(['e1']);
  });

  it('skips a field whose stored conflict cites excluded evidence', () => {
    const { decisions, skipped } = decideFindings(
      state(
        [item('q1', 'parcel.apn', 'A'), item('e1', 'parcel.apn', 'B')],
        [conflict('parcel.apn', ['q1', 'e1'])],
      ),
      ['parcel.apn'],
      { exclude: { evidenceIds: new Set(['q1']), reason: 'quotation only' } },
    );
    expect(decisions).toEqual([]);
    expect(skipped[0]!.reason).toMatch(/excluded evidence/);
  });

  it('skips unreadable values, missing evidence, and unknown fields with reasons', () => {
    const { decisions, skipped } = decideFindings(
      state([item('e1', 'parcel.gross_acres', 'about a quarter acre')]),
      ['parcel.gross_acres', 'parcel.apn', 'not.a_field'],
    );
    expect(decisions).toEqual([]);
    expect(skipped.map((s) => s.reason)).toEqual([
      'value "about a quarter acre" can\'t be read as number',
      'no value evidence from any stage',
      'not a catalog field',
    ]);
  });
});

// ─── limitToRequested ────────────────────────────────────────────────────────

describe('decideAdoptedPackets', () => {
  const QUOTE = 'Front   35 ft.   35 ft.';
  function packet(fieldId: string, overrides: Record<string, unknown> = {}) {
    return {
      packetId: `packet-${fieldId}`,
      catalogRowId: fieldId,
      resolutionStatus: 'evidenced',
      value: QUOTE,
      proposedFacts: [{ factId: 'fact-q1' }],
      ...overrides,
    };
  }
  function withPackets(evidence: unknown[], packets: unknown[], conflicts: unknown[] = []) {
    return { ...state(evidence, conflicts), packets } as unknown as EvidenceState;
  }
  const feet: PacketValueReader = (_fieldId, adopted) => {
    const match = /(\d+) ft/.exec(adopted.value);
    return match ? { kind: 'number', value: Number(match[1]) } : { refused: 'no feet' };
  };

  it('types an adopted reading in code and maps every cited evidence item to it', () => {
    const quote = item('q1', 'standards.front_setback', `Table 2-3 ${QUOTE}`, 'src-ordinance');
    const { decisions, skipped } = decideAdoptedPackets(
      withPackets([quote], [packet('standards.front_setback')]),
      ['standards.front_setback'],
      feet,
    );
    expect(skipped).toEqual([]);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]!.finding).toMatchObject({
      fieldId: 'standards.front_setback',
      status: 'evidenced',
      value: { kind: 'number', value: 35 },
      sourceIds: ['src-ordinance'],
    });
    expect(decisions[0]!.packetIds).toEqual(['packet-standards.front_setback']);
    expect(decisions[0]!.valueMappings).toEqual([
      { evidenceId: 'q1', value: { kind: 'number', value: 35 } },
    ]);
  });

  it('ignores fields with no packet and refuses every case it cannot decide, with a reason', () => {
    const field = 'standards.front_setback';
    const quote = item('q1', field, QUOTE);
    const cases: [EvidenceState, RegExp][] = [
      [withPackets([quote], [packet(field), packet(field, { packetId: 'p2' })]), /2 adopted/],
      [
        withPackets(
          [quote],
          [packet(field, { resolutionStatus: 'unavailable', value: undefined })],
        ),
        /unavailable/,
      ],
      [withPackets([quote], [packet(field)], [conflict(field, ['q1'])]), /conflict/],
      [withPackets([], [packet(field)]), /no stored evidence/],
      [withPackets([quote], [packet(field, { value: 'None' })]), /could not be typed: no feet/],
    ];
    for (const [input, reason] of cases) {
      const { decisions, skipped } = decideAdoptedPackets(input, [field], feet);
      expect(decisions).toEqual([]);
      expect(skipped).toHaveLength(1);
      expect(skipped[0]!.reason).toMatch(reason);
    }
    expect(decideAdoptedPackets(withPackets([quote], []), [field], feet)).toEqual({
      decisions: [],
      skipped: [],
    });
  });

  it('refuses a reading typed as the wrong kind for the field', () => {
    const quote = item('q1', 'standards.front_setback', QUOTE);
    const text: PacketValueReader = () => ({ kind: 'text', value: '35 ft' });
    const { decisions, skipped } = decideAdoptedPackets(
      withPackets([quote], [packet('standards.front_setback')]),
      ['standards.front_setback'],
      text,
    );
    expect(decisions).toEqual([]);
    expect(skipped[0]!.reason).toMatch(/typed as text, but the field is number/);
  });
});

describe('readAdoptedValue', () => {
  it('takes a list reading only when it is a JSON list of non-empty strings', () => {
    expect(readAdoptedValue('list', '["Single-Family Dwelling", " Farmworker Housing "]')).toEqual({
      kind: 'list',
      value: ['Single-Family Dwelling', 'Farmworker Housing'],
    });
  });

  it.each([
    'Table 2-2 indicates the uses allowed within each agricultural zone',
    '[]',
    '["Single-Family Dwelling", ""]',
    '["Single-Family Dwelling", 3]',
    '{"uses": ["Single-Family Dwelling"]}',
  ])('refuses a list reading that is not a list of values: %j', (raw) => {
    expect(readAdoptedValue('list', raw)).toEqual({
      refused: 'the reading is not a JSON list of values',
    });
  });

  it('reads other kinds as stage values are read', () => {
    expect(readAdoptedValue('text', ' AE20 ')).toEqual({ kind: 'text', value: 'AE20' });
    expect(readAdoptedValue('number', '35')).toEqual({ kind: 'number', value: 35 });
    expect(readAdoptedValue('number', '35 ft')).toEqual({ refused: 'not readable as number' });
  });
});

describe('limitToRequested', () => {
  it('drops evidence and conflicts for unrequested fields and names them', () => {
    const batch = {
      taskId: TASK,
      sources: [{ sourceId: 'src-e1' }],
      evidence: [item('e1', 'parcel.apn', 'A'), item('e2', 'ownership.vesting_owner', 'B')],
      conflicts: [conflict('ownership.vesting_owner', ['e2', 'e3'])],
    } as unknown as Parameters<typeof limitToRequested>[0];
    const { batch: scoped, droppedFieldIds } = limitToRequested(batch, ['parcel.apn']);
    expect(scoped.evidence.map((e) => e.evidenceId)).toEqual(['e1']);
    expect(scoped.conflicts).toEqual([]);
    expect(droppedFieldIds).toEqual(['ownership.vesting_owner']);
    expect(batch.evidence).toHaveLength(2);
  });

  it('leaves a batch without a conflicts array without one', () => {
    const batch = { evidence: [item('e1', 'parcel.apn', 'A')] } as unknown as Parameters<
      typeof limitToRequested
    >[0];
    expect('conflicts' in limitToRequested(batch, ['parcel.apn']).batch).toBe(false);
  });
});

// ─── Through the real stages ─────────────────────────────────────────────────

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('fixture chain to a research result', () => {
  it('exports evidenced and conflicting findings and leaves quotation-only fields remaining', async () => {
    const bundle = mkdtempSync(join(tmpdir(), 'prebreak-rules-'));
    roots.push(bundle);
    const requestedFieldIds = [
      'parcel.apn',
      'parcel.gross_acres',
      'physical.flood_zone',
      'standards.max_height',
      'title.easements',
    ];
    expect(requestedFieldIds.every((id) => fieldCatalog.fields.some((f) => f.id === id))).toBe(
      true,
    );
    const request = {
      version: 1,
      taskId: TASK,
      objective: 'Fixture chain test',
      subject: {
        apn: '0123-456-789',
        address: '100 Main Street, Example, CA 90000',
        jurisdiction: 'City of Example',
        county: 'Example County',
        state: 'CA',
      },
      projectContext: {},
      requestedFieldIds,
      existingFindings: [],
      documents: [],
    };
    const built = buildDocumentManifestFromDocuments({ taskId: TASK, documents: [] }, bundle);
    if (!built.ok) throw new Error(JSON.stringify(built));
    const init = initializeStakeholderWorkspace(request, built.manifest, bundle);
    if (!init.ok) throw new Error(JSON.stringify(init));
    const ws = init.workspacePath;
    const retrievedOn = '2026-11-01' as const;
    const now = () => new Date('2026-11-01T00:00:00Z');

    const location = await normalizeSubjectLocation(ws, TASK, {
      resolver: fixtureJurisdictionResolver(),
      retrievedOn,
    });
    const common = { locationPath: location.relativePath, retrievedOn };
    const outcomes = [
      location,
      await lookupParcelAssessor(ws, TASK, { ...common, resolver: fixtureAssessorResolver() }),
      await lookupSiteGis(ws, TASK, { ...common, resolver: fixtureGisResolver() }),
    ];
    const law = await searchCodesAndStatutes(ws, TASK, {
      ...common,
      resolver: fixtureCodeStatuteResolver(),
      now,
    });
    for (const outcome of [...outcomes, law]) {
      const scoped = limitToRequested(outcome.proposals, requestedFieldIds);
      if (scoped.batch.sources.length) appendEvidence(ws, scoped.batch);
    }

    const { decisions, skipped } = decideFindings(readEvidenceStore(ws, TASK), requestedFieldIds, {
      exclude: {
        evidenceIds: new Set(law.proposals.evidence.map((e) => e.evidenceId)),
        reason: 'quotation only',
      },
    });
    const prepared = prepareEvidenceOutput(ws, TASK, { patchId: 'chain', decisions });
    const coverageInit = initializeFieldCoverage(ws);
    if (!coverageInit.ok) throw new Error(JSON.stringify(coverageInit));
    let coverage = coverageInit.coverage;
    for (const { finding } of decisions) {
      coverage = transitionField(coverage, finding.fieldId, 'assigned');
      coverage = transitionField(coverage, finding.fieldId, 'attempted');
      coverage = transitionField(coverage, finding.fieldId, 'completed', finding.status);
    }
    saveFieldCoverage(ws, markUnfinishedRemaining(coverage));
    const { output } = saveResearchResult(ws, { ...prepared, summary: 'Fixture chain test.' });

    const status = Object.fromEntries(
      output.dossierPatches[0]!.facts.map((fact) => [fact.fieldId, fact.status]),
    );
    expect(status).toEqual({
      'parcel.apn': 'evidenced',
      'parcel.gross_acres': 'conflicting',
      'physical.flood_zone': 'evidenced',
    });
    expect(output.remainingFieldIds).toEqual(['standards.max_height', 'title.easements']);
    expect(skipped).toEqual([
      { fieldId: 'standards.max_height', reason: 'quotation only' },
      { fieldId: 'title.easements', reason: 'no value evidence from any stage' },
    ]);
  });
});
