import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  extractWorkspaceDocuments,
  type DocumentExtraction,
} from '../../src/documents/extraction.js';
import { appendEvidence, readEvidenceStore } from '../../src/evidence/store.js';
import { decideFindings, limitToRequested } from '../../src/evidence/finding-rules.js';
import { buildClaimVerificationSupport } from '../../src/evidence/verify-claims.js';
import {
  SANGER_CASE_CONFIG,
  runEvaluationCase,
  sangerCaseResolvers,
} from '../../src/evaluation/run-case.js';
import {
  ARTICLE_2_PROVISIONS,
  SANGER_APNS,
  acresFromSquareFeet,
  sangerAssessorResolver,
  sangerCodeStatuteResolver,
  sangerGisResolver,
  sangerJurisdictionResolver,
  sangerZoningResolver,
} from '../../src/evaluation/sanger-resolvers.js';
import {
  LawResolverOutput,
  searchCodesAndStatutes,
} from '../../src/orchestration/code-statute-search.js';
import { buildDocumentManifestFromRequest } from '../../src/orchestration/document-manifest.js';
import {
  AssessorResolverOutput,
  lookupParcelAssessor,
} from '../../src/orchestration/parcel-assessor.js';
import { GisResolverOutput, lookupSiteGis } from '../../src/orchestration/site-gis.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import {
  ResolverOutcome,
  normalizeSubjectLocation,
} from '../../src/orchestration/subject-location.js';
import { readTaskContext } from '../../src/orchestration/task-artifacts.js';
import {
  ZoningResolverOutput,
  lookupZoningPlanning,
} from '../../src/orchestration/zoning-planning.js';
import { locatorKeyFor } from '../../src/schemas/document-research.js';
import { parseResearchRequest } from '../../src/schemas/index.js';

const BUNDLE = resolve('examples/evaluation/sanger-run-01');
const ANCHOR = '332-100-04';
const BOGUS = '999-999-99';
const RETRIEVED_ON = '2026-11-03';
const PARCELS = 'sources/fresno-county/county-parcels.geojson';
// Kept out of git, so CI runs without it.
const hasParcels = existsSync(join(BUNDLE, PARCELS));

const temporary: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'sanger-'));
  temporary.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of temporary) rmSync(dir, { recursive: true, force: true });
});

const readRequest = (name: string) =>
  parseResearchRequest(JSON.parse(readFileSync(join(BUNDLE, 'requests', name), 'utf8')));

/** A workspace for one bundle request, with its documents extracted by PB-020. */
async function workspaceFor(name: string) {
  const request = readRequest(name);
  const built = buildDocumentManifestFromRequest(request, BUNDLE);
  if (!built.ok) throw new Error(`manifest build failed: ${JSON.stringify(built)}`);
  const initialized = initializeStakeholderWorkspace(
    request,
    built.manifest,
    join(tempDir(), 'ws'),
  );
  if (!initialized.ok) throw new Error(`workspace failed: ${JSON.stringify(initialized)}`);
  const ws = initialized.workspacePath;
  const extraction = await extractWorkspaceDocuments(ws, request.taskId, BUNDLE, {
    maxPages: 500,
    timeoutMs: 30_000,
  });
  return { request, ws, extraction };
}

const site = await workspaceFor('request-site.json');
const ordinance: DocumentExtraction = site.extraction.results[0]!;

/** A copy of the bundle with one saved JSON source rewritten and its hash updated to match. */
function bundleWithEdit(file: string, edit: (saved: { features: unknown[] }) => void): string {
  const copy = join(tempDir(), 'bundle');
  cpSync(BUNDLE, copy, { recursive: true });
  const saved = JSON.parse(readFileSync(join(copy, file), 'utf8')) as { features: unknown[] };
  edit(saved);
  const bytes = JSON.stringify(saved);
  writeFileSync(join(copy, file), bytes);
  const manifestPath = join(copy, 'sources.manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    sources: { file: string; sha256: string }[];
  };
  const entry = manifest.sources.find((source) => source.file === file)!;
  entry.sha256 = createHash('sha256').update(bytes).digest('hex');
  writeFileSync(manifestPath, JSON.stringify(manifest));
  return copy;
}

