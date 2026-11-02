import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  GIS_FIELDS,
  GIS_NUMBER_TOLERANCE,
  invalidValueReason,
  lookupSiteGis,
  readSiteGis,
  type GisResolver,
} from '../../src/orchestration/site-gis.js';
import { normalizeSubjectLocation } from '../../src/orchestration/subject-location.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import { buildDocumentManifestFromDocuments } from '../../src/orchestration/document-manifest.js';
import { appendEvidence, evidenceRecordId, readEvidenceStore } from '../../src/evidence/store.js';
// @ts-expect-error plain ESM
import { fixtureJurisdictionResolver } from '../../scripts/fixture-jurisdictions.mjs';
// @ts-expect-error plain ESM
import { fixtureGisResolver, FIXTURE_GIS_SOURCES } from '../../scripts/fixture-gis.mjs';

const roots: string[] = [];
const tmpRoot = () => {
  const dir = mkdtempSync(join(tmpdir(), 'prebreak-gis-'));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const CLOCK = { retrievedOn: '2026-10-26' as const };
const ALL_GIS = [...GIS_FIELDS];

async function setup(
  taskId: string,
  requestedFieldIds: string[] = ALL_GIS,
  subject: Record<string, unknown> = {},
) {
  const request = {
    version: 1,
    taskId,
    objective: 'Synthetic GIS fixture',
    subject: {
      apn: '0123-456-789',
      address: '100 North Main Street, Example, CA 90000',
      jurisdiction: 'City of Example',
      county: 'Example County',
      state: 'CA',
      coordinates: { lat: 34.0556, lon: -117.1825 },
      ...subject,
    },
    projectContext: {},
    requestedFieldIds,
    existingFindings: [],
    documents: [],
  };
  const built = buildDocumentManifestFromDocuments({ taskId, documents: [] }, tmpRoot());
  if (!built.ok) throw new Error(JSON.stringify(built));
  const ws = initializeStakeholderWorkspace(request, built.manifest, tmpRoot());
  if (!ws.ok) throw new Error(JSON.stringify(ws));
  const location = await normalizeSubjectLocation(ws.workspacePath, taskId, {
    resolver: fixtureJurisdictionResolver(),
    ...CLOCK,
  });
  return { ws: ws.workspacePath, locationPath: location.relativePath };
}

async function lookup(taskId: string, mode = 'found', requested: string[] = ALL_GIS, subject = {}) {
  const { ws, locationPath } = await setup(taskId, requested, subject);
  const outcome = await lookupSiteGis(ws, taskId, {
    resolver: fixtureGisResolver({ mode }) as GisResolver,
    locationPath,
    ...CLOCK,
  });
  return { ws, locationPath, outcome };
}

const subjects = (outcome: Awaited<ReturnType<typeof lookupSiteGis>>) => [
  ...new Set(outcome.proposals.evidence.map((e) => e.subjectId)),
];
const valueOf = (outcome: Awaited<ReturnType<typeof lookupSiteGis>>, fieldId: string) =>
  outcome.proposals.evidence.filter((e) => e.subjectId === fieldId).map((e) => e.fact.value);
const expectAllFieldsAccounted = (outcome: Awaited<ReturnType<typeof lookupSiteGis>>) => {
  if (outcome.result.kind !== 'found') throw new Error('expected a found result');
  const accounted = new Set([
    ...outcome.result.proposedFieldIds,
    ...outcome.result.coverageGaps.flatMap((gap) => gap.fieldIds),
    ...outcome.result.unconfirmed.flatMap((entry) => entry.fieldIds),
    ...outcome.result.invalidValues.map((invalid) => invalid.fieldId),
    ...outcome.result.outOfScope.map((entry) => entry.fieldId),
  ]);
  for (const fieldId of ALL_GIS) expect(accounted.has(fieldId), fieldId).toBe(true);
};

describe('PB-026: parcel geometry', () => {
  it('retrieves coordinates, boundary, lot dimensions, frontage, and acreage', async () => {
    const { outcome } = await lookup('gis-geometry');
    expect(outcome.result.kind).toBe('found');
    expect(valueOf(outcome, 'parcel.location')).toEqual(['{"lat":34.0556,"lon":-117.1825}']);
    expect(valueOf(outcome, 'parcel.boundary')[0]).toMatch(/^Polygon reference/);
    expect(valueOf(outcome, 'parcel.lot_dimensions')).toEqual(['120 ft x 189 ft (approximate)']);
    expect(valueOf(outcome, 'parcel.frontage')).toEqual(['120']);
    const frontage = outcome.proposals.facts.find((f) => f.value === '120')!;
    expect(frontage.normalizedValue).toEqual({ numeric: 120, unit: 'ft' });
    expect(frontage.claimType).toBe('measured-quantity');
  });
});

describe('PB-026: terrain, hazard, transit, and context layers', () => {
  it('retrieves topography, slope, hazards, and transit', async () => {
    const { outcome } = await lookup('gis-layers');
    expect(valueOf(outcome, 'physical.slope')).toEqual(['{"min":1,"max":4}']);
    expect(valueOf(outcome, 'physical.topography')).toEqual(['Gently sloping to the southwest']);
    for (const fieldId of [
      'physical.flood_zone',
      'physical.fault_zone',
      'physical.liquefaction',
      'physical.landslide',
      'physical.wildfire',
      'services.transit',
    ]) {
      expect(valueOf(outcome, fieldId), fieldId).toHaveLength(1);
    }
    expect(JSON.parse(valueOf(outcome, 'services.transit')[0]!)).toHaveLength(2);
  });
});

describe('PB-026: layers must refer to the correct parcel', () => {
  it('treats a point-only match as unconfirmed and proposes nothing from it', async () => {
    const { outcome } = await lookup('gis-point', 'point-only');
    if (outcome.result.kind !== 'found') throw new Error('expected found');
    expect(outcome.result.unconfirmed).toEqual([
      {
        layer: 'parcel-geometry',
        fieldIds: [
          'parcel.location',
          'parcel.boundary',
          'parcel.gross_acres',
          'parcel.lot_dimensions',
          'parcel.frontage',
        ],
        reason: 'matched by a point only, which does not prove parcel identity',
      },
    ]);
    expect(subjects(outcome).filter((id) => id.startsWith('parcel.'))).toEqual([]);
    // The other layers, matched by boundary, still count.
    expect(valueOf(outcome, 'physical.flood_zone')).toHaveLength(1);
  });

  it('rejects a layer that names a different APN', async () => {
    const { outcome } = await lookup('gis-wrong-apn', 'wrong-apn');
    if (outcome.result.kind !== 'found') throw new Error('expected found');
    expect(outcome.result.unconfirmed[0]!.reason).toBe(
      'the result names APN 9999-999-999, not 0123-456-789',
    );
    expect(valueOf(outcome, 'parcel.gross_acres')).toEqual([]);
  });

  it('matches the APN regardless of punctuation', async () => {
    const { ws, locationPath } = await setup('gis-apn-format');
    const outcome = await lookupSiteGis(ws, 'gis-apn-format', {
      resolver: fixtureGisResolver({ apn: '0123456789' }) as GisResolver,
      locationPath,
      ...CLOCK,
    });
    expect(valueOf(outcome, 'parcel.gross_acres')).toEqual(['0.52']);
  });

  it('confirms nothing when PB-024 has no APN', async () => {
    const { outcome } = await lookup('gis-no-apn', 'found', ALL_GIS, { apn: null });
    if (outcome.result.kind !== 'found') throw new Error('expected found');
    expect(outcome.proposals.evidence).toEqual([]);
    expect(
      outcome.result.unconfirmed.every(
        (u) => u.reason === 'PB-024 has no APN to confirm the parcel against',
      ),
    ).toBe(true);
  });
});

describe('PB-026: missing coverage is recorded and never a clear condition', () => {
  it('records a layer with no data as a coverage gap and proposes no value for it', async () => {
    const { outcome } = await lookup('gis-not-covered', 'not-covered');
    if (outcome.result.kind !== 'found') throw new Error('expected found');
    expect(outcome.result.coverageGaps).toContainEqual({
      layer: 'flood-hazard',
      fieldIds: ['physical.flood_zone'],
      coverage: 'not-covered',
      note: 'the fixture location falls outside the mapped flood panels',
    });
    // Every requested GIS field is accounted for: the fixture's gap plus a
    // '(no layer)' entry for each field no returned layer informs, and the
    // fields the fixture's covered layers proposed.
    expectAllFieldsAccounted(outcome);
    // No value at all: not "Zone X", not "no flood hazard".
    expect(valueOf(outcome, 'physical.flood_zone')).toEqual([]);
    expect(outcome.result.proposedFieldIds).not.toContain('physical.flood_zone');
  });

  it('records an unreadable layer for every field it informs', async () => {
    const { outcome } = await lookup('gis-layer-down', 'layer-unavailable');
    if (outcome.result.kind !== 'found') throw new Error('expected found');
    expect(outcome.result.coverageGaps).toContainEqual({
      layer: 'seismic',
      fieldIds: ['physical.fault_zone', 'physical.liquefaction', 'physical.landslide'],
      coverage: 'unavailable',
      note: 'fixture seismic service error',
    });
    expectAllFieldsAccounted(outcome);
    expect(valueOf(outcome, 'physical.liquefaction')).toEqual([]);
  });

  it('refuses a resolver that puts a value on an uncovered layer', async () => {
    const { ws, locationPath } = await setup('gis-sneaky');
    const sneaky: GisResolver = {
      name: 'sneaky',
      version: '1',
      resolve: async () => ({
        kind: 'found',
        sources: FIXTURE_GIS_SOURCES,
        layers: [
          {
            layer: 'flood-hazard',
            sourceIndex: 2,
            fieldIds: ['physical.flood_zone'],
            coverage: 'not-covered',
            parcelMatch: { basis: 'boundary', apn: '0123-456-789' },
            values: { 'physical.flood_zone': { value: 'No flood hazard' } },
          },
        ],
      }),
    };
    const outcome = await lookupSiteGis(ws, 'gis-sneaky', {
      resolver: sneaky,
      locationPath,
      ...CLOCK,
    });
    expect(outcome.result).toMatchObject({ kind: 'unavailable' });
    expect(outcome.result.kind === 'unavailable' && outcome.result.reason).toMatch(
      /is not-covered and must not carry values/,
    );
    expect(outcome.proposals.evidence).toEqual([]);
  });

  for (const [mode, kind] of [
    ['unavailable', 'unavailable'],
    ['not-found', 'not-found'],
    ['ambiguous', 'ambiguous'],
    ['throws', 'unavailable'],
  ] as const) {
    it(`publishes a ${kind} artifact with no proposals when the resolver ${mode === 'throws' ? 'throws' : `says ${mode}`}`, async () => {
      const { ws, outcome } = await lookup(`gis-${mode}`, mode);
      expect(outcome.result.kind).toBe(kind);
      expect(outcome.proposals.evidence).toEqual([]);
      expect(readSiteGis(ws, `gis-${mode}`, outcome.relativePath).result).toEqual(outcome.result);
    });
  }
});

describe('PB-026: source and retrieval metadata', () => {
  it('gives every proposed value a source with citation, publisher, and retrieval date', async () => {
    const { outcome } = await lookup('gis-sources');
    const sources = new Map(outcome.proposals.sources.map((s) => [s.sourceId, s]));
    expect(outcome.proposals.facts.length).toBeGreaterThan(0);
    for (const fact of outcome.proposals.facts) {
      const source = sources.get(fact.sourceId)!;
      expect(source, fact.factId).toBeDefined();
      expect(source).toMatchObject({
        retrievedOn: '2026-10-26',
        asOf: '2026-01-01',
        authority: 'agency-database',
      });
      expect(source.citation.length).toBeGreaterThan(0);
      expect(source.publisher.length).toBeGreaterThan(0);
    }
    // Each layer's issuing level of government travels to the export metadata.
    const levels = new Map(
      outcome.proposals.exportSources.map((s) => [s.sourceId, s.authorityLevel]),
    );
    const flood = outcome.proposals.facts.find((f) => f.value.startsWith('Zone X'))!;
    expect(levels.get(flood.sourceId)).toBe('federal');
    // The artifact keeps each layer with its source and coverage.
    if (outcome.result.kind !== 'found') throw new Error('expected found');
    expect(outcome.result.layers.map((l) => l.layer)).toContain('flood-hazard');
  });

  it('cites only the sources that support a proposed value', async () => {
    const { outcome } = await lookup('gis-used-sources');
    // The regional parcel source is only used in conflict mode.
    expect(outcome.proposals.sources).toHaveLength(6);
  });
});

describe('PB-026: scope', () => {
  it('proposes only requested GIS fields, and the batch stores cleanly', async () => {
    const requested = ['parcel.gross_acres', 'physical.flood_zone'];
    const { ws, outcome } = await lookup('gis-partial', 'found', requested);
    expect(subjects(outcome).sort()).toEqual(requested);
    if (outcome.result.kind !== 'found') throw new Error('expected found');
    expect(outcome.result.outOfScope.map((e) => e.reason)).toContain('not requested by this task');
    // The PB-025 failure mode: unrequested evidence made the whole batch fail.
    appendEvidence(ws, outcome.proposals);
    expect(readEvidenceStore(ws, 'gis-partial').evidence).toHaveLength(2);
  });

  it('leaves fields owned by other stages out, with the reason', async () => {
    const requested = [...ALL_GIS, 'land_use.planning_area', 'physical.trees'];
    const { outcome } = await lookup('gis-extra', 'extra-fields', requested);
    if (outcome.result.kind !== 'found') throw new Error('expected found');
    expect(outcome.result.outOfScope).toEqual(
      expect.arrayContaining([
        { fieldId: 'land_use.planning_area', reason: 'belongs to PB-028 zoning and planning' },
        { fieldId: 'physical.trees', reason: 'not a GIS layer field' },
      ]),
    );
    expect(subjects(outcome)).not.toContain('land_use.planning_area');
  });

  it('publishes unavailable when the task requests no GIS fields', async () => {
    const { outcome } = await lookup('gis-none', 'found', ['ownership.vesting_owner']);
    expect(outcome.result).toEqual({
      kind: 'unavailable',
      reason: 'the task requests no GIS fields',
    });
  });
});

describe('PB-026: resolver output is validated', () => {
  it('turns a layer that names a missing source into unavailable instead of throwing', async () => {
    const { ws, locationPath } = await setup('gis-bad-index');
    const resolver: GisResolver = {
      name: 'bad-index',
      version: '1',
      resolve: async () => ({
        kind: 'found',
        sources: [FIXTURE_GIS_SOURCES[0]],
        layers: [
          {
            layer: 'terrain',
            sourceIndex: 4,
            fieldIds: ['physical.topography'],
            coverage: 'covered',
            parcelMatch: { basis: 'apn', apn: '0123-456-789' },
            values: { 'physical.topography': { value: 'Flat' } },
          },
        ],
      }),
    };
    const outcome = await lookupSiteGis(ws, 'gis-bad-index', { resolver, locationPath, ...CLOCK });
    expect(outcome.result.kind === 'unavailable' && outcome.result.reason).toMatch(
      /names source 4, but there are 1/,
    );
  });

  it('records a value that does not fit the field kind, without proposing it', async () => {
    const { outcome } = await lookup('gis-invalid', 'invalid-value');
    if (outcome.result.kind !== 'found') throw new Error('expected found');
    expect(outcome.result.invalidValues).toEqual([
      {
        layer: 'terrain',
        fieldId: 'physical.slope',
        value: 'gentle',
        reason: 'not a {"min","max"} range',
      },
    ]);
    expect(valueOf(outcome, 'physical.slope')).toEqual([]);
  });

  it('checks each value kind', () => {
    expect(invalidValueReason('number', '0.52')).toBeUndefined();
    expect(invalidValueReason('number', 'about half')).toBe('not a number');
    expect(invalidValueReason('range', '{"min":5,"max":1}')).toBe('range min exceeds max');
    expect(invalidValueReason('list', '[]')).toBe('not a non-empty JSON list of strings');
    expect(invalidValueReason('location', '{"lat":95,"lon":0}')).toBe(
      'not a {"lat","lon"} location',
    );
    expect(invalidValueReason('location', '{"lat":34,"lon":-117}')).toBeUndefined();
  });
});

describe('PB-026: conflicts', () => {
  it('records two GIS layers that disagree, and the batch stores cleanly', async () => {
    const { ws, outcome } = await lookup('gis-conflict', 'conflict');
    expect(outcome.proposals.conflicts).toHaveLength(1);
    expect(outcome.proposals.conflicts[0]).toMatchObject({
      subjectId: 'parcel.gross_acres',
      description: '2 evidence items carry 2 distinct values for parcel.gross_acres: 0.52 vs 0.61',
    });
    appendEvidence(ws, outcome.proposals);
    expect(readEvidenceStore(ws, 'gis-conflict').conflicts).toHaveLength(1);
  });

  it('records a disagreement with evidence already in the store, such as assessor acreage', async () => {
    const taskId = 'gis-vs-assessor';
    const { ws, locationPath } = await setup(taskId);
    const sourceId = evidenceRecordId('source', taskId, 'assessor');
    const fact = {
      factId: evidenceRecordId('fact', taskId, 'assessor-acres'),
      value: '0.60',
      supportingPassage: 'Assessor record lists 0.60 acres',
      sourceId,
      claimType: 'document-extract' as const,
      derivation: 'source-extracted-value' as const,
    };
    appendEvidence(ws, {
      taskId,
      sources: [
        {
          sourceId,
          citation: 'Assessor',
          publisher: 'County',
          authority: 'agency-database',
          retrievedOn: '2026-10-26',
        },
      ],
      facts: [fact],
      evidence: [
        {
          evidenceId: evidenceRecordId('evidence', taskId, 'assessor-acres'),
          subjectId: 'parcel.gross_acres',
          fact,
          confidence: 'medium',
          confidenceRationale: 'assessor',
          recordedAt: '2026-10-26',
        },
      ],
    });
    const outcome = await lookupSiteGis(ws, taskId, {
      resolver: fixtureGisResolver() as GisResolver,
      locationPath,
      ...CLOCK,
    });
    expect(outcome.proposals.conflicts).toHaveLength(1);
    expect(outcome.proposals.conflicts[0]!.evidenceIds).toContain(
      evidenceRecordId('evidence', taskId, 'assessor-acres'),
    );
    appendEvidence(ws, outcome.proposals);
    expect(readEvidenceStore(ws, taskId).conflicts).toHaveLength(1);
  });

  it(`treats numbers within ${GIS_NUMBER_TOLERANCE * 100}% as agreeing`, async () => {
    const { ws, locationPath } = await setup('gis-rounding');
    const resolver: GisResolver = {
      name: 'rounding',
      version: '1',
      resolve: async () => ({
        kind: 'found',
        sources: FIXTURE_GIS_SOURCES.slice(0, 2),
        layers: [0, 1].map((sourceIndex) => ({
          layer: `parcels-${sourceIndex}`,
          sourceIndex,
          fieldIds: ['parcel.gross_acres'],
          coverage: 'covered',
          parcelMatch: { basis: 'apn', apn: '0123-456-789' },
          values: { 'parcel.gross_acres': { value: sourceIndex === 0 ? '0.520' : '0.523' } },
        })),
      }),
    };
    const outcome = await lookupSiteGis(ws, 'gis-rounding', { resolver, locationPath, ...CLOCK });
    expect(outcome.proposals.evidence).toHaveLength(2);
    expect(outcome.proposals.conflicts).toEqual([]);
  });
});

describe('PB-026: re-runs', () => {
  it('re-runs and re-appends cleanly with the same conflict text', async () => {
    // Several task IDs, because the stored order of evidence follows its
    // hashed ID: one ID alone can pass by luck.
    for (const taskId of ['gis-rerun-a', 'gis-rerun-b', 'gis-rerun-c', 'gis-rerun-d']) {
      const { ws, locationPath, outcome } = await lookup(taskId, 'conflict');
      expect(outcome.proposals.conflicts).toHaveLength(1);
      appendEvidence(ws, outcome.proposals);
      const again = await lookupSiteGis(ws, taskId, {
        resolver: fixtureGisResolver({ mode: 'conflict' }) as GisResolver,
        locationPath,
        ...CLOCK,
      });
      expect(again.proposals.conflicts).toEqual(outcome.proposals.conflicts);
      expect(() => appendEvidence(ws, again.proposals)).not.toThrow();
      expect(readEvidenceStore(ws, taskId).conflicts).toHaveLength(1);
    }
  });
});

describe('PB-026: artifacts', () => {
  it('is idempotent: the same inputs publish the same artifact once', async () => {
    const { ws, locationPath, outcome } = await lookup('gis-repeat');
    const again = await lookupSiteGis(ws, 'gis-repeat', {
      resolver: fixtureGisResolver() as GisResolver,
      locationPath,
      ...CLOCK,
    });
    expect(again.relativePath).toBe(outcome.relativePath);
    expect(again.repeated).toBe(true);
    expect(again.proposals).toEqual(outcome.proposals);
  });

  it('reads an artifact back and refuses a tampered one', async () => {
    const { ws, outcome } = await lookup('gis-read');
    expect(readSiteGis(ws, 'gis-read', outcome.relativePath).result).toEqual(outcome.result);
    writeFileSync(outcome.path, readFileSync(outcome.path, 'utf8').replace('Zone X', 'Zone A'));
    expect(() => readSiteGis(ws, 'gis-read', outcome.relativePath)).toThrow(/hash mismatch/);
  });

  it('requires a retrieval date', async () => {
    const { ws, locationPath } = await setup('gis-no-date');
    await expect(
      lookupSiteGis(ws, 'gis-no-date', {
        resolver: fixtureGisResolver() as GisResolver,
        locationPath,
        retrievedOn: '' as '2026-10-26',
      }),
    ).rejects.toThrow();
  });
});

describe('PB-026: review-fix regressions', () => {
  /** One valid GIS source spec, for inline resolvers. */
  const sourceSpec = {
    citation: 'Example County GIS',
    publisher: 'Example County',
    service: 'parcels/0',
    authorityLevel: 'county' as const,
    outputSource: { sourceType: 'gis-layer', title: 'Parcels', locator: 'layer:0', primary: false },
  };
  const apnLayer = (layer: string, fieldIds: string[], values: Record<string, unknown>) => ({
    layer,
    sourceIndex: 0,
    fieldIds,
    coverage: 'covered' as const,
    parcelMatch: { basis: 'apn' as const, apn: '0123456789' },
    values,
  });
  const inlineResolver = (layers: unknown[]): GisResolver => ({
    name: 'inline-gis',
    version: '1',
    resolve: async () => ({ kind: 'found', sources: [sourceSpec], layers }),
  });

  it('does not crash when the store holds a non-JSON value for a JSON-kind field', async () => {
    const taskId = 'gis-garbage-store';
    const { ws, locationPath } = await setup(taskId, ['physical.slope']);
    const sourceId = evidenceRecordId('source', taskId, 'old-report');
    const fact = {
      factId: evidenceRecordId('fact', taskId, 'old-slope'),
      value: '1-4%',
      supportingPassage: 'An old report words the slope as a plain range.',
      sourceId,
      claimType: 'document-extract' as const,
      derivation: 'source-extracted-value' as const,
    };
    appendEvidence(ws, {
      taskId,
      sources: [
        {
          sourceId,
          citation: 'Old report',
          publisher: 'Someone',
          authority: 'secondary-source',
          retrievedOn: '2026-10-26',
        },
      ],
      facts: [fact],
      evidence: [
        {
          evidenceId: evidenceRecordId('evidence', taskId, 'old-slope'),
          subjectId: 'physical.slope',
          fact,
          confidence: 'low',
          confidenceRationale: 'old report',
          recordedAt: '2026-10-26',
        },
      ],
    });
    // The stored value is not valid JSON for the range kind; the stage must
    // still publish an artifact and record the disagreement.
    const outcome = await lookupSiteGis(ws, taskId, {
      resolver: fixtureGisResolver() as GisResolver,
      locationPath,
      ...CLOCK,
    });
    expect(outcome.result.kind).toBe('found');
    expect(outcome.proposals.conflicts).toHaveLength(1);
    expect(outcome.proposals.conflicts[0]!.description).toContain('distinct values');
    appendEvidence(ws, outcome.proposals);
    expect(readEvidenceStore(ws, taskId).conflicts).toHaveLength(1);
  });

  it('creates no phantom conflict between byte-identical malformed values', async () => {
    const taskId = 'gis-garbage-identical';
    const { ws, locationPath } = await setup(taskId, ['physical.slope']);
    const poisoned = (n: string) => {
      const sourceId = evidenceRecordId('source', taskId, `old-${n}`);
      const fact = {
        factId: evidenceRecordId('fact', taskId, `old-slope-${n}`),
        value: '1-4%',
        supportingPassage: `Report ${n} words the slope as a plain range.`,
        sourceId,
        claimType: 'document-extract' as const,
        derivation: 'source-extracted-value' as const,
      };
      return {
        sources: [
          {
            sourceId,
            citation: `Old report ${n}`,
            publisher: 'Someone',
            authority: 'secondary-source' as const,
            retrievedOn: '2026-10-26',
          },
        ],
        facts: [fact],
        evidence: [
          {
            evidenceId: evidenceRecordId('evidence', taskId, `old-slope-${n}`),
            subjectId: 'physical.slope',
            fact,
            confidence: 'low' as const,
            confidenceRationale: 'old report',
            recordedAt: '2026-10-26',
          },
        ],
      };
    };
    appendEvidence(ws, { taskId, ...poisoned('a') });
    appendEvidence(ws, { taskId, ...poisoned('b') });
    const outcome = await lookupSiteGis(ws, taskId, {
      resolver: fixtureGisResolver() as GisResolver,
      locationPath,
      ...CLOCK,
    });
    // Both stored values are the same malformed string; the proposed value is
    // the only distinct one, so there is no "disagreement" among the store's
    // own entries — but the stage's proposal does differ, so exactly one
    // conflict remains.
    expect(outcome.proposals.conflicts).toHaveLength(1);
    expect(outcome.proposals.conflicts[0]!.description).toContain('3 evidence items');
  });

  it('reports a requested field no returned layer informs as a coverage gap', async () => {
    const { ws, locationPath } = await setup('gis-no-layer', [
      'parcel.gross_acres',
      'physical.noise',
    ]);
    const outcome = await lookupSiteGis(ws, 'gis-no-layer', {
      resolver: inlineResolver([
        apnLayer('parcels', ['parcel.gross_acres'], { 'parcel.gross_acres': { value: '0.52' } }),
      ]) as GisResolver,
      locationPath,
      ...CLOCK,
    });
    expect(outcome.result.kind).toBe('found');
    expect(outcome.result.kind === 'found' ? outcome.result.proposedFieldIds : []).toEqual([
      'parcel.gross_acres',
    ]);
    const noise =
      outcome.result.kind === 'found'
        ? outcome.result.coverageGaps.find((gap) => gap.fieldIds.includes('physical.noise'))
        : undefined;
    expect(noise).toBeDefined();
    expect(noise!.layer).toBe('(no layer)');
  });

  it('reports a covered layer that gives no value for an informed field', async () => {
    const { ws, locationPath } = await setup('gis-valueless', [
      'parcel.gross_acres',
      'physical.noise',
    ]);
    const outcome = await lookupSiteGis(ws, 'gis-valueless', {
      resolver: inlineResolver([
        apnLayer('parcels', ['parcel.gross_acres'], { 'parcel.gross_acres': { value: '0.52' } }),
        apnLayer('noise', ['physical.noise'], {}),
      ]) as GisResolver,
      locationPath,
      ...CLOCK,
    });
    const gap =
      outcome.result.kind === 'found'
        ? outcome.result.coverageGaps.find((entry) => entry.layer === 'noise')
        : undefined;
    expect(gap).toBeDefined();
    expect(gap!.fieldIds).toEqual(['physical.noise']);
    expect(gap!.note).toContain('gives no value');
  });

  it('keeps long disagreeing values under the conflict description cap', async () => {
    const pad = 'x'.repeat(2400);
    const long = (lat: number) => JSON.stringify({ lat, lon: -117.18, pad });
    const { ws, locationPath } = await setup('gis-long-conflict', ['parcel.location']);
    const outcome = await lookupSiteGis(ws, 'gis-long-conflict', {
      resolver: inlineResolver([
        apnLayer('parcels-a', ['parcel.location'], { 'parcel.location': { value: long(34.05) } }),
        apnLayer('parcels-b', ['parcel.location'], { 'parcel.location': { value: long(34.06) } }),
      ]) as GisResolver,
      locationPath,
      ...CLOCK,
    });
    expect(outcome.result.kind).toBe('found');
    expect(outcome.proposals.conflicts).toHaveLength(1);
    const description = outcome.proposals.conflicts[0]!.description;
    expect(description.length).toBeLessThan(4096);
    expect(description).toContain('…');
    appendEvidence(ws, outcome.proposals);
    expect(readEvidenceStore(ws, 'gis-long-conflict').conflicts).toHaveLength(1);
  });
});
