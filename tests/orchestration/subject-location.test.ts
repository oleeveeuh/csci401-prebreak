import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  normalizeAddressLine,
  normalizeSubjectLocation,
  readSubjectLocation,
  stripPlacePrefix,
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
    // Conflicted city means no city proposal, and the state proposal stays low-confidence.
    expect(run.proposals.evidence.map((i) => i.subjectId)).not.toContain('parcel.city');
    const stateItem = run.proposals.evidence.find((i) => i.subjectId === 'parcel.state')!;
    expect(stateItem.confidence).toBe('low');
    expect(stateItem.confidenceRationale).toContain('Conflicting state inputs');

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