const jurisdictionQuery = (apn: string | null, county: string | null = 'Fresno County') => ({
  apn,
  county,
  city: null,
  state: 'CA',
  coordinates: null,
});
const assessorQuery = (apn: string) => ({
  apn,
  address: null,
  county: 'Fresno County',
  state: 'CA',
  coordinates: null,
});
const gisQuery = (apn: string, fieldIds: string[]) => ({ ...assessorQuery(apn), fieldIds });
const zoningQuery = (apn: string, requestedFieldIds: string[], jurisdiction = 'Fresno County') => ({
  apn,
  address: null,
  jurisdiction,
  jurisdictionLevel: 'county' as const,
  state: 'CA',
  coordinates: null,
  requestedFieldIds,
});
const lawQuery = (overrides: Partial<Parameters<typeof lawResolver.resolve>[0]> = {}) => ({
  jurisdiction: 'Fresno County',
  jurisdictionLevel: 'county' as const,
  county: 'Fresno County',
  state: 'CA',
  relatedJurisdictions: [],
  zoningDistricts: ['AE20'],
  requestedFieldIds: ['standards.front_setback'],
  topics: [],
  developmentIntent: null,
  ...overrides,
});
const lawResolver = sangerCodeStatuteResolver(BUNDLE, ordinance);

