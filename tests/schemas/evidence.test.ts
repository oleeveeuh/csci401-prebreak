/**
 * Schema-level tests for evidence.ts additions:
 *   - assumptions / calculationVersion on ProposedFact
 *   - resolution fields on ConflictRecord (resolvedBy, decisionBasis,
 *     resolvedAt, retainedCandidateIds) with the cross-field refinement
 *
 * Hash stability: pinning canonical hashes of records that existed before this
 * schema change proves that adding optional fields does not alter the content
 * of previously written records.  canonicalJson omits undefined fields; Zod
 * optional fields with no value are absent from parse output; therefore the
 * hash of an old-shape record is unchanged after re-parsing through the new
 * schema.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ConflictRecord, EvidenceItem, ProposedFact } from '../../src/schemas/evidence.js';
import { canonicalJson } from '../../src/orchestration/task-artifacts.js';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

// ---------------------------------------------------------------------------
// Hash pin: conflict record
// ---------------------------------------------------------------------------

const FIXTURE_CONFLICT = {
  conflictId: 'zoning-conflict',
  subjectId: 'land_use.base_zoning_code',
  evidenceIds: ['e-map', 'e-lookup'],
  description: 'Two synthetic sources disagree; no winner selected.',
  recordedAt: '2026-10-14',
};

const CONFLICT_HASH_PIN = 'd149625222c02e444d46d8fccf970ae0eba3f4f8ad9049fe0f831c3b6bdd9cd7';

// ---------------------------------------------------------------------------
// Hash pin: evidence item
// ---------------------------------------------------------------------------

const FIXTURE_EVIDENCE_ITEM = {
  evidenceId: 'e-map',
  subjectId: 'land_use.base_zoning_code',
  fact: {
    factId: 'f-map',
    value: 'R-4',
    supportingPassage: 'Synthetic parcel zoning is R-4.',
    supportingLocator: 'page 1',
    sourceId: 'map',
    claimType: 'assertion',
    derivation: 'source-extracted-value',
  },
  confidence: 'low',
  confidenceRationale: 'Synthetic fixture only.',
  recordedAt: '2026-10-14',
};

const EVIDENCE_ITEM_HASH_PIN = '269e5e5a09315b5fe153b5eb0fa7e2a945b104f279908f7ee25d839ebd95acbb';

// ---------------------------------------------------------------------------
// [K1] Hash stability — existing records
// ---------------------------------------------------------------------------

describe('[K1] hash stability — existing records unchanged by schema additions', () => {
  it('ConflictRecord without new fields has the pinned canonical hash', () => {
    expect(sha256(canonicalJson(FIXTURE_CONFLICT))).toBe(CONFLICT_HASH_PIN);
  });

  it('EvidenceItem without new fields has the pinned canonical hash', () => {
    expect(sha256(canonicalJson(FIXTURE_EVIDENCE_ITEM))).toBe(EVIDENCE_ITEM_HASH_PIN);
  });

  it('ConflictRecord re-parsed through new schema still has the pinned canonical hash', () => {
    const parsed = ConflictRecord.parse(FIXTURE_CONFLICT);
    expect(sha256(canonicalJson(parsed))).toBe(CONFLICT_HASH_PIN);
  });

  it('EvidenceItem re-parsed through new schema still has the pinned canonical hash', () => {
    const parsed = EvidenceItem.parse(FIXTURE_EVIDENCE_ITEM);
    expect(sha256(canonicalJson(parsed))).toBe(EVIDENCE_ITEM_HASH_PIN);
  });
});

// ---------------------------------------------------------------------------
// [K2] ConflictRecord — new resolution fields
// ---------------------------------------------------------------------------

describe('[K2] ConflictRecord — resolution fields', () => {
  it('validates with all four new resolution fields present', () => {
    const result = ConflictRecord.safeParse({
      ...FIXTURE_CONFLICT,
      resolvedBy: 'pb-038-audit-agent',
      decisionBasis: 'Agency database value superseded by recorded primary document.',
      resolvedAt: '2026-11-11',
      retainedCandidateIds: ['e-map'],
    });
    expect(result.success).toBe(true);
  });

  it('validates when no resolution fields are present (backward-compatible)', () => {
    expect(ConflictRecord.safeParse(FIXTURE_CONFLICT).success).toBe(true);
  });

  it('validates resolvedBy and decisionBasis without resolvedAt', () => {
    const result = ConflictRecord.safeParse({
      ...FIXTURE_CONFLICT,
      resolvedBy: 'rule-engine',
      decisionBasis: 'Tie-break by authority level.',
    });
    expect(result.success).toBe(true);
  });

  it('rejects resolvedAt without resolvedBy', () => {
    const result = ConflictRecord.safeParse({
      ...FIXTURE_CONFLICT,
      resolvedAt: '2026-11-11',
      decisionBasis: 'Some basis.',
    });
    expect(result.success).toBe(false);
  });

  it('rejects resolvedAt without decisionBasis', () => {
    const result = ConflictRecord.safeParse({
      ...FIXTURE_CONFLICT,
      resolvedAt: '2026-11-11',
      resolvedBy: 'rule-engine',
    });
    expect(result.success).toBe(false);
  });

  it('rejects retainedCandidateIds as an empty array', () => {
    const result = ConflictRecord.safeParse({
      ...FIXTURE_CONFLICT,
      retainedCandidateIds: [],
    });
    expect(result.success).toBe(false);
  });

  it('resolved record has a different canonical hash than unresolved', () => {
    const unresolved = ConflictRecord.parse(FIXTURE_CONFLICT);
    const resolved = ConflictRecord.parse({
      ...FIXTURE_CONFLICT,
      resolvedBy: 'pb-038-audit-agent',
      decisionBasis: 'Agency database value superseded.',
      resolvedAt: '2026-11-11',
      retainedCandidateIds: ['e-map'],
    });
    expect(sha256(canonicalJson(resolved))).not.toBe(sha256(canonicalJson(unresolved)));
  });
});

// ---------------------------------------------------------------------------
// [K3] ProposedFact — assumptions and calculationVersion
// ---------------------------------------------------------------------------

describe('[K3] ProposedFact — assumptions and calculationVersion', () => {
  const BASE_FACT = {
    factId: 'f-test',
    value: '5',
    supportingPassage: 'Some passage.',
    sourceId: 'src-1',
    claimType: 'calculated-quantity',
    derivation: 'arithmetic-from-cited-inputs',
  };

  it('validates with assumptions and calculationVersion', () => {
    const result = ProposedFact.safeParse({
      ...BASE_FACT,
      assumptions: ['floor rounding applied', 'density in units/acre'],
      calculationVersion: 'pb040-v1',
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.assumptions).toEqual(['floor rounding applied', 'density in units/acre']);
    expect(result.data.calculationVersion).toBe('pb040-v1');
  });

  it('validates without assumptions or calculationVersion (backward-compatible)', () => {
    expect(ProposedFact.safeParse(BASE_FACT).success).toBe(true);
  });

  it('fact with assumptions has a different canonical hash than fact without', () => {
    const without = ProposedFact.parse(BASE_FACT);
    const withAssumptions = ProposedFact.parse({
      ...BASE_FACT,
      assumptions: ['floor rounding applied'],
      calculationVersion: 'pb040-v1',
    });
    expect(sha256(canonicalJson(withAssumptions))).not.toBe(sha256(canonicalJson(without)));
  });

  it('rejects an empty string in assumptions array', () => {
    const result = ProposedFact.safeParse({
      ...BASE_FACT,
      assumptions: [''],
    });
    expect(result.success).toBe(false);
  });
});
