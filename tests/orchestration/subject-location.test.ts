import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  normalizeAddressLine,
  normalizeSubjectLocation,
  readSubjectLocation,
  stripPlacePrefix,
  toStateCode,
} from '../../src/orchestration/subject-location.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import { appendEvidence, readEvidenceStore } from '../../src/evidence/store.js';
// @ts-expect-error The synthetic gazetteer is plain ESM, like the synthetic PDF generator.
import { fixtureJurisdictionResolver } from '../../scripts/fixture-jurisdictions.mjs';

const roots: string[] = [];
const root = () => {
  const dir = mkdtempSync(join(tmpdir(), 'prebreak-location-'));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const LOCATION_FIELDS = [
  'parcel.apn',
  'parcel.situs_address',
  'parcel.city',
  'parcel.county',
  'parcel.state',
  'parcel.location',
  'jurisdiction.planning_agency',
  'jurisdiction.controlling_entity',
];

function locationWorkspace(
  taskId: string,
  subject: Record<string, unknown>,
  requestedFieldIds: string[] = LOCATION_FIELDS,
) {
  const request = {
    version: 1,
    taskId,
    objective: 'Synthetic subject-location fixture',
    subject,
    projectContext: {},
    requestedFieldIds,
    existingFindings: [],
    documents: [],
  };
  const ws = initializeStakeholderWorkspace(
    request,
    { taskId, pathBase: 'caller-input-bundle', entries: [], createdAt: '2026-10-18' },
    root(),
  );
  if (!ws.ok) throw new Error(JSON.stringify(ws));
  return ws.workspacePath;
}

const CLOCK = { now: () => new Date('2026-10-18T12:00:00Z'), retrievedOn: '2026-10-18' as const };

// The fixture center for the fictional city "Example" (see the gazetteer).
const EXAMPLE_CENTER = { lat: 34.0556, lon: -117.1825 };

describe('PB-024 subject-location normalization', () => {
  it('normalizes a complete known fixture with documented rules', async () => {
    const ws = locationWorkspace('loc-complete', {
      apn: ' 0123-456-789 ',
      address: '100 North Main Street, Example, CA 90000',
      jurisdiction: 'City of Example',
      county: 'Example County',
      state: 'CA',
      coordinates: EXAMPLE_CENTER,
    });
    const run = await normalizeSubjectLocation(ws, 'loc-complete', {
      resolver: fixtureJurisdictionResolver(),
      ...CLOCK,
    });
    expect(run.repeated).toBe(false);
    expect(run.result.normalizedAddressLine).toBe('100 N Main St, Example, CA 90000');
    expect(run.result.components).toEqual({
      streetLine: '100 N Main St',
      unit: null,
      city: 'Example',
      state: 'CA',
      postalCode: '90000',
    });
    expect(run.result.appliedRules).toEqual(
      expect.arrayContaining([
        'directional "North" canonicalized to "N"',
        'street suffix "Street" canonicalized to "St"',
      ]),
    );
    // The original subject survives verbatim beside the normalized form.
    expect(run.result.originalSubject).toEqual({
      apn: ' 0123-456-789 ',
      address: '100 North Main Street, Example, CA 90000',
      jurisdiction: 'City of Example',
      county: 'Example County',
      state: 'CA',
      coordinates: EXAMPLE_CENTER,
    });
    const aspect = (name: string) => run.result.aspects.find((a) => a.aspect === name);
    expect(aspect('city')).toMatchObject({
      outcome: 'resolved',
      value: 'Example',
      basis: 'resolver',
    });
    expect(aspect('county')).toMatchObject({ outcome: 'resolved', value: 'Example County' });
    expect(aspect('permittingJurisdiction')).toMatchObject({
      outcome: 'resolved',
      value: 'Example',
      level: 'city',
    });
    // Source-linked proposals for every requested location field.
    const values = new Map(run.proposals.evidence.map((item) => [item.subjectId, item.fact.value]));
    expect(values.get('parcel.apn')).toBe('0123-456-789');
    expect(values.get('parcel.situs_address')).toBe('100 N Main St, Example, CA 90000');
    expect(values.get('parcel.city')).toBe('Example');
    expect(values.get('parcel.county')).toBe('Example County');
    expect(values.get('parcel.state')).toBe('CA');
    expect(values.get('parcel.location')).toBe('34.0556,-117.1825');
    expect(values.get('jurisdiction.planning_agency')).toBe('Example');
    expect(values.get('jurisdiction.controlling_entity')).toBe('Example');
    // Per-aspect provenance: the fixture's county record is a distinct
    // source, and each aspect cites the source that declared support for it.
    const sourceOf = new Map(run.proposals.evidence.map((i) => [i.subjectId, i.fact.sourceId]));
    const countySourceId = sourceOf.get('parcel.county')!;
    const citySourceId = sourceOf.get('parcel.city')!;
    expect(countySourceId).not.toBe(citySourceId);
    const citations = new Map(run.proposals.sources.map((s) => [s.sourceId, s.citation]));
    expect(citations.get(countySourceId)).toContain('county record');
    expect(citations.get(citySourceId)).not.toContain('county record');
    expect(sourceOf.get('jurisdiction.planning_agency')).toBe(citySourceId);
    expect(sourceOf.get('jurisdiction.controlling_entity')).toBe(citySourceId);
    // Export metadata honors what each adapter source declared.
    const exportById = new Map(run.proposals.exportSources.map((e) => [e.sourceId, e.output]));
    expect(exportById.get(countySourceId)).toMatchObject({
      sourceType: 'county-record',
      primary: true,
    });
    expect(exportById.get(citySourceId)).toMatchObject({ sourceType: 'gis', primary: false });
  });

  it('keeps missing address components missing instead of inventing them', async () => {
    const ws = locationWorkspace('loc-sparse', { address: '100 Main Street' });
    const run = await normalizeSubjectLocation(ws, 'loc-sparse', CLOCK);
    expect(run.result.components).toEqual({
      streetLine: '100 Main St',
      unit: null,
      city: null,
      state: null,
      postalCode: null,
    });
    expect(run.result.normalizedAddressLine).toBe('100 Main St');
    const aspect = (name: string) => run.result.aspects.find((a) => a.aspect === name);
    expect(aspect('city')!.outcome).toBe('unavailable');
    expect(aspect('county')!.outcome).toBe('unavailable');
    expect(aspect('permittingJurisdiction')!.outcome).toBe('unavailable');
    const subjects = run.proposals.evidence.map((item) => item.subjectId);
    expect(subjects).not.toContain('parcel.city');
    expect(subjects).not.toContain('jurisdiction.planning_agency');
    expect(subjects).not.toContain('jurisdiction.controlling_entity');
    // Unanchorable remainders are caveated, never guessed into a component.
    const parsed = normalizeAddressLine('100 Main Street, Rear Building');
    expect(parsed.components.city).toBeNull();
    expect(parsed.caveats.join(' ')).toContain('could not be anchored');
  });

  it('keeps conflicting city, state, and coordinates inputs explicit', async () => {
    // Without an authoritative answer (the gazetteer has no "Unlisted
    // County"), conflicting supplied inputs stay unresolved candidates.
    const unresolved = locationWorkspace('loc-conflict', {
      address: '100 Main Street, Other City, NY 90000',
      jurisdiction: 'City of Example',
      county: 'Unlisted County',
      state: 'CA',
    });
    const run = await normalizeSubjectLocation(unresolved, 'loc-conflict', {
      resolver: fixtureJurisdictionResolver(),
      ...CLOCK,
    });
    const aspects = Object.fromEntries(run.result.aspects.map((a) => [a.aspect, a]));
    expect(aspects['city']!.outcome).toBe('conflicted');
    expect(aspects['city']!.candidates.map((c) => c.value).sort()).toEqual([
      'Example',
      'Other City',
    ]);
    expect(aspects['city']!.value).toBeNull();
    expect(run.result.conflicts.map((c) => c.aspect)).toEqual(
      expect.arrayContaining(['city', 'state']),
    );
    expect(run.result.conflicts.find((c) => c.aspect === 'state')!.values).toEqual(['NY', 'CA']);
    // Conflicted city and state mean neither gets a proposal — the conflict
    // records promise no side was selected, and the ledger must honor that.
    expect(run.proposals.evidence.map((i) => i.subjectId)).not.toContain('parcel.city');
    expect(run.proposals.evidence.map((i) => i.subjectId)).not.toContain('parcel.state');
    expect(run.result.outOfScope).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          fieldId: 'parcel.state',
          reason: expect.stringContaining('no state was selected'),
        }),
      ]),
    );
    // An UNREQUESTED parcel.state gets no phantom conflict entry: outOfScope
    // records scope skips, and conflicts live in result.conflicts.
    const narrowConflict = locationWorkspace(
      'loc-conflict-narrow',
      { address: '100 Main Street, Other City, NY 90000', state: 'CA' },
      ['parcel.city'],
    );
    const narrowRun = await normalizeSubjectLocation(narrowConflict, 'loc-conflict-narrow', CLOCK);
    expect(narrowRun.result.outOfScope.every((o) => o.fieldId !== 'parcel.state')).toBe(true);
    expect(narrowRun.result.conflicts.some((c) => c.aspect === 'state')).toBe(true);

    // When the authoritative resolver does answer, its result wins — and the
    // conflicting supplied inputs stay recorded beside it, including the
    // coordinate cross-check reported by the adapter.
    const resolved = locationWorkspace('loc-conflict-resolved', {
      address: '100 Main Street, Other City, NY 90000',
      jurisdiction: 'City of Example',
      county: 'Example County',
      state: 'CA',
      coordinates: { lat: 40.7, lon: -74.0 },
    });
    const confirmed = await normalizeSubjectLocation(resolved, 'loc-conflict-resolved', {
      resolver: fixtureJurisdictionResolver(),
      ...CLOCK,
    });
    const confirmedAspects = Object.fromEntries(confirmed.result.aspects.map((a) => [a.aspect, a]));
    expect(confirmedAspects['city']).toMatchObject({
      outcome: 'resolved',
      value: 'Example',
      basis: 'resolver',
    });
    expect(confirmedAspects['city']!.caveats.join(' ')).toContain(
      'Conflicting supplied city inputs',
    );
    const confirmedConflicts = confirmed.result.conflicts.map((c) => c.aspect);
    expect(confirmedConflicts).toEqual(expect.arrayContaining(['city', 'state', 'coordinates']));
    expect(confirmed.result.conflicts.find((c) => c.aspect === 'coordinates')!.values).toHaveLength(
      2,
    );
  });

  it('treats a spelled-out state name as its USPS code, not a conflict', async () => {
    // Including the US-CA jurisdiction form this repository's own schemas document.
    expect(toStateCode('California')).toBe('CA');
    expect(toStateCode('US-CA')).toBe('CA');
    const ws = locationWorkspace('loc-state-name', {
      address: '100 Main Street, Example, CA 90000',
      state: 'California',
    });
    const run = await normalizeSubjectLocation(ws, 'loc-state-name', CLOCK);
    expect(run.result.conflicts).toEqual([]);
    const stateItem = run.proposals.evidence.find((i) => i.subjectId === 'parcel.state');
    expect(stateItem).toBeDefined();
    expect(stateItem!.confidence).toBe('medium');
  });

  it('never cites a resolver source that declared no support for an aspect', async () => {
    const ws = locationWorkspace('loc-aspect-support', {
      address: '100 Main Street, Example, CA 90000',
      county: 'Example County',
      state: 'CA',
    });
    const run = await normalizeSubjectLocation(ws, 'loc-aspect-support', {
      resolver: {
        name: 'city-only-resolver',
        version: '1',
        resolve: async () => ({
          status: 'resolved',
          city: 'Example',
          // Resolved, but the only source below declares city/permitting
          // support — so the county value has no provenance and must not be
          // proposed from it.
          county: 'Somewhere Else County',
          state: 'CA',
          permittingJurisdiction: { name: 'Example', level: 'city' },
          confidence: 'high',
          caveat: null,
          conflicts: [],
          sources: [
            {
              citation: 'Synthetic city-only gazetteer record (fictional)',
              publisher: 'Prebreak synthetic fixtures',
              authority: 'agency-database',
              asOf: '2026-01-01',
              outputSource: {
                sourceType: 'gis',
                title: 'Synthetic city-only record (fictional)',
                locator: 'fixture://city-only',
                primary: false,
              },
              aspects: ['city', 'permittingJurisdiction'],
            },
          ],
        }),
      },
      ...CLOCK,
    });
    const county = run.result.aspects.find((a) => a.aspect === 'county')!;
    expect(county).toMatchObject({ basis: 'supplied-data-rule', value: 'Example County' });
    expect(run.result.caveats.join(' ')).toContain('none of its sources declared support');
    // City and permitting proposals still cite the declaring source.
    const cityItem = run.proposals.evidence.find((i) => i.subjectId === 'parcel.city')!;
    expect(cityItem.fact.sourceId).toBe(run.proposals.sources[1]!.sourceId);
    expect(run.proposals.evidence.find((i) => i.subjectId === 'parcel.county')!.fact.sourceId).toBe(
      run.proposals.sources[0]!.sourceId,
    );
  });

  it('records an authoritative state disagreement instead of discarding it', async () => {
    // The fixture gazetteer resolves the fictional Example place to CA; the
    // subject declares NY. The resolver's answer has no state aspect, so the
    // disagreement must surface as a conflict (and suppress the proposal).
    const ws = locationWorkspace('loc-state-resolver', {
      address: '100 Main Street, Example, NY 10001',
      county: 'Example County',
      state: 'NY',
    });
    const run = await normalizeSubjectLocation(ws, 'loc-state-resolver', {
      resolver: fixtureJurisdictionResolver(),
      ...CLOCK,
    });
    const conflict = run.result.conflicts.find((c) => c.aspect === 'state');
    expect(conflict).toBeDefined();
    expect(conflict!.values).toEqual(['NY', 'CA']);
    expect(conflict!.description).toContain('authoritative resolver');
    expect(run.proposals.evidence.map((i) => i.subjectId)).not.toContain('parcel.state');
    expect(run.result.outOfScope).toEqual(
      expect.arrayContaining([expect.objectContaining({ fieldId: 'parcel.state' })]),
    );
  });

  it('anchors the city to a ZIP-only line and never lets an intermediate token displace it', () => {
    // ZIP-only anchor: the city is still recognized.
    const zipOnly = normalizeAddressLine('100 Main St, Springfield, 99999');
    expect(zipOnly.components).toMatchObject({ city: 'Springfield', postalCode: '99999' });
    expect(zipOnly.caveats).toEqual([]);
    // The canonical comma forms "City, ST, ZIP" and "City, ZIP, ST" must not
    // mistake the state code or the ZIP for the city.
    const commaState = normalizeAddressLine('100 North Main Street, Example, CA, 90000');
    expect(commaState.components).toMatchObject({
      streetLine: '100 N Main St',
      city: 'Example',
      state: 'CA',
      postalCode: '90000',
    });
    const dcForm = normalizeAddressLine('100 Main St, Washington, DC, 20001');
    expect(dcForm.components).toMatchObject({
      city: 'Washington',
      state: 'DC',
      postalCode: '20001',
    });
    const reversedForm = normalizeAddressLine('100 Main St, Example, 90000, CA');
    expect(reversedForm.components).toMatchObject({
      city: 'Example',
      state: 'CA',
      postalCode: '90000',
    });
    // A full state name anchors too, and never masquerades as a city —
    // but a lone trailing state-named token stays the city ("100 Main St,
    // New York" is the city form, never silently consumed as a state).
    const namedState = normalizeAddressLine('100 North Main Street, Riverside, California, 92501');
    expect(namedState.components).toMatchObject({
      city: 'Riverside',
      state: 'CA',
      postalCode: '92501',
    });
    const loneName = normalizeAddressLine('100 Main St, New York');
    expect(loneName.components).toMatchObject({
      streetLine: '100 Main St',
      city: null,
      state: null,
    });
    // Without any anchor the state-named token degrades to an explicit
    // caveat — never silently consumed as a state, never guessed a city.
    expect(loneName.caveats.join(' ')).toContain('New York');
    // The 2-token place+state-name form anchors too: the state name never
    // becomes the city.
    const twoTokenForm = normalizeAddressLine('Riverside, California, 92501');
    expect(twoTokenForm.components).toMatchObject({
      streetLine: null,
      city: 'Riverside',
      state: 'CA',
      postalCode: '92501',
    });
    expect(twoTokenForm.caveats.join(' ')).toContain('taken as the city');
    // A leading unit designator never steals the street-line slot.
    const unitFirst = normalizeAddressLine('Apt 4, 100 Main St, Riverside, CA 92501');
    expect(unitFirst.components).toMatchObject({
      streetLine: '100 Main St',
      unit: 'Apt 4',
      city: 'Riverside',
      state: 'CA',
    });
    expect(unitFirst.normalizedLine).toBe('100 Main St, Apt 4, Riverside, CA 92501');
    // A city-only anchored line ("West Hollywood, CA 90069") puts the place
    // in the city slot — unmutated — instead of inventing a street line.
    const cityOnly = normalizeAddressLine('West Hollywood, CA 90069');
    expect(cityOnly.components).toMatchObject({
      streetLine: null,
      city: 'West Hollywood',
      state: 'CA',
    });
    expect(cityOnly.caveats.join(' ')).toContain('taken as the city');
    // The unit designator survives normalization and the recombined line.
    const unit = normalizeAddressLine('100 Main St, Apt 4, Riverside, CA 92501');
    expect(unit.components).toMatchObject({
      streetLine: '100 Main St',
      unit: 'Apt 4',
      city: 'Riverside',
    });
    expect(unit.normalizedLine).toBe('100 Main St, Apt 4, Riverside, CA 92501');
    // US ordering puts the city right before the anchor; an occupant line
    // before it becomes an explicit caveat, never the city.
    const occupant = normalizeAddressLine('100 Main St, Rear Building, Springfield, CA 99999');
    expect(occupant.components.city).toBe('Springfield');
    expect(occupant.caveats.join(' ')).toContain('Rear Building');
    // A trailing directional no longer hides the suffix from the table.
    const directional = normalizeAddressLine('100 Main Street North');
    expect(directional.components.streetLine).toBe('100 Main St N');
    expect(directional.appliedRules).toEqual(
      expect.arrayContaining(['street suffix "Street" canonicalized to "St"']),
    );
  });

  it('degrades a throwing resolver to an explicit unavailable outcome', async () => {
    const ws = locationWorkspace('loc-throwing', {
      address: '100 Main Street, Example, CA 90000',
      county: 'Example County',
    });
    const run = await normalizeSubjectLocation(ws, 'loc-throwing', {
      resolver: {
        name: 'throwing-resolver',
        version: '1',
        resolve: async () => {
          throw new Error('ECONNREFUSED: synthetic adapter outage');
        },
      },
      ...CLOCK,
    });
    expect(run.result.caveats.join(' ')).toContain('ECONNREFUSED');
    expect(run.result.resolver).toEqual({ name: 'throwing-resolver', version: '1' });
    // Supplied-data resolutions and the artifact survive the outage.
    const county = run.result.aspects.find((a) => a.aspect === 'county')!;
    expect(county).toMatchObject({ outcome: 'resolved', basis: 'supplied-data-rule' });
    expect(existsSync(join(ws, run.relativePath))).toBe(true);
  });

  it('degrades over-long customer input to an explicit skip instead of crashing', async () => {
    // Valid at intake (ResearchSubject bounds no text), far past the
    // evidence-record bounds for a fact value.
    const long = 'A'.repeat(5000);
    const ws = locationWorkspace('loc-oversize', {
      address: `${long}, Example, CA 90000`,
      apn: long,
    });
    const run = await normalizeSubjectLocation(ws, 'loc-oversize', CLOCK);
    expect(run.proposals.evidence.map((i) => i.subjectId)).not.toContain('parcel.apn');
    expect(run.result.outOfScope).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          fieldId: 'parcel.apn',
          reason: expect.stringContaining('evidence-record bounds'),
        }),
      ]),
    );
    // Shorter components of the same subject still propose normally.
    expect(run.proposals.evidence.map((i) => i.subjectId)).toContain('parcel.city');
  });

  it('preserves ambiguous candidates instead of silently selecting one', async () => {
    // The synthetic gazetteer holds two fictional Springfields.
    const ambiguous = locationWorkspace('loc-ambiguous', {
      address: '200 Other Street, Springfield, CA 90001',
      county: 'Torrence County',
      state: 'CA',
    });
    const run = await normalizeSubjectLocation(ambiguous, 'loc-ambiguous', {
      resolver: fixtureJurisdictionResolver(),
      ...CLOCK,
    });
    const jurisdiction = run.result.aspects.find((a) => a.aspect === 'permittingJurisdiction')!;
    expect(jurisdiction.outcome).toBe('ambiguous');
    expect(jurisdiction.value).toBeNull();
    expect(jurisdiction.candidates).toHaveLength(2);
    expect(run.proposals.evidence.map((i) => i.subjectId)).not.toContain(
      'jurisdiction.planning_agency',
    );
    // Without any resolver, a supplied non-county jurisdiction stays ambiguous
    // between city and county permitting authority.
    const noResolver = locationWorkspace('loc-noresolver', {
      address: '300 Third Street, Example, CA 90000',
      jurisdiction: 'City of Example',
      county: 'Example County',
      state: 'CA',
    });
    const plain = await normalizeSubjectLocation(noResolver, 'loc-noresolver', CLOCK);
    expect(plain.result.resolver).toBeNull();
    const plainJurisdiction = plain.result.aspects.find(
      (a) => a.aspect === 'permittingJurisdiction',
    )!;
    // Supplied-data rule: jurisdiction "City of Example" stripped equals the
    // county's city, but incorporation is unverified, so candidates are kept.
    expect(['ambiguous', 'resolved']).toContain(plainJurisdiction.outcome);
    expect(stripPlacePrefix('City of Example')).toBe('Example');
  });

  it('rejects wrong-task and mismatched-subject evidence explicitly', async () => {
    const wsA = locationWorkspace('loc-task-a', { address: '100 Main Street, Example, CA 90000' });
    const wsB = locationWorkspace('loc-task-b', { address: '100 Main Street, Example, CA 90000' });
    const run = await normalizeSubjectLocation(wsA, 'loc-task-a', CLOCK);
    expect(run.proposals.evidence.length).toBeGreaterThan(0);
    // Wrong task: the ledger rejects another task's batch outright.
    expect(() => appendEvidence(wsB, run.proposals)).toThrow(/task mismatch/);
    // Mismatched subject: a hand-edited item naming an unrequested field.
    const tampered = {
      ...run.proposals,
      evidence: [
        {
          ...run.proposals.evidence[0]!,
          evidenceId: 'forged',
          subjectId: 'parcel.gross_acres',
        },
      ],
    };
    expect(() => appendEvidence(wsA, tampered)).toThrow('outside requested scope');
    // The stage itself scopes proposals to the requested fields and records skips.
    const narrow = locationWorkspace(
      'loc-narrow',
      {
        apn: '0123-456-789',
        address: '100 Main Street, Example, CA 90000',
        county: 'Example County',
      },
      ['parcel.apn'],
    );
    const scoped = await normalizeSubjectLocation(narrow, 'loc-narrow', CLOCK);
    expect(scoped.proposals.evidence.map((i) => i.subjectId)).toEqual(['parcel.apn']);
    expect(scoped.result.outOfScope).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ fieldId: 'parcel.situs_address' }),
        expect.objectContaining({ fieldId: 'parcel.city' }),
      ]),
    );
  });

  it('produces stable output on repeated resolution and stores idempotently', async () => {
    const ws = locationWorkspace('loc-repeat', {
      address: '100 North Main Street, Example, CA 90000',
      jurisdiction: 'City of Example',
      county: 'Example County',
      state: 'CA',
    });
    const options = { resolver: fixtureJurisdictionResolver(), ...CLOCK };
    const first = await normalizeSubjectLocation(ws, 'loc-repeat', options);
    const second = await normalizeSubjectLocation(ws, 'loc-repeat', options);
    expect(second.repeated).toBe(true);
    expect(second.relativePath).toBe(first.relativePath);
    expect(second.result).toEqual(first.result);
    expect(second.proposals).toEqual(first.proposals);
    // Storing the identical batch twice collapses onto one transaction.
    const stored = appendEvidence(ws, first.proposals);
    expect(stored.repeated).toBe(false);
    const again = appendEvidence(ws, second.proposals);
    expect(again.repeated).toBe(true);
    expect(again.relativePath).toBe(stored.relativePath);
  });

  it('stores a new retrieval date as new records instead of colliding', async () => {
    const ws = locationWorkspace('loc-newday', {
      address: '100 North Main Street, Example, CA 90000',
      jurisdiction: 'City of Example',
      county: 'Example County',
      state: 'CA',
    });
    const day1 = await normalizeSubjectLocation(ws, 'loc-newday', {
      resolver: fixtureJurisdictionResolver(),
      retrievedOn: '2026-10-18',
    });
    appendEvidence(ws, day1.proposals);
    const day2 = await normalizeSubjectLocation(ws, 'loc-newday', {
      resolver: fixtureJurisdictionResolver(),
      retrievedOn: '2026-10-19',
    });
    expect(day2.relativePath).not.toBe(day1.relativePath);
    // The new retrieval is new records — a distinct sourceId means distinct
    // fact IDs — so the day-2 batch stores cleanly beside day 1.
    expect(appendEvidence(ws, day2.proposals).repeated).toBe(false);
    const day1Ids = new Set(day1.proposals.sources.map((s) => s.sourceId));
    for (const id of day2.proposals.sources.map((s) => s.sourceId))
      expect(day1Ids.has(id)).toBe(false);
  });

  it('keeps resolver candidates beside conflicting supplied city inputs', async () => {
    const ws = locationWorkspace('loc-ambig-city', {
      address: '100 Main Street, Springfield, CA 90000',
      jurisdiction: 'City of Example',
      state: 'CA',
    });
    const run = await normalizeSubjectLocation(ws, 'loc-ambig-city', {
      // The gazetteer holds two fictional Springfields, so the resolver is
      // genuinely ambiguous while the supplied city inputs also conflict.
      resolver: fixtureJurisdictionResolver(),
      ...CLOCK,
    });
    const city = run.result.aspects.find((a) => a.aspect === 'city')!;
    expect(city.outcome).toBe('ambiguous');
    // The resolver's two fixture candidates plus both conflicting supplied
    // inputs all survive; none was selected.
    expect(city.candidates).toHaveLength(4);
    expect(city.candidates.map((c) => c.value)).toEqual(
      expect.arrayContaining(['Springfield', 'Example']),
    );
    expect(city.value).toBeNull();
  });

  it('round-trips valid results through PB-021 without losing sources or caveats', async () => {
    const ws = locationWorkspace('loc-roundtrip', {
      address: '100 North Main Street, Example, CA 90000',
      jurisdiction: 'City of Example',
      county: 'Example County',
      state: 'CA',
    });
    const run = await normalizeSubjectLocation(ws, 'loc-roundtrip', {
      resolver: fixtureJurisdictionResolver(),
      ...CLOCK,
    });
    appendEvidence(ws, run.proposals);
    const state = readEvidenceStore(ws, 'loc-roundtrip');
    // Sources survived with their full provenance.
    expect(state.sources.length).toBeGreaterThanOrEqual(2);
    const resolverSource = state.sources.find((s) => s.publisher === 'Prebreak synthetic fixtures');
    expect(resolverSource).toMatchObject({
      authority: 'agency-database',
      jurisdiction: 'US-CA',
      asOf: '2026-01-01',
    });
    // Caveats survived inside the confidence rationale, and the records are
    // still proposals: nothing verified, nothing exported.
    const cityItem = state.evidence.find((i) => i.subjectId === 'parcel.city')!;
    expect(cityItem.fact.value).toBe('Example');
    expect(cityItem.confidenceRationale).toContain('Proposals are not verified research facts');
    expect(state.conflicts).toEqual([]);
    expect(existsSync(join(ws, 'output/research-result-'))).toBe(false);
  });

  it('records an unavailable resolver explicitly and falls back to supplied-data rules', async () => {
    const ws = locationWorkspace('loc-unavailable', {
      address: '100 Main Street, Example, CA 90000',
      county: 'Example County',
    });
    const run = await normalizeSubjectLocation(ws, 'loc-unavailable', {
      resolver: fixtureJurisdictionResolver({ mode: 'unavailable' }),
      ...CLOCK,
    });
    expect(run.result.caveats.join(' ')).toContain('unavailable');
    const aspect = (name: string) => run.result.aspects.find((a) => a.aspect === name)!;
    expect(aspect('county')).toMatchObject({
      outcome: 'resolved',
      basis: 'supplied-data-rule',
      value: 'Example County',
    });
    expect(aspect('permittingJurisdiction').outcome).toBe('unavailable');
  });

  // Code review fix: the jurisdiction-equals-county rule compares by the
  // shared name rule — county spellings match, a labeled city never does.
  it('reads a county-spelled jurisdiction as the supplied county, never a labeled city', async () => {
    for (const [i, jurisdiction, countyLevel] of [
      [0, 'County of Example', true],
      [1, 'Example Co.', true],
      [2, 'Example', false],
      [3, 'City of Example', false],
    ] as const) {
      const taskId = `loc-county-rule-${i}`;
      const ws = locationWorkspace(taskId, {
        address: '100 Main Street, Example, CA 90000',
        jurisdiction,
        county: 'Example County',
      });
      const run = await normalizeSubjectLocation(ws, taskId, {
        resolver: fixtureJurisdictionResolver({ mode: 'unavailable' }),
        ...CLOCK,
      });
      const permitting = run.result.aspects.find((a) => a.aspect === 'permittingJurisdiction')!;
      expect(permitting.outcome === 'resolved' && permitting.level === 'county', jurisdiction).toBe(
        countyLevel,
      );
    }
  });

  it('verifies the published artifact and rejects tampering or task mismatch', async () => {
    const ws = locationWorkspace('loc-verify', { address: '100 Main Street, Example, CA 90000' });
    const run = await normalizeSubjectLocation(ws, 'loc-verify', CLOCK);
    expect(readSubjectLocation(ws, 'loc-verify', run.relativePath).result).toEqual(run.result);
    expect(() => readSubjectLocation(ws, 'other-task', run.relativePath)).toThrow('task mismatch');
    const bytes = readFileSync(join(ws, run.relativePath), 'utf8');
    writeFileSync(join(ws, run.relativePath), bytes.replace('"aspects"', '"tampered"'));
    expect(() => readSubjectLocation(ws, 'loc-verify', run.relativePath)).toThrow('hash mismatch');
  });
});