describe('PB-047 resolver contracts', () => {
  it('names the same four parcels as the bundle requests', () => {
    const apns = ['request-site.json', 'request-p1.json', 'request-p2.json', 'request-p3.json'].map(
      (name) => readRequest(name).subject.apn,
    );
    expect(apns.sort()).toEqual([...SANGER_APNS]);
  });

  it('jurisdiction: finds the anchor in Fresno County, and not a bogus APN or another county', async () => {
    const resolver = sangerJurisdictionResolver(BUNDLE);
    const found = ResolverOutcome.parse(await resolver.resolve(jurisdictionQuery(ANCHOR)));
    expect(found).toMatchObject({
      status: 'resolved',
      city: null,
      county: 'Fresno County',
      permittingJurisdiction: { name: 'Fresno County', level: 'county' },
      confidence: 'high',
      caveat: null,
    });
    expect((await resolver.resolve(jurisdictionQuery(BOGUS))) as object).toMatchObject({
      status: 'not-found',
    });
    expect(
      (await resolver.resolve(jurisdictionQuery(ANCHOR, 'Kern County'))) as object,
    ).toMatchObject({ status: 'not-found' });
  });

  it('jurisdiction: keeps a city-limit intersection as a caveat instead of choosing silently', async () => {
    const found = ResolverOutcome.parse(
      await sangerJurisdictionResolver(BUNDLE).resolve(jurisdictionQuery('332-080-39')),
    );
    expect(found).toMatchObject({
      status: 'resolved',
      county: 'Fresno County',
      confidence: 'medium',
    });
    if (found.status !== 'resolved') throw new Error('expected resolved');
    expect(found.caveat).toMatch(/Sanger/);
    expect(found.caveat).toMatch(/no geometry/);
  });

  it.skipIf(!hasParcels)('assessor: finds each parcel, dashed like the request', async () => {
    const resolver = sangerAssessorResolver(BUNDLE);
    for (const apn of SANGER_APNS) {
      const found = AssessorResolverOutput.parse(await resolver.resolve(assessorQuery(apn)));
      if (found.kind !== 'found') throw new Error(`expected found for ${apn}`);
      expect(found.fields['parcel.apn']![0]).toMatchObject({
        value: apn,
        supportingPassage: `APN: ${apn.replaceAll('-', '')}`,
      });
      expect(Object.keys(found.fields)).toEqual(['parcel.apn']);
    }
  });

  it('assessor: does not find a bogus APN', async () => {
    const result = await sangerAssessorResolver(BUNDLE).resolve(assessorQuery(BOGUS));
    expect(result).toMatchObject({ kind: 'not-found' });
  });

  it('gis: returns only the layers asked for, and does not find a bogus APN', async () => {
    const resolver = sangerGisResolver(BUNDLE);
    const flood = GisResolverOutput.parse(
      await resolver.resolve(gisQuery(ANCHOR, ['physical.flood_zone'])),
    );
    if (flood.kind !== 'found') throw new Error('expected found');
    expect(flood.layers.map((layer) => layer.layer)).toEqual(['fema-flood-zones']);
    expect(flood.layers[0]).toMatchObject({
      coverage: 'covered',
      parcelMatch: { basis: 'boundary', apn: ANCHOR },
      values: { 'physical.flood_zone': { value: 'Zone X (AREA OF MINIMAL FLOOD HAZARD)' } },
    });
    expect(flood.sources[0]!.asOf).toBe('2009-02-18');
    expect(await resolver.resolve(gisQuery(BOGUS, ['physical.flood_zone']))).toMatchObject({
      kind: 'not-found',
    });
    expect(await resolver.resolve(gisQuery(ANCHOR, ['physical.slope']))).toMatchObject({
      kind: 'not-found',
    });
  });

  it('gis: refuses to place a parcel when several flood zones cross the bounding box', async () => {
    const file = 'sources/fema/nfhl-flood-zones-site.json';
    const copy = bundleWithEdit(file, (saved) => {
      const first = saved.features[0] as { attributes: Record<string, unknown> };
      saved.features.push({ attributes: { ...first.attributes, FLD_ZONE: 'AE' } });
    });
    const result = GisResolverOutput.parse(
      await sangerGisResolver(copy).resolve(gisQuery(ANCHOR, ['physical.flood_zone'])),
    );
    if (result.kind !== 'found') throw new Error('expected found');
    expect(result.layers[0]).toMatchObject({ coverage: 'unavailable', values: {} });
    expect(result.layers[0]!.note).toMatch(/X, AE/);
  });

  it('zoning: finds the anchor, and not a bogus APN or another jurisdiction', async () => {
    const resolver = sangerZoningResolver(BUNDLE, ordinance);
    const requested = ['land_use.base_zoning_code', 'land_use.base_zoning_name'];
    const found = ZoningResolverOutput.parse(
      await resolver.resolve(zoningQuery(ANCHOR, requested)),
    );
    if (found.kind !== 'found') throw new Error('expected found');
    expect(found.echoApn).toBe(ANCHOR);
    expect(found.fields['land_use.base_zoning_code']![0]!.value).toBe('AE20');
    const name = found.fields['land_use.base_zoning_name']![0]!;
    expect(name.value).toBe('Exclusive Agricultural');
    expect(found.sources[name.sourceIndex]!.authority).toBe('municipal-code');
    for (const source of found.sources) {
      expect(source.jurisdiction).toEqual({ name: 'Fresno County', level: 'county' });
    }
    expect(await resolver.resolve(zoningQuery(BOGUS, requested))).toMatchObject({
      kind: 'not-found',
    });
    expect(await resolver.resolve(zoningQuery(ANCHOR, requested, 'City of Sanger'))).toMatchObject({
      kind: 'not-found',
    });
  });

  it('zoning: reports two zones as split-zoned, and offers nothing it cannot support', async () => {
    const copy = bundleWithEdit('sources/fresno-county/county-zoning-site.json', (saved) => {
      const first = saved.features[0] as { attributes: Record<string, unknown> };
      saved.features.push({ attributes: { ...first.attributes, OBJECTID: 1, ZONE_BASE: 'R1' } });
    });
    expect(
      await sangerZoningResolver(copy).resolve(zoningQuery(ANCHOR, ['land_use.base_zoning_code'])),
    ).toMatchObject({ kind: 'split-zoned', zones: ['AE20', 'R1'] });
    for (const field of ['land_use.general_plan_designation', 'land_use.overlay_zones']) {
      expect(
        await sangerZoningResolver(BUNDLE, ordinance).resolve(zoningQuery(ANCHOR, [field])),
      ).toMatchObject({ kind: 'not-found' });
    }
  });

  it('code and statute: covers each requested standard, and nothing for another place or zone', async () => {
    const requested = readRequest('request-site.json').requestedFieldIds.filter((id) =>
      id.startsWith('standards.'),
    );
    const found = LawResolverOutput.parse(
      await lawResolver.resolve(lawQuery({ requestedFieldIds: requested })),
    );
    if (found.kind !== 'found') throw new Error('expected found');
    expect(new Set(found.provisions.flatMap((p) => p.fieldIds))).toEqual(new Set(requested));
    expect(await lawResolver.resolve(lawQuery({ jurisdiction: 'City of Sanger' }))).toMatchObject({
      kind: 'not-found',
    });
    expect(await lawResolver.resolve(lawQuery({ zoningDistricts: ['R1'] }))).toMatchObject({
      kind: 'not-found',
    });
    // AL-20 is not an AE zone; the saved provisions cover only AE
    expect(await lawResolver.resolve(lawQuery({ zoningDistricts: ['AL-20'] }))).toMatchObject({
      kind: 'not-found',
    });
    expect(
      await lawResolver.resolve(lawQuery({ requestedFieldIds: ['standards.parking'] })),
    ).toMatchObject({ kind: 'not-found' });
  });

  it('isAeZone variants: AE, AE-20, AE-40 all resolve; AE20 (no hyphen) already tested above', async () => {
    // isAeZone is not exported; test through resolver behaviour.
    // Bare AE: /^AE-?\d*$/i matches because \d* allows zero digits.
    expect(await lawResolver.resolve(lawQuery({ zoningDistricts: ['AE'] }))).toMatchObject({
      kind: 'found',
    });
    // AE-20 with hyphen
    expect(await lawResolver.resolve(lawQuery({ zoningDistricts: ['AE-20'] }))).toMatchObject({
      kind: 'found',
    });
    // AE-40 with hyphen
    expect(await lawResolver.resolve(lawQuery({ zoningDistricts: ['AE-40'] }))).toMatchObject({
      kind: 'found',
    });
  });

  it('code and statute: needs an extraction of the saved PDF', async () => {
    expect(await sangerCodeStatuteResolver(BUNDLE).resolve(lawQuery())).toMatchObject({
      kind: 'unavailable',
    });
    const other = { ...ordinance, baseline: { ...ordinance.baseline, sha256: 'a'.repeat(64) } };
    expect(await sangerCodeStatuteResolver(BUNDLE, other).resolve(lawQuery())).toMatchObject({
      kind: 'unavailable',
      reason: expect.stringMatching(/not of the saved Article 2/) as string,
    });
    const shuffled = {
      ...ordinance,
      segments: ordinance.segments.map((segment) => ({ ...segment, text: 'other text' })),
    };
    expect(await sangerCodeStatuteResolver(BUNDLE, shuffled).resolve(lawQuery())).toMatchObject({
      kind: 'unavailable',
      reason: expect.stringMatching(/not on Article 2 page/) as string,
    });
  });
});

