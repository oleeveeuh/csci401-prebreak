import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ACRES_CONFLICT_THRESHOLD,
  lookupParcelAssessor,
  readParcelAssessor,
  type AssessorQuery,
  type AssessorResolver,
} from '../../src/orchestration/parcel-assessor.js';
import { normalizeSubjectLocation } from '../../src/orchestration/subject-location.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import { buildDocumentManifestFromDocuments } from '../../src/orchestration/document-manifest.js';
import { appendEvidence, evidenceRecordId, readEvidenceStore } from '../../src/evidence/store.js';
// @ts-expect-error plain ESM
import { fixtureJurisdictionResolver } from '../../scripts/fixture-jurisdictions.mjs';
// @ts-expect-error plain ESM
import { fixtureAssessorResolver } from '../../scripts/fixture-assessor.mjs';

const roots: string[] = [];
const tmpRoot = () => {
  const dir = mkdtempSync(join(tmpdir(), 'prebreak-assessor-'));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ASSESSOR_FIELDS = [
  'parcel.apn',
  'parcel.assessor_id',
  'parcel.situs_address',
  'parcel.city',
  'parcel.zip_code',
  'parcel.county',
  'parcel.state',
  'parcel.gross_acres',
  'parcel.net_acres',
  'parcel.current_use',
  'ownership.vesting_owner',
  'ownership.owner_type',
  'ownership.mail_address',
  'ownership.title_vesting',
  'assessment.land_value',
  'assessment.improvement_value',
  'assessment.total_value',
  'assessment.year',
  'assessment.tax_amount',
  'assessment.tax_status',
  'transfer.last_date',
  'transfer.last_price',
  'parcel.location',
  'jurisdiction.planning_agency',
];

const CLOCK = { now: () => new Date('2026-10-18T12:00:00Z'), retrievedOn: '2026-10-18' as const };

function buildWorkspace(
  taskId: string,
  subjectOverrides: Record<string, unknown> = {},
  existingFindings: unknown[] = [],
  requestedFieldIds: string[] = ASSESSOR_FIELDS,
) {
  const bundle = tmpRoot();
  const request = {
    version: 1,
    taskId,
    objective: 'Synthetic parcel assessor fixture',
    subject: {
      apn: '0123-456-789',
      address: '100 North Main Street, Example, CA 90000',
      jurisdiction: 'City of Example',
      county: 'Example County',
      state: 'CA',
      ...subjectOverrides,
    },
    projectContext: {},
    requestedFieldIds,
    existingFindings,
    documents: [],
  };
  const built = buildDocumentManifestFromDocuments({ taskId, documents: [] }, bundle);
  if (!built.ok) throw new Error(JSON.stringify(built));
  const ws = initializeStakeholderWorkspace(request, built.manifest, tmpRoot());
  if (!ws.ok) throw new Error(JSON.stringify(ws));
  return ws.workspacePath;
}

/** Run PB-024 on a workspace and return the location artifact relativePath. */
async function runLocation(
  ws: string,
  taskId: string,
  resolverOverrides?: Record<string, unknown>,
) {
  const loc = await normalizeSubjectLocation(ws, taskId, {
    resolver: fixtureJurisdictionResolver(resolverOverrides),
    ...CLOCK,
  });
  return loc.relativePath;
}

// ─── Outcome-kind tests ───────────────────────────────────────────────────────

describe('lookupParcelAssessor — found', () => {
  it('returns a found result with sources and field proposals', async () => {
    const taskId = 'pa-found';
    const ws = buildWorkspace(taskId);
    const locationPath = await runLocation(ws, taskId);
    const outcome = await lookupParcelAssessor(ws, taskId, {
      resolver: fixtureAssessorResolver('found'),
      locationPath,
      ...CLOCK,
    });
    expect(outcome.result.kind).toBe('found');
    if (outcome.result.kind !== 'found') return;
    expect(outcome.result.sources).toHaveLength(1);
    expect(outcome.proposals.sources).toHaveLength(1);
    expect(outcome.proposals.evidence.length).toBeGreaterThan(0);
    expect(outcome.proposals.facts.length).toBe(outcome.proposals.evidence.length);
  });

  it('produces a source record with authority agency-database', async () => {
    const taskId = 'pa-authority';
    const ws = buildWorkspace(taskId);
    const locationPath = await runLocation(ws, taskId);
    const outcome = await lookupParcelAssessor(ws, taskId, {
      resolver: fixtureAssessorResolver('found'),
      locationPath,
      ...CLOCK,
    });
    expect(outcome.proposals.sources[0]!.authority).toBe('agency-database');
  });

  it('vesting_owner gets special confidence rationale', async () => {
    const taskId = 'pa-vesting';
    const ws = buildWorkspace(taskId);
    const locationPath = await runLocation(ws, taskId);
    const outcome = await lookupParcelAssessor(ws, taskId, {
      resolver: fixtureAssessorResolver('found'),
      locationPath,
      ...CLOCK,
    });
    const vestingEvidence = outcome.proposals.evidence.find(
      (e) => e.subjectId === 'ownership.vesting_owner',
    );
    expect(vestingEvidence?.confidenceRationale).toMatch(/owner of record, not title vesting/);
  });

  it('sends all EvidenceItems to appendEvidence and readEvidenceStore sees them', async () => {
    const taskId = 'pa-roundtrip';
    const ws = buildWorkspace(taskId);
    const locationPath = await runLocation(ws, taskId);
    const outcome = await lookupParcelAssessor(ws, taskId, {
      resolver: fixtureAssessorResolver('found'),
      locationPath,
      ...CLOCK,
    });
    appendEvidence(ws, outcome.proposals);
    const store = readEvidenceStore(ws, taskId);
    const storedIds = new Set(store.evidence.map((e) => e.evidenceId));
    for (const item of outcome.proposals.evidence) {
      expect(storedIds).toContain(item.evidenceId);
    }
  });
});

describe('lookupParcelAssessor — APN/address variants', () => {
  it('succeeds with APN-only subject (no address)', async () => {
    const taskId = 'pa-apn-only';
    const ws = buildWorkspace(taskId, { address: undefined });
    const locationPath = await runLocation(ws, taskId);
    const outcome = await lookupParcelAssessor(ws, taskId, {
      resolver: fixtureAssessorResolver('found'),
      locationPath,
      ...CLOCK,
    });
    // Found as long as resolver succeeds; APN is available from PB-024
    expect(['found', 'not-found', 'unavailable']).toContain(outcome.result.kind);
  });

  it('returns unavailable when both APN and address are null after PB-024', async () => {
    const taskId = 'pa-no-id';
    // Coordinates-only subject: no APN, no address → PB-024 produces null apn and null normalizedAddressLine
    const ws = buildWorkspace(taskId, {
      apn: undefined,
      address: undefined,
      coordinates: { lat: 34.0556, lon: -117.1825 },
    });
    const locationPath = await runLocation(ws, taskId);
    const outcome = await lookupParcelAssessor(ws, taskId, {
      resolver: fixtureAssessorResolver('found'),
      locationPath,
      ...CLOCK,
    });
    expect(outcome.result.kind).toBe('unavailable');
    expect(outcome.proposals.evidence).toEqual([]);
  });

  it('address-only subject: adapter receives normalized address and null APN', async () => {
    const taskId = 'pa-addr-only';
    let capturedQuery: AssessorQuery | undefined;
    const capturingResolver: AssessorResolver = {
      name: 'capturing-resolver',
      version: '1',
      resolve: async (q) => {
        capturedQuery = q;
        return fixtureAssessorResolver('found').resolve(q);
      },
    };
    const ws = buildWorkspace(taskId, { apn: undefined });
    const locationPath = await runLocation(ws, taskId);
    await lookupParcelAssessor(ws, taskId, {
      resolver: capturingResolver,
      locationPath,
      ...CLOCK,
    });
    expect(capturedQuery).toBeDefined();
    expect(capturedQuery!.apn).toBeNull();
    expect(capturedQuery!.address).not.toBeNull();
  });
});

describe('lookupParcelAssessor — non-found outcomes', () => {
  it('returns empty proposals for ambiguous outcome', async () => {
    const taskId = 'pa-ambiguous';
    const ws = buildWorkspace(taskId);
    const locationPath = await runLocation(ws, taskId);
    const outcome = await lookupParcelAssessor(ws, taskId, {
      resolver: fixtureAssessorResolver('ambiguous'),
      locationPath,
      ...CLOCK,
    });
    expect(outcome.result.kind).toBe('ambiguous');
    if (outcome.result.kind !== 'ambiguous') return;
    expect(outcome.result.candidates).toHaveLength(2);
    expect(outcome.proposals.evidence).toEqual([]);
    expect(outcome.proposals.facts).toEqual([]);
    expect(outcome.proposals.sources).toEqual([]);
  });

  it('returns empty proposals for not-found outcome', async () => {
    const taskId = 'pa-not-found';
    const ws = buildWorkspace(taskId);
    const locationPath = await runLocation(ws, taskId);
    const outcome = await lookupParcelAssessor(ws, taskId, {
      resolver: fixtureAssessorResolver('not-found'),
      locationPath,
      ...CLOCK,
    });
    expect(outcome.result.kind).toBe('not-found');
    expect(outcome.proposals.evidence).toEqual([]);
  });

  it('returns empty proposals for unavailable outcome', async () => {
    const taskId = 'pa-unavailable';
    const ws = buildWorkspace(taskId);
    const locationPath = await runLocation(ws, taskId);
    const outcome = await lookupParcelAssessor(ws, taskId, {
      resolver: fixtureAssessorResolver('unavailable'),
      locationPath,
      ...CLOCK,
    });
    expect(outcome.result.kind).toBe('unavailable');
    expect(outcome.proposals.evidence).toEqual([]);
  });

  it('returns unavailable when county aspect is not resolved', async () => {
    const taskId = 'pa-no-county';
    // PB-024 resolves county via supplied-data rule when subject.county is present.
    // Omit county AND force resolver not-found to exercise the unresolved guard.
    const ws = buildWorkspace(taskId, { county: undefined });
    const locationPath = await runLocation(ws, taskId, { mode: 'not-found' });
    const outcome = await lookupParcelAssessor(ws, taskId, {
      resolver: fixtureAssessorResolver('found'),
      locationPath,
      ...CLOCK,
    });
    expect(outcome.result.kind).toBe('unavailable');
    if (outcome.result.kind === 'unavailable') {
      expect(outcome.result.reason).toMatch(/county not resolved/i);
    }
    expect(outcome.proposals.evidence).toEqual([]);
  });

  it('wraps resolver throw as unavailable', async () => {
    const taskId = 'pa-throw';
    const ws = buildWorkspace(taskId);
    const locationPath = await runLocation(ws, taskId);
    const throwingResolver: AssessorResolver = {
      name: 'throw-resolver',
      version: '0',
      resolve: () => Promise.reject(new Error('synthetic network error')),
    };
    const outcome = await lookupParcelAssessor(ws, taskId, {
      resolver: throwingResolver,
      locationPath,
      ...CLOCK,
    });
    expect(outcome.result.kind).toBe('unavailable');
    if (outcome.result.kind !== 'unavailable') return;
    expect(outcome.result.reason).toContain('synthetic network error');
  });

  it('wraps invalid resolver output as unavailable', async () => {
    const taskId = 'pa-invalid';
    const ws = buildWorkspace(taskId);
    const locationPath = await runLocation(ws, taskId);
    const badResolver: AssessorResolver = {
      name: 'bad-resolver',
      version: '0',
      resolve: () => Promise.resolve({ kind: 'not-a-valid-kind' }),
    };
    const outcome = await lookupParcelAssessor(ws, taskId, {
      resolver: badResolver,
      locationPath,
      ...CLOCK,
    });
    expect(outcome.result.kind).toBe('unavailable');
  });
});

// ─── Idempotency and content-addressing ──────────────────────────────────────

describe('lookupParcelAssessor — idempotency', () => {
  it('returns the same relativePath on repeat call with same inputs', async () => {
    const taskId = 'pa-idem';
    const ws = buildWorkspace(taskId);
    const locationPath = await runLocation(ws, taskId);
    const opts = { resolver: fixtureAssessorResolver('found'), locationPath, ...CLOCK };
    const first = await lookupParcelAssessor(ws, taskId, opts);
    const second = await lookupParcelAssessor(ws, taskId, opts);
    expect(first.relativePath).toBe(second.relativePath);
    expect(second.repeated).toBe(true);
  });

  it('produces a different artifact when retrievedOn changes', async () => {
    const taskId = 'pa-new-date';
    const ws = buildWorkspace(taskId);
    const locationPath = await runLocation(ws, taskId);
    const first = await lookupParcelAssessor(ws, taskId, {
      resolver: fixtureAssessorResolver('found'),
      locationPath,
      retrievedOn: '2026-10-18',
    });
    const second = await lookupParcelAssessor(ws, taskId, {
      resolver: fixtureAssessorResolver('found'),
      locationPath,
      retrievedOn: '2026-10-19',
    });
    expect(first.relativePath).not.toBe(second.relativePath);
  });

  it('artifact path is under research/parcel-assessor/', async () => {
    const taskId = 'pa-path';
    const ws = buildWorkspace(taskId);
    const locationPath = await runLocation(ws, taskId);
    const outcome = await lookupParcelAssessor(ws, taskId, {
      resolver: fixtureAssessorResolver('found'),
      locationPath,
      ...CLOCK,
    });
    expect(outcome.relativePath).toMatch(
      /^research\/parcel-assessor\/assessor-[a-f0-9]{64}\.json$/,
    );
  });
});

// ─── Conflict tests ───────────────────────────────────────────────────────────

describe('lookupParcelAssessor — multi-source conflict', () => {
  it('writes a ConflictRecord when two sources disagree on gross_acres', async () => {
    const taskId = 'pa-conflict';
    const ws = buildWorkspace(taskId);
    const locationPath = await runLocation(ws, taskId);
    const outcome = await lookupParcelAssessor(ws, taskId, {
      resolver: fixtureAssessorResolver('conflict'),
      locationPath,
      ...CLOCK,
    });
    expect(outcome.result.kind).toBe('found');
    const conflicts = outcome.proposals.conflicts;
    const acresConflict = conflicts.find((c) => c.subjectId === 'parcel.gross_acres');
    expect(acresConflict).toBeDefined();
    expect(acresConflict!.evidenceIds.length).toBeGreaterThanOrEqual(2);
    // The artifact conflict records inStore: true for data conflicts
    if (outcome.result.kind === 'found') {
      const artConflict = outcome.result.conflicts.find((c) => c.fieldId === 'parcel.gross_acres');
      expect(artConflict?.inStore).toBe(true);
    }
  });

  it('stores two evidence items for the conflicting field', async () => {
    const taskId = 'pa-conflict-ev';
    const ws = buildWorkspace(taskId);
    const locationPath = await runLocation(ws, taskId);
    const outcome = await lookupParcelAssessor(ws, taskId, {
      resolver: fixtureAssessorResolver('conflict'),
      locationPath,
      ...CLOCK,
    });
    const acresEvidence = outcome.proposals.evidence.filter(
      (e) => e.subjectId === 'parcel.gross_acres',
    );
    expect(acresEvidence).toHaveLength(2);
    const values = acresEvidence.map((e) => e.fact.value);
    expect(values).toContain('0.25');
    expect(values).toContain('0.32');
  });

  it('ConflictRecord.evidenceIds references exactly the gross_acres evidence items', async () => {
    const taskId = 'pa-conflict-ids';
    const ws = buildWorkspace(taskId);
    const locationPath = await runLocation(ws, taskId);
    const outcome = await lookupParcelAssessor(ws, taskId, {
      resolver: fixtureAssessorResolver('conflict'),
      locationPath,
      ...CLOCK,
    });
    const acresEvIds = new Set(
      outcome.proposals.evidence
        .filter((e) => e.subjectId === 'parcel.gross_acres')
        .map((e) => e.evidenceId),
    );
    const acresConflict = outcome.proposals.conflicts.find(
      (c) => c.subjectId === 'parcel.gross_acres',
    );
    expect(acresConflict).toBeDefined();
    for (const id of acresConflict!.evidenceIds) {
      expect(acresEvIds).toContain(id);
    }
  });
});

describe('lookupParcelAssessor — PB-024 cross-check conflict', () => {
  it('writes a ConflictRecord when assessor situs disagrees with PB-024 evidence in store', async () => {
    const taskId = 'pa-pb024-conflict';
    const ws = buildWorkspace(taskId);
    const locationPath = await runLocation(ws, taskId);
    // Store PB-024 proposals so the cross-check can find them.
    const loc = await normalizeSubjectLocation(ws, taskId, {
      resolver: fixtureJurisdictionResolver(),
      ...CLOCK,
    });
    appendEvidence(ws, loc.proposals);

    const outcome = await lookupParcelAssessor(ws, taskId, {
      resolver: fixtureAssessorResolver('pb024-conflict'),
      locationPath,
      ...CLOCK,
    });
    expect(outcome.result.kind).toBe('found');
    const situsConflict = outcome.proposals.conflicts.find(
      (c) => c.subjectId === 'parcel.situs_address',
    );
    expect(situsConflict).toBeDefined();
    expect(situsConflict!.evidenceIds.length).toBeGreaterThanOrEqual(2);
    if (outcome.result.kind === 'found') {
      const artConflict = outcome.result.conflicts.find(
        (c) => c.fieldId === 'parcel.situs_address',
      );
      expect(artConflict?.inStore).toBe(true);
    }
  });

  it('records conflict artifact-only when PB-024 evidence not yet in store', async () => {
    const taskId = 'pa-pb024-no-store';
    const ws = buildWorkspace(taskId);
    const locationPath = await runLocation(ws, taskId);
    // DO NOT appendEvidence PB-024 proposals
    const outcome = await lookupParcelAssessor(ws, taskId, {
      resolver: fixtureAssessorResolver('pb024-conflict'),
      locationPath,
      ...CLOCK,
    });
    expect(outcome.result.kind).toBe('found');
    if (outcome.result.kind === 'found') {
      const artConflict = outcome.result.conflicts.find(
        (c) => c.fieldId === 'parcel.situs_address',
      );
      if (artConflict !== undefined) {
        expect(artConflict.inStore).toBe(false);
      }
    }
    // No ConflictRecord in proposals when PB-024 side absent from store
    const situsConflict = outcome.proposals.conflicts.find(
      (c) => c.subjectId === 'parcel.situs_address',
    );
    expect(situsConflict).toBeUndefined();
  });
});

// ─── gross_acres vs existingFindings ─────────────────────────────────────────

describe('lookupParcelAssessor — gross_acres vs existingFindings', () => {
  it('puts gross_acres in outOfScope when delta exceeds ACRES_CONFLICT_THRESHOLD', async () => {
    const existingAcres = 0.5; // fixture returns 0.25 → delta = 50% >> 5%
    const taskId = 'pa-acres-conflict';
    const ws = buildWorkspace(taskId, {}, [
      {
        fieldId: 'parcel.gross_acres',
        status: 'evidenced',
        value: { kind: 'number', value: existingAcres },
        sourceIds: ['prior-source-id'],
        inputFactIds: [],
        candidates: [],
        documentTypes: [],
      },
    ]);
    const locationPath = await runLocation(ws, taskId);
    const outcome = await lookupParcelAssessor(ws, taskId, {
      resolver: fixtureAssessorResolver('found'),
      locationPath,
      ...CLOCK,
    });
    expect(outcome.result.kind).toBe('found');
    if (outcome.result.kind !== 'found') return;
    const oos = outcome.result.outOfScope.find((e) => e.fieldId === 'parcel.gross_acres');
    expect(oos).toBeDefined();
    expect(oos!.reason).toMatch(/existingFindings/);
    // ConflictRecord not written (existingFindings limitation)
    const acresConflict = outcome.proposals.conflicts.find(
      (c) => c.subjectId === 'parcel.gross_acres',
    );
    expect(acresConflict).toBeUndefined();
    // Artifact conflict recorded with inStore: false
    const artConflict = outcome.result.conflicts.find((c) => c.fieldId === 'parcel.gross_acres');
    expect(artConflict?.inStore).toBe(false);
  });

  it('proposes gross_acres normally when delta is within threshold', async () => {
    const existingAcres = 0.25; // fixture returns 0.25 → delta = 0%
    const taskId = 'pa-acres-ok';
    const ws = buildWorkspace(taskId, {}, [
      {
        fieldId: 'parcel.gross_acres',
        status: 'evidenced',
        value: { kind: 'number', value: existingAcres },
        sourceIds: ['prior-source-id'],
        inputFactIds: [],
        candidates: [],
        documentTypes: [],
      },
    ]);
    const locationPath = await runLocation(ws, taskId);
    const outcome = await lookupParcelAssessor(ws, taskId, {
      resolver: fixtureAssessorResolver('found'),
      locationPath,
      ...CLOCK,
    });
    expect(outcome.result.kind).toBe('found');
    const acresEvidence = outcome.proposals.evidence.find(
      (e) => e.subjectId === 'parcel.gross_acres',
    );
    expect(acresEvidence).toBeDefined();
  });

  it('ACRES_CONFLICT_THRESHOLD is 0.05', () => {
    expect(ACRES_CONFLICT_THRESHOLD).toBe(0.05);
  });
});

// ─── Out-of-scope enforcement ─────────────────────────────────────────────────

describe('lookupParcelAssessor — out-of-scope fields', () => {
  it('puts parcel.net_acres in outOfScope with requires-document reason', async () => {
    const taskId = 'pa-net-acres';
    const ws = buildWorkspace(taskId);
    const locationPath = await runLocation(ws, taskId);
    const outcome = await lookupParcelAssessor(ws, taskId, {
      resolver: fixtureAssessorResolver('found'),
      locationPath,
      ...CLOCK,
    });
    expect(outcome.result.kind).toBe('found');
    if (outcome.result.kind !== 'found') return;
    const oos = outcome.result.outOfScope.find((e) => e.fieldId === 'parcel.net_acres');
    expect(oos).toBeDefined();
    expect(oos!.reason).toMatch(/requires a customer document/);
    // No evidence proposed for net_acres
    expect(
      outcome.proposals.evidence.find((e) => e.subjectId === 'parcel.net_acres'),
    ).toBeUndefined();
  });

  it('does not propose evidence for net_acres even if fixture includes it', async () => {
    const taskId = 'pa-net-acres-no-ev';
    const ws = buildWorkspace(taskId);
    const locationPath = await runLocation(ws, taskId);
    const outcome = await lookupParcelAssessor(ws, taskId, {
      resolver: fixtureAssessorResolver('found'),
      locationPath,
      ...CLOCK,
    });
    const netAcresEvidence = outcome.proposals.evidence.filter(
      (e) => e.subjectId === 'parcel.net_acres',
    );
    expect(netAcresEvidence).toHaveLength(0);
  });
});

// ─── Source linking ───────────────────────────────────────────────────────────

describe('lookupParcelAssessor — source linking', () => {
  it('every evidence item references a sourceId present in proposals.sources', async () => {
    const taskId = 'pa-source-link';
    const ws = buildWorkspace(taskId);
    const locationPath = await runLocation(ws, taskId);
    const outcome = await lookupParcelAssessor(ws, taskId, {
      resolver: fixtureAssessorResolver('found'),
      locationPath,
      ...CLOCK,
    });
    const sourceIds = new Set(outcome.proposals.sources.map((s) => s.sourceId));
    for (const ev of outcome.proposals.evidence) {
      expect(sourceIds).toContain(ev.fact.sourceId);
    }
  });

  it('exportSources length matches sources length', async () => {
    const taskId = 'pa-export-src';
    const ws = buildWorkspace(taskId);
    const locationPath = await runLocation(ws, taskId);
    const outcome = await lookupParcelAssessor(ws, taskId, {
      resolver: fixtureAssessorResolver('found'),
      locationPath,
      ...CLOCK,
    });
    expect(outcome.proposals.exportSources).toHaveLength(outcome.proposals.sources.length);
  });
});

// ─── readParcelAssessor reader ────────────────────────────────────────────────

describe('readParcelAssessor', () => {
  it('reads and verifies a published artifact', async () => {
    const taskId = 'pa-reader';
    const ws = buildWorkspace(taskId);
    const locationPath = await runLocation(ws, taskId);
    const outcome = await lookupParcelAssessor(ws, taskId, {
      resolver: fixtureAssessorResolver('found'),
      locationPath,
      ...CLOCK,
    });
    const read = readParcelAssessor(ws, taskId, outcome.relativePath);
    expect(read.taskId).toBe(taskId);
    expect(read.result.kind).toBe('found');
  });

  it('throws on task mismatch', async () => {
    const taskId = 'pa-reader-mismatch';
    const ws = buildWorkspace(taskId);
    const locationPath = await runLocation(ws, taskId);
    const outcome = await lookupParcelAssessor(ws, taskId, {
      resolver: fixtureAssessorResolver('found'),
      locationPath,
      ...CLOCK,
    });
    expect(() => readParcelAssessor(ws, 'wrong-task-id', outcome.relativePath)).toThrow(
      /invalid stakeholder workspace or task mismatch/,
    );
  });

  it('throws on invalid artifact path', async () => {
    const taskId = 'pa-reader-path';
    const ws = buildWorkspace(taskId);
    const locationPath = await runLocation(ws, taskId);
    await lookupParcelAssessor(ws, taskId, {
      resolver: fixtureAssessorResolver('found'),
      locationPath,
      ...CLOCK,
    });
    expect(() =>
      readParcelAssessor(ws, taskId, 'research/parcel-assessor/not-a-valid-name.json'),
    ).toThrow();
  });
});

// ─── Options validation ───────────────────────────────────────────────────────

describe('lookupParcelAssessor — options validation', () => {
  it('throws when retrievedOn is missing', async () => {
    const taskId = 'pa-no-retrieved';
    const ws = buildWorkspace(taskId);
    const locationPath = await runLocation(ws, taskId);
    await expect(
      lookupParcelAssessor(ws, taskId, {
        resolver: fixtureAssessorResolver('found'),
        locationPath,
        retrievedOn: '' as never,
      }),
    ).rejects.toThrow(/retrievedOn/);
  });
});

// ─── Conflict value normalization ─────────────────────────────────────────────

describe('lookupParcelAssessor — conflict value normalization', () => {
  function twoSourceResolver(fieldId: string, valueA: string, valueB: string): AssessorResolver {
    return {
      name: 'two-source-norm-resolver',
      version: '1',
      resolve: async (_q) => ({
        kind: 'found',
        sources: [
          {
            citation: 'Source A (fictional)',
            publisher: 'Source A',
            outputSource: {
              sourceType: 'county-assessor',
              title: 'Source A',
              locator: 'fixture://norm/a',
              primary: true,
            },
          },
          {
            citation: 'Source B (fictional)',
            publisher: 'Source B',
            outputSource: {
              sourceType: 'county-assessor',
              title: 'Source B',
              locator: 'fixture://norm/b',
              primary: false,
            },
          },
        ],
        fields: {
          'parcel.assessor_id': [{ value: 'APN-0123-456-789', sourceIndex: 0 }],
          [fieldId]: [
            { value: valueA, sourceIndex: 0 },
            { value: valueB, sourceIndex: 1 },
          ],
        },
      }),
    };
  }

  it('number field: "2.30" vs "2.3" — numerically equal, no ConflictRecord', async () => {
    const taskId = 'pa-norm-num-equal';
    const ws = buildWorkspace(taskId);
    const locationPath = await runLocation(ws, taskId);
    const outcome = await lookupParcelAssessor(ws, taskId, {
      resolver: twoSourceResolver('assessment.land_value', '2.30', '2.3'),
      locationPath,
      ...CLOCK,
    });
    const conflict = outcome.proposals.conflicts.find(
      (c) => c.subjectId === 'assessment.land_value',
    );
    expect(conflict).toBeUndefined();
  });

  it('number field: "2.0" vs "3.0" — different, ConflictRecord written', async () => {
    const taskId = 'pa-norm-num-diff';
    const ws = buildWorkspace(taskId);
    const locationPath = await runLocation(ws, taskId);
    const outcome = await lookupParcelAssessor(ws, taskId, {
      resolver: twoSourceResolver('assessment.land_value', '2.0', '3.0'),
      locationPath,
      ...CLOCK,
    });
    const conflict = outcome.proposals.conflicts.find(
      (c) => c.subjectId === 'assessment.land_value',
    );
    expect(conflict).toBeDefined();
  });

  it('text field: "Smith" vs "SMITH " — case-insensitive trimmed equal, no ConflictRecord', async () => {
    const taskId = 'pa-norm-text-equal';
    const ws = buildWorkspace(taskId);
    const locationPath = await runLocation(ws, taskId);
    const outcome = await lookupParcelAssessor(ws, taskId, {
      resolver: twoSourceResolver('ownership.vesting_owner', 'Smith', 'SMITH '),
      locationPath,
      ...CLOCK,
    });
    const conflict = outcome.proposals.conflicts.find(
      (c) => c.subjectId === 'ownership.vesting_owner',
    );
    expect(conflict).toBeUndefined();
  });

  it('text field: "Smith" vs "Jones" — different, ConflictRecord written', async () => {
    const taskId = 'pa-norm-text-diff';
    const ws = buildWorkspace(taskId);
    const locationPath = await runLocation(ws, taskId);
    const outcome = await lookupParcelAssessor(ws, taskId, {
      resolver: twoSourceResolver('ownership.vesting_owner', 'Smith', 'Jones'),
      locationPath,
      ...CLOCK,
    });
    const conflict = outcome.proposals.conflicts.find(
      (c) => c.subjectId === 'ownership.vesting_owner',
    );
    expect(conflict).toBeDefined();
  });

  // Code review fix: one APN or jurisdiction spelled two ways is not a conflict.
  async function conflictOn(taskId: string, fieldId: string, a: string, b: string) {
    const ws = buildWorkspace(taskId);
    const locationPath = await runLocation(ws, taskId);
    const outcome = await lookupParcelAssessor(ws, taskId, {
      resolver: twoSourceResolver(fieldId, a, b),
      locationPath,
      ...CLOCK,
    });
    return outcome.proposals.conflicts.find((c) => c.subjectId === fieldId);
  }

  it('parcel.apn: separator style and case are not a conflict', async () => {
    expect(await conflictOn('pa-apn-dots', 'parcel.apn', '0123-456-789', '0123.456.789')).toBe(
      undefined,
    );
    expect(await conflictOn('pa-apn-shift', 'parcel.apn', '0123 456 789', '012-345-6789')).toBe(
      undefined,
    );
  });

  it('parcel.apn: a dropped leading zero or a different digit is still a conflict', async () => {
    expect(await conflictOn('pa-apn-zero', 'parcel.apn', '0123456789', '123456789')).toBeDefined();
    expect(
      await conflictOn('pa-apn-diff', 'parcel.apn', '0123-456-789', '0123-456-788'),
    ).toBeDefined();
  });

  it('parcel.county: "County of Fresno" and "Fresno Co." are not a conflict', async () => {
    expect(
      await conflictOn('pa-county-of', 'parcel.county', 'County of Fresno', 'fresno county, ca'),
    ).toBeUndefined();
    expect(
      await conflictOn('pa-county-co', 'parcel.county', 'Fresno Co.', 'Fresno County'),
    ).toBeUndefined();
    expect(
      await conflictOn('pa-county-diff', 'parcel.county', 'Fresno County', 'Tulare County'),
    ).toBeDefined();
  });

  it('parcel.city: "City of Fresno" equals "Fresno" but not "Fresno County"', async () => {
    expect(
      await conflictOn('pa-city-of', 'parcel.city', 'City of Fresno', 'Fresno'),
    ).toBeUndefined();
    expect(
      await conflictOn('pa-city-county', 'parcel.city', 'Fresno', 'Fresno County'),
    ).toBeDefined();
  });

  it('parcel.city: "City of Example" on the roll matches PB-024\'s "Example"', async () => {
    const taskId = 'pa-city-crosscheck';
    const ws = buildWorkspace(taskId);
    const locationPath = await runLocation(ws, taskId);
    const outcome = await lookupParcelAssessor(ws, taskId, {
      resolver: twoSourceResolver('parcel.city', 'City of Example', 'EXAMPLE'),
      locationPath,
      ...CLOCK,
    });
    expect(outcome.result.kind).toBe('found');
    if (outcome.result.kind !== 'found') return;
    expect(outcome.result.conflicts.filter((c) => c.fieldId === 'parcel.city')).toEqual([]);
  });
});

// ─── Review-fix regressions (RishiSujit review on #39) ───────────────────────

describe('lookupParcelAssessor — review-fix regressions', () => {
  it('proposes only requested fields, so a partial task stores cleanly', async () => {
    // A real assessor returns its whole record; the task asks for two fields
    // (one standard, one PB-024 cross-check field).
    const taskId = 'pa-partial-scope';
    const requested = ['ownership.vesting_owner', 'parcel.city'];
    const ws = buildWorkspace(taskId, {}, [], requested);
    const locationPath = await runLocation(ws, taskId);
    const outcome = await lookupParcelAssessor(ws, taskId, {
      resolver: fixtureAssessorResolver('found'),
      locationPath,
      ...CLOCK,
    });
    expect(outcome.result.kind).toBe('found');
    if (outcome.result.kind !== 'found') return;
    expect(new Set(outcome.proposals.evidence.map((e) => e.subjectId))).toEqual(new Set(requested));
    const notRequested = outcome.result.outOfScope.find((e) => e.fieldId === 'parcel.gross_acres');
    expect(notRequested?.reason).toMatch(/not requested/);
    expect(() => appendEvidence(ws, outcome.proposals)).not.toThrow();
  });

  it('pins recordedAt to retrievedOn, so a re-run re-appends cleanly', async () => {
    const taskId = 'pa-rerun';
    const ws = buildWorkspace(taskId);
    const locationPath = await runLocation(ws, taskId);
    const run = () =>
      lookupParcelAssessor(ws, taskId, {
        resolver: fixtureAssessorResolver('conflict'),
        locationPath,
        ...CLOCK,
      });
    const first = await run();
    const recordedAts = [
      ...first.proposals.evidence.map((e) => e.recordedAt),
      ...first.proposals.conflicts.map((c) => c.recordedAt),
    ];
    expect(new Set(recordedAts)).toEqual(new Set(['2026-10-18']));
    appendEvidence(ws, first.proposals);
    const again = await run();
    expect(again.proposals).toEqual(first.proposals);
    expect(() => appendEvidence(ws, again.proposals)).not.toThrow();
  });

  it('names the source a gross_acres candidate actually cites in the artifact conflict', async () => {
    const taskId = 'pa-acres-source';
    const ws = buildWorkspace(taskId, {}, [
      {
        fieldId: 'parcel.gross_acres',
        status: 'evidenced',
        value: { kind: 'number', value: 0.5 },
        sourceIds: ['prior-source-id'],
        inputFactIds: [],
        candidates: [],
        documentTypes: [],
      },
    ]);
    const locationPath = await runLocation(ws, taskId);
    const base = fixtureAssessorResolver('found');
    const extra = {
      citation: 'Synthetic second assessor extract (fictional)',
      publisher: 'Example County Assessor',
      outputSource: {
        sourceType: 'county-assessor',
        title: 'Second extract (fictional)',
        locator: 'fixture://assessor/example/second',
        primary: false,
      },
    };
    // The only gross_acres candidate cites source 1, not source 0.
    const resolver: AssessorResolver = {
      name: base.name,
      version: base.version,
      async resolve(query: AssessorQuery) {
        const out = (await base.resolve(query)) as {
          sources: unknown[];
          fields: Record<string, unknown>;
        };
        return {
          ...out,
          sources: [...out.sources, extra],
          fields: { ...out.fields, 'parcel.gross_acres': [{ value: '0.25', sourceIndex: 1 }] },
        };
      },
    };
    const outcome = await lookupParcelAssessor(ws, taskId, { resolver, locationPath, ...CLOCK });
    if (outcome.result.kind !== 'found') throw new Error(outcome.result.kind);
    const conflict = outcome.result.conflicts.find((c) => c.fieldId === 'parcel.gross_acres');
    const expected = evidenceRecordId('source', taskId, {
      resolverName: base.name,
      sourceIndex: 1,
      citation: extra.citation,
      retrievedOn: CLOCK.retrievedOn,
    });
    expect(conflict?.sourceIds).toEqual([expected]);
  });
});

describe('review fix: acreage parsing and conflict records', () => {
  function resolverWith(
    fields: Record<string, { value: string; sourceIndex: number }[]>,
  ): AssessorResolver {
    const source = (name: string, primary: boolean) => ({
      citation: `${name} (fictional)`,
      publisher: name,
      outputSource: {
        sourceType: 'county-assessor' as const,
        title: name,
        locator: `fixture://review/${name}`,
        primary,
      },
    });
    return {
      name: 'review-fix-resolver',
      version: '1',
      resolve: async () => ({
        kind: 'found',
        sources: [source('A', true), source('B', false)],
        fields: {
          'parcel.assessor_id': [{ value: 'APN-0123-456-789', sourceIndex: 0 }],
          ...fields,
        },
      }),
    };
  }

  async function run(
    taskId: string,
    fields: Record<string, { value: string; sourceIndex: number }[]>,
  ) {
    const ws = buildWorkspace(taskId);
    const locationPath = await runLocation(ws, taskId);
    return lookupParcelAssessor(ws, taskId, {
      resolver: resolverWith(fields),
      locationPath,
      ...CLOCK,
    });
  }

  const acresOf = (outcome: Awaited<ReturnType<typeof run>>) =>
    outcome.proposals.evidence
      .filter((item) => item.subjectId === 'parcel.gross_acres')
      .map((item) => item.fact.normalizedValue);

  it('reads "21,780 sq ft" as 0.5 acres, not 21', async () => {
    const outcome = await run('pa-review-sqft', {
      'parcel.gross_acres': [{ value: '21,780 sq ft', sourceIndex: 0 }],
    });
    expect(acresOf(outcome)).toEqual([{ numeric: 0.5, unit: 'acre' }]);
  });

  it('reads "1,200" acres as 1200, and leaves unreadable text without a normalized value', async () => {
    const outcome = await run('pa-review-commas', {
      'parcel.gross_acres': [
        { value: '1,200', sourceIndex: 0 },
        { value: 'about 12 acres per deed', sourceIndex: 1 },
      ],
    });
    expect(acresOf(outcome)).toEqual([{ numeric: 1200, unit: 'acre' }, undefined]);
  });

  it('sees "0.5" and "21,780 SF" as the same acreage: no conflict', async () => {
    const outcome = await run('pa-review-same-area', {
      'parcel.gross_acres': [
        { value: '0.5', sourceIndex: 0 },
        { value: '21,780 SF', sourceIndex: 1 },
      ],
    });
    expect(outcome.proposals.conflicts).toEqual([]);
  });

  it('sees "1,200" and "1200" as one number, and "1,200" and "1" as two', async () => {
    const same = await run('pa-review-num-same', {
      'assessment.land_value': [
        { value: '1,200', sourceIndex: 0 },
        { value: '1200', sourceIndex: 1 },
      ],
    });
    expect(same.proposals.conflicts).toEqual([]);
    const different = await run('pa-review-num-diff', {
      'assessment.land_value': [
        { value: '1,200', sourceIndex: 0 },
        { value: '1', sourceIndex: 1 },
      ],
    });
    expect(different.proposals.conflicts.map((c) => c.subjectId)).toEqual([
      'assessment.land_value',
    ]);
  });

  it('does not crash when disputed values are longer than a description can hold', async () => {
    // Each value is within the candidate limit (4096); together they are not.
    const long = (letter: string) => letter.repeat(4_000);
    const outcome = await run('pa-review-long', {
      'assessment.land_value': [
        { value: long('a'), sourceIndex: 0 },
        { value: long('b'), sourceIndex: 1 },
      ],
    });
    const conflict = outcome.proposals.conflicts.find(
      (c) => c.subjectId === 'assessment.land_value',
    );
    expect(conflict?.description.length).toBeLessThanOrEqual(4096);
    expect(conflict?.evidenceIds).toHaveLength(2);
  });

  it('records a repeated row once', async () => {
    const outcome = await run('pa-review-duplicate-row', {
      'assessment.land_value': [
        { value: '100', sourceIndex: 0 },
        { value: '100', sourceIndex: 0 },
        { value: '200', sourceIndex: 1 },
      ],
    });
    const ids = outcome.proposals.evidence
      .filter((e) => e.subjectId === 'assessment.land_value')
      .map((e) => e.evidenceId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(2);
    const conflict = outcome.proposals.conflicts.find(
      (c) => c.subjectId === 'assessment.land_value',
    );
    expect(conflict?.evidenceIds).toHaveLength(2);
    expect(conflict?.description).toMatch(/^2 official sources disagree/u);
  });
});
