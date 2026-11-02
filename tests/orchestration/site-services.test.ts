import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  lookupSiteServices,
  readSiteServices,
  SERVICES_FIELDS,
  SUPPORTING_SOURCE_KINDS,
  type FieldOutcome,
  type ServicesResolver,
} from '../../src/orchestration/site-services.js';
import { normalizeSubjectLocation } from '../../src/orchestration/subject-location.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import { buildDocumentManifestFromDocuments } from '../../src/orchestration/document-manifest.js';
import { appendEvidence, evidenceRecordId, readEvidenceStore } from '../../src/evidence/store.js';
// @ts-expect-error plain ESM
import { fixtureJurisdictionResolver } from '../../scripts/fixture-jurisdictions.mjs';
// @ts-expect-error plain ESM
import * as servicesFixture from '../../scripts/fixture-services.mjs';
const { fixtureServicesResolver, FIXTURE_SERVICES_SOURCES } = servicesFixture;

const roots: string[] = [];
const tmpRoot = () => {
  const dir = mkdtempSync(join(tmpdir(), 'prebreak-services-'));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const CLOCK = { retrievedOn: '2026-10-27' as const };
const ALL = Object.keys(SERVICES_FIELDS);

async function setup(taskId: string, requestedFieldIds: string[] = ALL) {
  const request = {
    version: 1,
    taskId,
    objective: 'Synthetic services fixture',
    subject: {
      apn: '0123-456-789',
      address: '100 North Main Street, Example, CA 90000',
      jurisdiction: 'City of Example',
      county: 'Example County',
      state: 'CA',
      coordinates: { lat: 34.0556, lon: -117.1825 },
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

async function lookup(taskId: string, mode = 'found', requested: string[] = ALL) {
  const { ws, locationPath } = await setup(taskId, requested);
  const outcome = await lookupSiteServices(ws, taskId, {
    resolver: fixtureServicesResolver({ mode }) as ServicesResolver,
    locationPath,
    ...CLOCK,
  });
  return { ws, locationPath, outcome };
}

const fieldsOf = (outcome: Awaited<ReturnType<typeof lookupSiteServices>>) =>
  new Map(outcome.result.fields.map((f) => [f.fieldId, f]));
const field = (outcome: Awaited<ReturnType<typeof lookupSiteServices>>, id: string): FieldOutcome =>
  fieldsOf(outcome).get(id)!;
const valuesOf = (outcome: Awaited<ReturnType<typeof lookupSiteServices>>, id: string) =>
  outcome.proposals.evidence.filter((e) => e.subjectId === id).map((e) => e.fact.value);

describe('PB-027: water, sewer, stormwater, energy, telecommunications, and public services', () => {
  it('supports each service from a source that can show it', async () => {
    const { outcome } = await lookup('svc-services');
    for (const id of [
      'services.water_provider',
      'services.water_service',
      'services.sewer_provider',
      'services.sewer_service',
      'services.stormwater',
      'services.electric',
      'services.telecom',
      'services.fire',
      'services.police',
      'services.schools',
      'services.refuse',
    ]) {
      expect(field(outcome, id).outcome, id).toBe('supported');
    }
    expect(valuesOf(outcome, 'services.water_provider')).toEqual(['Example Water District']);
    expect(JSON.parse(valuesOf(outcome, 'services.telecom')[0]!)).toHaveLength(2);
    expect(field(outcome, 'services.gas')).toMatchObject({
      outcome: 'not-found',
      reason: 'no gas main mapped within 500 ft',
    });
  });
});

describe('PB-027: access, roads, utilities, and encroachments', () => {
  it('supports road conditions and poles from records, and asks for a survey for the rest', async () => {
    const { outcome } = await lookup('svc-site');
    expect(field(outcome, 'physical.road_conditions').outcome).toBe('supported');
    expect(field(outcome, 'physical.utility_poles').outcome).toBe('supported');
    for (const id of ['physical.site_access', 'physical.encroachments', 'physical.trees']) {
      expect(field(outcome, id), id).toMatchObject({
        outcome: 'requires-document',
        reason: 'site conditions need a site survey or photographs',
        requestedDocuments: ['site survey or site photographs'],
      });
    }
  });

  it('never supports a site condition from a service-area map', () => {
    expect(SUPPORTING_SOURCE_KINDS['site-condition']).not.toContain('service-area-map');
  });
});

describe('PB-027: service availability is not confirmed capacity', () => {
  it('turns a capacity claim from a service-area map into requires-document, with no evidence', async () => {
    const { outcome } = await lookup('svc-capacity-map');
    expect(field(outcome, 'services.water_service').outcome).toBe('supported');
    expect(field(outcome, 'services.water_capacity')).toMatchObject({
      outcome: 'requires-document',
      reason:
        'a service-area-map shows availability only; capacity needs a will-serve letter or capacity study',
      evidenceIds: [],
      requestedDocuments: ['will-serve letter or capacity study from the provider'],
    });
    expect(valuesOf(outcome, 'services.water_capacity')).toEqual([]);
  });

  it('supports capacity confirmed by a will-serve letter', async () => {
    const { outcome } = await lookup('svc-will-serve', 'will-serve');
    expect(field(outcome, 'services.water_capacity').outcome).toBe('supported');
    expect(valuesOf(outcome, 'services.water_capacity')).toEqual([
      'District commits to serve 12 units; adequate capacity confirmed',
    ]);
  });

  it('asks for a document when no source addresses capacity, or the resolver says one is needed', async () => {
    const { outcome } = await lookup('svc-capacity-missing');
    expect(field(outcome, 'services.sewer_capacity')).toMatchObject({
      outcome: 'requires-document',
      reason: 'capacity is confirmed only by a will-serve letter or capacity study',
    });
    expect(field(outcome, 'services.electric_capacity')).toMatchObject({
      outcome: 'requires-document',
      requestedDocuments: ['utility load letter'],
    });
  });

  it('accepts only will-serve letters and capacity studies for capacity', () => {
    expect([...SUPPORTING_SOURCE_KINDS.capacity].sort()).toEqual([
      'capacity-study',
      'will-serve-letter',
    ]);
  });
});

describe('PB-027: supported results contain evidence', () => {
  it('links every supported field to its evidence, and only supported fields have evidence', async () => {
    const { outcome } = await lookup('svc-evidence');
    const evidenceIds = new Set(outcome.proposals.evidence.map((e) => e.evidenceId));
    const claimed = new Set<string>();
    for (const f of outcome.result.fields) {
      if (f.outcome === 'supported') {
        expect(f.evidenceIds.length, f.fieldId).toBeGreaterThan(0);
        for (const id of f.evidenceIds) {
          expect(evidenceIds.has(id), id).toBe(true);
          claimed.add(id);
        }
      } else {
        expect(f.evidenceIds, f.fieldId).toEqual([]);
      }
    }
    expect(claimed).toEqual(evidenceIds);
    // Every value cites a source with its retrieval date.
    const sources = new Map(outcome.proposals.sources.map((s) => [s.sourceId, s]));
    for (const fact of outcome.proposals.facts) {
      expect(sources.get(fact.sourceId)).toMatchObject({
        retrievedOn: '2026-10-27',
        asOf: '2026-01-01',
      });
    }
  });
});

describe('PB-027: unknown, unavailable, and requires-document outcomes remain explicit', () => {
  it('gives every requested field exactly one outcome with a reason', async () => {
    const { outcome } = await lookup('svc-explicit');
    expect(outcome.result.fields.map((f) => f.fieldId)).toEqual(ALL);
    for (const f of outcome.result.fields) expect(f.reason.length, f.fieldId).toBeGreaterThan(0);
    expect(field(outcome, 'physical.geotechnical')).toMatchObject({
      outcome: 'unavailable',
      reason: 'fixture state geology portal offline',
    });
    expect(field(outcome, 'physical.cultural').outcome).toBe('not-found');
    for (const id of ['physical.drainage', 'physical.protected_species']) {
      expect(field(outcome, id), id).toMatchObject({
        outcome: 'unknown',
        reason: 'no source answered this field',
      });
    }
  });

  for (const [mode, kind, fieldOutcome] of [
    ['unavailable', 'unavailable', 'unavailable'],
    ['throws', 'unavailable', 'unavailable'],
    ['not-found', 'not-found', 'not-found'],
    ['ambiguous', 'ambiguous', 'unknown'],
  ] as const) {
    it(`keeps every field explicit when the whole lookup is ${mode}`, async () => {
      const { ws, outcome } = await lookup(`svc-${mode}`, mode);
      expect(outcome.result.kind).toBe(kind);
      expect(outcome.result.fields).toHaveLength(ALL.length);
      expect(outcome.result.fields.every((f) => f.outcome === fieldOutcome)).toBe(true);
      expect(outcome.proposals.evidence).toEqual([]);
      expect(readSiteServices(ws, `svc-${mode}`, outcome.relativePath).result).toEqual(
        outcome.result,
      );
    });
  }

  it('refuses a resolver that attaches a value to an unavailable answer', async () => {
    const { ws, locationPath } = await setup('svc-sneaky');
    const resolver: ServicesResolver = {
      name: 'sneaky',
      version: '1',
      resolve: async () => ({
        kind: 'found',
        sources: FIXTURE_SERVICES_SOURCES,
        findings: [
          { fieldId: 'physical.geotechnical', outcome: 'unavailable', value: 'Stable soils' },
        ],
      }),
    };
    const outcome = await lookupSiteServices(ws, 'svc-sneaky', {
      resolver,
      locationPath,
      ...CLOCK,
    });
    expect(outcome.result.kind).toBe('unavailable');
    expect(outcome.result.kind === 'unavailable' && outcome.result.reason).toMatch(
      /unavailable finding for physical.geotechnical must not carry a value/,
    );
    expect(outcome.result.fields.every((f) => f.outcome === 'unavailable')).toBe(true);
  });
});

describe('PB-027: parcel identity, scope, and validation', () => {
  it('treats a point-only match as unknown, with the reason', async () => {
    const { outcome } = await lookup('svc-point', 'point-only');
    expect(field(outcome, 'services.water_service')).toMatchObject({
      outcome: 'unknown',
      reason: 'unconfirmed parcel: matched by a point only, which does not prove parcel identity',
    });
    expect(valuesOf(outcome, 'services.water_service')).toEqual([]);
  });

  it('proposes only requested fields, and the batch stores cleanly', async () => {
    const requested = ['services.water_provider', 'services.water_capacity'];
    const { ws, outcome } = await lookup('svc-partial', 'found', requested);
    expect(outcome.result.fields.map((f) => f.fieldId)).toEqual(requested);
    appendEvidence(ws, outcome.proposals);
    expect(readEvidenceStore(ws, 'svc-partial').evidence.map((e) => e.subjectId)).toEqual([
      'services.water_provider',
    ]);
  });

  it('leaves GIS fields to PB-026', async () => {
    const { outcome } = await lookup('svc-extra', 'extra-fields');
    if (outcome.result.kind !== 'found') throw new Error('expected found');
    expect(outcome.result.outOfScope).toContainEqual({
      fieldId: 'physical.flood_zone',
      reason: 'not requested by this task',
    });
    // A GIS field the task does request still belongs to PB-026, not this stage.
    const requested = [...ALL, 'physical.flood_zone'];
    const again = await lookup('svc-extra-requested', 'extra-fields', requested);
    if (again.outcome.result.kind !== 'found') throw new Error('expected found');
    expect(again.outcome.result.outOfScope).toContainEqual({
      fieldId: 'physical.flood_zone',
      reason: 'belongs to PB-026 GIS',
    });
    expect(again.outcome.result.fields.map((f) => f.fieldId)).not.toContain('physical.flood_zone');
  });

  it('records a value that does not fit the field kind as unknown', async () => {
    const { outcome } = await lookup('svc-invalid', 'invalid-value');
    expect(field(outcome, 'services.telecom')).toMatchObject({
      outcome: 'unknown',
      reason: 'the value "fiber" is not a non-empty JSON list of strings',
    });
  });

  it('turns a finding that names a missing source into unavailable instead of throwing', async () => {
    const { ws, locationPath } = await setup('svc-bad-index');
    const resolver: ServicesResolver = {
      name: 'bad-index',
      version: '1',
      resolve: async () => ({
        kind: 'found',
        sources: [FIXTURE_SERVICES_SOURCES[0]],
        findings: [
          {
            fieldId: 'services.water_provider',
            outcome: 'supported',
            sourceIndex: 5,
            parcelMatch: { basis: 'apn', apn: '0123-456-789' },
            value: 'X',
          },
        ],
      }),
    };
    const outcome = await lookupSiteServices(ws, 'svc-bad-index', {
      resolver,
      locationPath,
      ...CLOCK,
    });
    expect(outcome.result.kind === 'unavailable' && outcome.result.reason).toMatch(
      /names source 5, but there are 1/,
    );
  });

  it('requires a source, parcel match, and value for a supported finding', async () => {
    const { ws, locationPath } = await setup('svc-incomplete');
    const resolver: ServicesResolver = {
      name: 'incomplete',
      version: '1',
      resolve: async () => ({
        kind: 'found',
        sources: FIXTURE_SERVICES_SOURCES,
        findings: [
          { fieldId: 'services.water_provider', outcome: 'supported', sourceIndex: 0, value: 'X' },
        ],
      }),
    };
    const outcome = await lookupSiteServices(ws, 'svc-incomplete', {
      resolver,
      locationPath,
      ...CLOCK,
    });
    expect(outcome.result.kind === 'unavailable' && outcome.result.reason).toMatch(
      /needs parcelMatch/,
    );
  });
});

describe('PB-027: conflicts and artifacts', () => {
  it('records two sources that disagree, and the batch stores cleanly', async () => {
    const { ws, outcome } = await lookup('svc-conflict', 'conflict');
    expect(outcome.proposals.conflicts).toHaveLength(1);
    expect(outcome.proposals.conflicts[0]).toMatchObject({ subjectId: 'services.water_provider' });
    expect(field(outcome, 'services.water_provider')).toMatchObject({
      outcome: 'supported',
      reason: 'supported by 2 sources',
    });
    appendEvidence(ws, outcome.proposals);
    expect(readEvidenceStore(ws, 'svc-conflict').conflicts).toHaveLength(1);
  });

  it('records a disagreement with evidence another stage already stored', async () => {
    const taskId = 'svc-vs-store';
    const { ws, locationPath } = await setup(taskId);
    const sourceId = evidenceRecordId('source', taskId, 'earlier-stage');
    const fact = {
      factId: evidenceRecordId('fact', taskId, 'earlier-provider'),
      value: 'Example Mutual Water Company',
      supportingPassage: 'An earlier stage recorded a different provider',
      sourceId,
      claimType: 'document-extract' as const,
      derivation: 'source-extracted-value' as const,
    };
    const earlierId = evidenceRecordId('evidence', taskId, 'earlier-provider');
    appendEvidence(ws, {
      taskId,
      sources: [
        {
          sourceId,
          citation: 'Earlier',
          publisher: 'Earlier',
          authority: 'agency-database',
          retrievedOn: '2026-10-27',
        },
      ],
      facts: [fact],
      evidence: [
        {
          evidenceId: earlierId,
          subjectId: 'services.water_provider',
          fact,
          confidence: 'medium',
          confidenceRationale: 'earlier stage',
          recordedAt: '2026-10-27',
        },
      ],
    });
    const outcome = await lookupSiteServices(ws, taskId, {
      resolver: fixtureServicesResolver() as ServicesResolver,
      locationPath,
      ...CLOCK,
    });
    expect(outcome.proposals.conflicts).toHaveLength(1);
    expect(outcome.proposals.conflicts[0]!.evidenceIds).toContain(earlierId);
    appendEvidence(ws, outcome.proposals);
    expect(readEvidenceStore(ws, taskId).conflicts).toHaveLength(1);
  });

  it('re-runs and re-appends cleanly: pinned recordedAt, stable conflict text', async () => {
    // Several task IDs, because the stored order of evidence follows its
    // hashed ID: one ID alone can pass by luck.
    for (const taskId of ['svc-rerun-a', 'svc-rerun-b', 'svc-rerun-c', 'svc-rerun-d']) {
      const { ws, locationPath, outcome } = await lookup(taskId, 'conflict');
      const recordedAts = (o: typeof outcome) => [
        ...o.proposals.evidence.map((e) => e.recordedAt),
        ...o.proposals.conflicts.map((c) => c.recordedAt),
      ];
      expect(new Set(recordedAts(outcome))).toEqual(new Set(['2026-10-27']));
      appendEvidence(ws, outcome.proposals);
      const again = await lookupSiteServices(ws, taskId, {
        resolver: fixtureServicesResolver({ mode: 'conflict' }) as ServicesResolver,
        locationPath,
        ...CLOCK,
      });
      expect(again.proposals.conflicts).toEqual(outcome.proposals.conflicts);
      expect(() => appendEvidence(ws, again.proposals)).not.toThrow();
      expect(readEvidenceStore(ws, taskId).conflicts).toHaveLength(1);
    }
  });

  it('is idempotent and detects tampering', async () => {
    const { ws, locationPath, outcome } = await lookup('svc-repeat');
    const again = await lookupSiteServices(ws, 'svc-repeat', {
      resolver: fixtureServicesResolver() as ServicesResolver,
      locationPath,
      ...CLOCK,
    });
    expect(again).toMatchObject({ relativePath: outcome.relativePath, repeated: true });
    writeFileSync(
      outcome.path,
      readFileSync(outcome.path, 'utf8').replace('Example Water District', 'Other'),
    );
    expect(() => readSiteServices(ws, 'svc-repeat', outcome.relativePath)).toThrow(/hash mismatch/);
  });

  it('publishes unavailable when the task requests none of these fields', async () => {
    const { outcome } = await lookup('svc-none', 'found', ['parcel.apn']);
    expect(outcome.result).toEqual({
      kind: 'unavailable',
      reason: 'the task requests no physical-conditions or services fields',
      fields: [],
    });
  });
});

describe('PB-027: review-fix regressions', () => {
  it('deduplicates a repeated supported answer and exposes proposedServicesValues', async () => {
    const { ws, locationPath } = await setup('svc-dedupe', [
      'services.water_provider',
      'services.telecom',
    ]);
    const base = fixtureServicesResolver() as ServicesResolver;
    const doubled: ServicesResolver = {
      ...base,
      resolve: async (query) => {
        const raw = (await base.resolve(query)) as {
          kind: string;
          findings?: { fieldId: string; sourceIndex: number; value?: string }[];
        };
        if (raw.kind === 'found' && raw.findings) {
          const provider = raw.findings.find((f) => f.fieldId === 'services.water_provider');
          if (provider !== undefined) raw.findings = [...raw.findings, { ...provider }];
        }
        return raw;
      },
    };
    const outcome = await lookupSiteServices(ws, 'svc-dedupe', {
      resolver: doubled,
      locationPath,
      ...CLOCK,
    });
    if (outcome.result.kind !== 'found') throw new Error('expected found');
    const provider = outcome.result.fields.find((f) => f.fieldId === 'services.water_provider')!;
    // The repeated answer is one answer: one evidence id, one source counted.
    expect(provider.evidenceIds).toHaveLength(1);
    expect(provider.reason).toContain('supported by 1 source');
    // The accepted answers — not the raw findings — are what may be quoted.
    expect(
      outcome.result.proposedServicesValues.some((p) => p.fieldId === 'services.water_provider'),
    ).toBe(true);
    appendEvidence(ws, outcome.proposals);
    expect(readEvidenceStore(ws, 'svc-dedupe').evidence.length).toBeGreaterThan(0);
  });

  it('keeps long disagreeing values under the conflict description cap', async () => {
    const { ws, locationPath } = await setup('svc-long-conflict', ['services.water_provider']);
    const pad = 'x'.repeat(2400);
    const long = (name: string) => `${name} ${pad}`;
    const inline: ServicesResolver = {
      name: 'inline-services',
      version: '1',
      resolve: async () => ({
        kind: 'found',
        sources: [
          {
            citation: 'District A records',
            publisher: 'District A',
            kind: 'will-serve-letter',
            authorityLevel: 'county',
            outputSource: {
              sourceType: 'letter',
              title: 'Will-serve',
              locator: 'letter:1',
              primary: true,
            },
          },
          {
            citation: 'District B records',
            publisher: 'District B',
            kind: 'will-serve-letter',
            authorityLevel: 'county',
            outputSource: {
              sourceType: 'letter',
              title: 'Will-serve',
              locator: 'letter:2',
              primary: true,
            },
          },
        ],
        findings: [
          {
            fieldId: 'services.water_provider',
            outcome: 'supported',
            value: long('District A'),
            sourceIndex: 0,
            parcelMatch: { basis: 'apn', apn: '0123-456-789' },
          },
          {
            fieldId: 'services.water_provider',
            outcome: 'supported',
            value: long('District B'),
            sourceIndex: 1,
            parcelMatch: { basis: 'apn', apn: '0123-456-789' },
          },
        ],
      }),
    };
    const outcome = await lookupSiteServices(ws, 'svc-long-conflict', {
      resolver: inline,
      locationPath,
      ...CLOCK,
    });
    expect(outcome.result.kind).toBe('found');
    expect(outcome.proposals.conflicts).toHaveLength(1);
    const description = outcome.proposals.conflicts[0]!.description;
    expect(description.length).toBeLessThan(4096);
    expect(description).toContain('…');
    appendEvidence(ws, outcome.proposals);
    expect(readEvidenceStore(ws, 'svc-long-conflict').conflicts).toHaveLength(1);
  });
});