describe('PB-047 saved files', () => {
  it('reports a changed file as unavailable', async () => {
    const copy = join(tempDir(), 'bundle');
    cpSync(BUNDLE, copy, { recursive: true });
    const file = 'sources/fresno-county/county-city-limits-33210004.json';
    writeFileSync(join(copy, file), '{"features":[]}');
    const result = await sangerJurisdictionResolver(copy).resolve(jurisdictionQuery(ANCHOR));
    expect(result).toMatchObject({
      status: 'unavailable',
      reason: expect.stringMatching(/recorded SHA-256/) as string,
    });
  });

  it('reports a source absent from the checkout as unavailable, and as a GIS gap', async () => {
    const copy = join(tempDir(), 'bundle');
    cpSync(BUNDLE, copy, { recursive: true });
    rmSync(join(copy, PARCELS), { force: true });
    expect(await sangerAssessorResolver(copy).resolve(assessorQuery(ANCHOR))).toMatchObject({
      kind: 'unavailable',
      reason: expect.stringMatching(/sanger-bundle\.mjs fetch/) as string,
    });
    const gis = GisResolverOutput.parse(
      await sangerGisResolver(copy).resolve(
        gisQuery(ANCHOR, ['parcel.gross_acres', 'physical.flood_zone']),
      ),
    );
    if (gis.kind !== 'found') throw new Error('expected found');
    expect(gis.layers.map((layer) => [layer.layer, layer.coverage])).toEqual([
      ['county-parcels', 'unavailable'],
      ['fema-flood-zones', 'covered'],
    ]);
  });
});

describe('PB-047 acreage', () => {
  it('converts square feet to acres at two decimal places', () => {
    expect(acresFromSquareFeet(43_560)).toBe(1);
    expect(acresFromSquareFeet(3_430_786.3115234375)).toBe(78.76);
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => acresFromSquareFeet(bad)).toThrow(RangeError);
    }
  });

  it.skipIf(!hasParcels)('agrees with each parcel outline within one percent', async () => {
    const parcels = JSON.parse(readFileSync(join(BUNDLE, PARCELS), 'utf8')) as {
      features: {
        geometry: { coordinates: number[][][] };
        properties: { APN: string; Shape__Area: number };
      }[];
    };
    expect(parcels.features).toHaveLength(4);
    for (const feature of parcels.features) {
      // An outline in degrees, scaled to feet at the site's latitude on the WGS 84 ellipsoid.
      const ring = feature.geometry.coordinates[0]!;
      const latitude = (ring[0]![1]! * Math.PI) / 180;
      const a = 6_378_137;
      const e2 = 0.00669437999014;
      const w = Math.sqrt(1 - e2 * Math.sin(latitude) ** 2);
      const feetPerDegreeLon = ((Math.PI / 180) * a * Math.cos(latitude)) / w / 0.3048006096;
      const feetPerDegreeLat = ((Math.PI / 180) * a * (1 - e2)) / w ** 3 / 0.3048006096;
      let twiceArea = 0;
      for (let i = 0; i < ring.length - 1; i++) {
        const [x1, y1] = ring[i]!;
        const [x2, y2] = ring[i + 1]!;
        twiceArea += x1! * y2! - x2! * y1!;
      }
      const fromOutline = (Math.abs(twiceArea) / 2) * feetPerDegreeLon * feetPerDegreeLat;
      const reported = feature.properties.Shape__Area;
      expect(Math.abs(fromOutline - reported) / reported, feature.properties.APN).toBeLessThan(
        0.01,
      );
    }
  });
});

describe('PB-047 parcel-identity requests', () => {
  it.each([
    ['request-p1.json', '332-080-39', 'medium', 20.09],
    ['request-p2.json', '332-100-22', 'high', 74.84],
    ['request-p3.json', '332-100-23', 'high', 8.73],
  ])('%s runs for %s', async (name, apn, confidence, acres) => {
    const { request, ws } = await workspaceFor(name);
    const location = await normalizeSubjectLocation(ws, request.taskId, {
      resolver: sangerJurisdictionResolver(BUNDLE),
      retrievedOn: RETRIEVED_ON,
    });
    const county = location.proposals.evidence.find((item) => item.subjectId === 'parcel.county');
    expect(county).toMatchObject({ confidence, fact: { value: 'Fresno County' } });

    const shared = { locationPath: location.relativePath, retrievedOn: RETRIEVED_ON };
    const gis = await lookupSiteGis(ws, request.taskId, {
      ...shared,
      resolver: sangerGisResolver(BUNDLE),
    });
    expect(existsSync(gis.path)).toBe(true);
    const zoning = await lookupZoningPlanning(ws, request.taskId, {
      ...shared,
      resolver: sangerZoningResolver(BUNDLE),
    });
    // These requests ask only for overlays, which no saved source can answer.
    expect(zoning.result.kind).toBe('not-found');
    if (hasParcels) {
      const assessor = await lookupParcelAssessor(ws, request.taskId, {
        ...shared,
        resolver: sangerAssessorResolver(BUNDLE),
      });
      expect(assessor.proposals.evidence[0]?.fact.value).toBe(apn);
      const value = gis.proposals.evidence.find((item) => item.subjectId === 'parcel.gross_acres');
      expect(value?.fact.value).toBe(String(acres));
    }
  });
});

describe('PB-047 stages over the bundle', () => {
  const relatedJurisdictions = [
    {
      name: 'Sanger',
      level: 'city' as const,
      reason: 'sphere-of-influence city for the annexation path',
    },
  ];

  async function runStages() {
    const { request, ws } = site;
    const taskId = request.taskId;
    const common = (locationPath: string) => ({ locationPath, retrievedOn: RETRIEVED_ON });
    const location = await normalizeSubjectLocation(ws, taskId, {
      resolver: sangerJurisdictionResolver(BUNDLE),
      retrievedOn: RETRIEVED_ON,
    });
    const shared = common(location.relativePath);
    const assessor = await lookupParcelAssessor(ws, taskId, {
      ...shared,
      resolver: sangerAssessorResolver(BUNDLE),
    });
    const gis = await lookupSiteGis(ws, taskId, { ...shared, resolver: sangerGisResolver(BUNDLE) });
    const zoning = await lookupZoningPlanning(ws, taskId, {
      ...shared,
      resolver: sangerZoningResolver(BUNDLE, ordinance),
    });
    const zoningDistricts = [
      ...new Set(
        zoning.proposals.evidence
          .filter((item) => item.subjectId === 'land_use.base_zoning_code')
          .map((item) => item.fact.value),
      ),
    ];
    const law = await searchCodesAndStatutes(ws, taskId, {
      ...shared,
      resolver: sangerCodeStatuteResolver(BUNDLE, ordinance),
      relatedJurisdictions,
      zoningDistricts,
    });
    return { location, assessor, gis, zoning, zoningDistricts, law };
  }

  const stagesOnce = runStages();

  it('resolve the site to Fresno County', async () => {
    const { location } = await stagesOnce;
    const aspect = (name: string) => location.result.aspects.find((a) => a.aspect === name);
    expect(aspect('county')).toMatchObject({ outcome: 'resolved', value: 'Fresno County' });
    expect(aspect('permittingJurisdiction')).toMatchObject({
      outcome: 'resolved',
      value: 'Fresno County',
      level: 'county',
      basis: 'resolver',
    });
  });

  it('write an artifact for each stage', async () => {
    const stages = await stagesOnce;
    for (const outcome of [
      stages.location,
      stages.assessor,
      stages.gis,
      stages.zoning,
      stages.law,
    ]) {
      expect(existsSync(outcome.path)).toBe(true);
    }
    expect(stages.zoning.result.kind).toBe('found');
    expect(stages.gis.result.kind).toBe('found');
    expect(stages.assessor.result.kind).toBe(hasParcels ? 'found' : 'unavailable');
    expect(stages.zoningDistricts).toEqual(['AE20']);
  });

  it('quote law exactly where PB-038 will look for it', async () => {
    const { law } = await stagesOnce;
    if (law.result.kind !== 'found') throw new Error('expected found');
    expect(law.result.rejected).toEqual([]);
    expect(law.result.textDisagreements).toEqual([]);
    expect(law.result.provisions.length).toBeGreaterThan(5);

    const context = readTaskContext(site.ws, site.request.taskId);
    const support = buildClaimVerificationSupport(
      context,
      site.request.taskId,
      site.extraction.relativePath,
      null,
    );
    const document = support.documents.get(ordinance.baseline.documentId)!;
    const stored = support.locators.get(ordinance.baseline.documentId)!;
    for (const { provision, treatment } of law.result.provisions) {
      const key = locatorKeyFor(provision.locator, document);
      expect(key, provision.locator).toMatch(/^page:\d+$/);
      expect(stored.get(key!)!.text).toContain(provision.text);
      expect(treatment).toBe('binding');
    }
    expect(law.result.sources[0]!.citation).toBe(
      `document:${document.documentId};sha256:${document.sha256}`,
    );
    const seen = law.result.provisions.map((p) => p.provision.locator);
    expect(new Set(seen).size).toBe(seen.length);
    expect(ARTICLE_2_PROVISIONS.map((p) => p.page)).toEqual(
      [...new Set(ARTICLE_2_PROVISIONS.map((p) => p.page))].sort((a, b) => a - b),
    );
  });

  it('give identical artifacts on a repeat run', async () => {
    const first = await stagesOnce;
    const second = await runStages();
    expect(second.law.relativePath).toBe(first.law.relativePath);
    expect(second.law.repeated).toBe(true);
    expect(second.zoning.repeated).toBe(true);
    expect(second.gis.repeated).toBe(true);
  });

  it('store cleanly and decide the expected findings, with no invented conflict', async () => {
    const { location, assessor, gis, zoning, law } = await stagesOnce;
    for (const outcome of [location, assessor, gis, zoning, law]) {
      const { batch } = limitToRequested(outcome.proposals, site.request.requestedFieldIds);
      if (batch.sources.length || batch.facts.length) appendEvidence(site.ws, batch);
    }
    const state = readEvidenceStore(site.ws, site.request.taskId);
    // The State layer has no record for these APNs and the County layer no contract
    // attribute, so a County-vs-State Williamson Act disagreement has nothing to surface.
    expect(state.conflicts).toEqual([]);

    const { decisions } = decideFindings(state, site.request.requestedFieldIds, {
      exclude: {
        evidenceIds: new Set(law.proposals.evidence.map((item) => item.evidenceId)),
        reason: 'only PB-029 quotations; interpreting them is PB-032/PB-033 work',
      },
    });
    const finding = (fieldId: string) =>
      decisions.find((d) => d.finding.fieldId === fieldId)?.finding;
    expect(decisions.every((d) => d.finding.status === 'evidenced')).toBe(true);
    expect(finding('land_use.base_zoning_code')).toMatchObject({ value: { value: 'AE20' } });
    expect(finding('land_use.base_zoning_name')).toMatchObject({
      value: { value: 'Exclusive Agricultural' },
    });
    expect(finding('physical.flood_zone')).toMatchObject({
      value: { value: 'Zone X (AREA OF MINIMAL FLOOD HAZARD)' },
    });
    expect(finding('parcel.apn')).toMatchObject({ value: { value: ANCHOR } });
    expect(finding('land_use.general_plan_designation')).toBeUndefined();
    expect(finding('ownership.vesting_owner')).toBeUndefined();
    if (hasParcels) {
      expect(finding('parcel.gross_acres')).toMatchObject({ value: { value: 78.76 } });
    }
  });
});

describe('PB-047 allowed-uses quotations', () => {
  it('quote the residential rows of Table 2-2 with their column header', async () => {
    const found = LawResolverOutput.parse(
      await lawResolver.resolve(lawQuery({ requestedFieldIds: ['standards.allowed_uses'] })),
    );
    if (found.kind !== 'found') throw new Error('expected found');
    expect(found.provisions.map((p) => Number(p.locator.split('page:')[1]))).toEqual([9, 13, 15]);
    const [, residential, continued] = found.provisions.map((p) => p.text);
    for (const table of [residential!, continued!]) {
      expect(table.startsWith('TABLE 2-2')).toBe(true);
      expect(table).toMatch(/AE\s+AL\s+A-1/);
    }
    expect(residential).toContain('Residential Uses');
    expect(continued).toMatch(/Single-Family Dwelling\s+P\s+P\s+P\s+P/);
    expect(continued).toContain('Key to Permit Requirements');
  });

  it('fit every PB-033 standards request under the payload cap in a PB-043 dry run', async () => {
    const { record } = await runEvaluationCase({
      caseDir: BUNDLE,
      outputRoot: tempDir(),
      mode: 'dry-run',
      resolvers: sangerCaseResolvers(),
      config: SANGER_CASE_CONFIG,
      runDate: RETRIEVED_ON,
      clock: () => new Date(`${RETRIEVED_ON}T00:00:00.000Z`),
    });
    const anchor = record.tasks.find((task) => task.role === 'anchor')!;
    const standards = anchor.fields.filter((entry) => entry.fieldId.startsWith('standards.'));
    expect(standards).toHaveLength(8);
    for (const entry of standards) {
      expect(entry.synthesis, entry.fieldId).toBe('PB-033 planned');
    }
  }, 180_000);
});
