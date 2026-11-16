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
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConflictRecord, EvidenceItem, ProposedFact } from '../../src/schemas/evidence.js';
import { appendEvidence, readEvidenceStore } from '../../src/evidence/store.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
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

// ---------------------------------------------------------------------------
// [K4] Live store: old-shape and new-shape records coexist
// ---------------------------------------------------------------------------

const k4Roots: string[] = [];
afterEach(() => {
  for (const dir of k4Roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const K4_TASK_ID = 'schema-compat-task-k4';

function k4Workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'prebreak-schema-compat-'));
  k4Roots.push(dir);
  const request = {
    version: 1,
    taskId: K4_TASK_ID,
    objective: 'Schema compat live-store test only',
    subject: { address: 'Fictional site' },
    projectContext: {},
    requestedFieldIds: ['land_use.base_zoning_code'],
    existingFindings: [],
    documents: [],
  };
  const ws = initializeStakeholderWorkspace(
    request,
    { taskId: K4_TASK_ID, pathBase: 'caller-input-bundle', entries: [], createdAt: '2026-10-14' },
    dir,
  );
  if (!ws.ok) throw new Error(JSON.stringify(ws));
  return ws.workspacePath;
}

describe('[K4] live store — old-shape and new-shape records coexist', () => {
  it('old-shape and new-shape records coexist and hash chain verifies', () => {
    const ws = k4Workspace();

    // Batch 1: old-shape EvidenceItem — no assumptions / calculationVersion.
    // This is the same content as FIXTURE_EVIDENCE_ITEM, so its stored hash
    // must equal EVIDENCE_ITEM_HASH_PIN.
    appendEvidence(ws, {
      taskId: K4_TASK_ID,
      sources: [
        {
          sourceId: 'map',
          citation: 'Synthetic zoning map',
          publisher: 'Synthetic City',
          authority: 'agency-database',
          retrievedOn: '2026-10-14',
        },
        {
          sourceId: 'lookup',
          citation: 'Synthetic parcel lookup',
          publisher: 'Synthetic City',
          authority: 'agency-database',
          retrievedOn: '2026-10-14',
        },
      ],
      evidence: [
        {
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
            // No assumptions / calculationVersion — old shape
          },
          confidence: 'low',
          confidenceRationale: 'Synthetic fixture only.',
          recordedAt: '2026-10-14',
        },
      ],
    });

    // Batch 2: new-shape EvidenceItem (assumptions + calculationVersion) and
    // old-shape ConflictRecord (no resolution fields — same content as FIXTURE_CONFLICT,
    // so its hash must equal CONFLICT_HASH_PIN).
    appendEvidence(ws, {
      taskId: K4_TASK_ID,
      evidence: [
        {
          evidenceId: 'e-lookup',
          subjectId: 'land_use.base_zoning_code',
          fact: {
            factId: 'f-lookup',
            value: 'MU-2',
            supportingPassage: 'Parcel zoning is MU-2.',
            sourceId: 'lookup',
            claimType: 'calculated-quantity',
            derivation: 'arithmetic-from-cited-inputs',
            assumptions: ['floor rounding applied', 'density in units/acre'],
            calculationVersion: 'pb040-v1',
          },
          confidence: 'medium',
          confidenceRationale: 'New-shape test item.',
          recordedAt: '2026-10-14',
        },
      ],
      conflicts: [
        {
          conflictId: 'zoning-conflict',
          subjectId: 'land_use.base_zoning_code',
          evidenceIds: ['e-map', 'e-lookup'],
          description: 'Two synthetic sources disagree; no winner selected.',
          recordedAt: '2026-10-14',
          // No resolvedBy / resolvedAt — old shape
        },
      ],
    });

    // Batch 3: new-shape ConflictRecord with all four resolution fields.
    appendEvidence(ws, {
      taskId: K4_TASK_ID,
      conflicts: [
        {
          conflictId: 'resolved-conflict',
          subjectId: 'land_use.base_zoning_code',
          evidenceIds: ['e-map', 'e-lookup'],
          description: 'Resolved: primary document supersedes GIS layer.',
          recordedAt: '2026-10-14',
          resolvedBy: 'pb-038-audit-agent',
          decisionBasis: 'County recorder document supersedes GIS layer for parcel identity.',
          resolvedAt: '2026-11-15',
          retainedCandidateIds: ['e-map'],
        },
      ],
    });

    // readEvidenceStore succeeds → the full hash chain (sequence, previousSha256,
    // batchId, content hash per transaction file) all verify without throwing.
    const store = readEvidenceStore(ws, K4_TASK_ID);

    expect(store.evidence).toHaveLength(2);
    expect(store.conflicts).toHaveLength(2);

    // Old-shape evidence item reads back without the new optional fields.
    const oldItem = store.evidence.find((e) => e.evidenceId === 'e-map');
    expect(oldItem).toBeDefined();
    expect(oldItem!.fact.assumptions).toBeUndefined();
    expect(oldItem!.fact.calculationVersion).toBeUndefined();
    // Its canonical hash equals the value pinned from origin/main.
    expect(sha256(canonicalJson(oldItem!))).toBe(EVIDENCE_ITEM_HASH_PIN);

    // New-shape evidence item carries the new fields.
    const newItem = store.evidence.find((e) => e.evidenceId === 'e-lookup');
    expect(newItem).toBeDefined();
    expect(newItem!.fact.assumptions).toEqual(['floor rounding applied', 'density in units/acre']);
    expect(newItem!.fact.calculationVersion).toBe('pb040-v1');

    // Old-shape conflict record reads back without the new optional fields.
    const oldConflict = store.conflicts.find((c) => c.conflictId === 'zoning-conflict');
    expect(oldConflict).toBeDefined();
    expect(oldConflict!.resolvedBy).toBeUndefined();
    expect(oldConflict!.resolvedAt).toBeUndefined();
    // Its canonical hash equals the value pinned from origin/main.
    expect(sha256(canonicalJson(oldConflict!))).toBe(CONFLICT_HASH_PIN);

    // New-shape conflict record carries the resolution fields.
    const newConflict = store.conflicts.find((c) => c.conflictId === 'resolved-conflict');
    expect(newConflict).toBeDefined();
    expect(newConflict!.resolvedBy).toBe('pb-038-audit-agent');
    expect(newConflict!.resolvedAt).toBe('2026-11-15');
    expect(newConflict!.retainedCandidateIds).toEqual(['e-map']);
  });

  it('readEvidenceStore throws on tampered transaction bytes (chain check is live)', () => {
    const ws = k4Workspace();

    // Write one batch so a transaction file exists.
    const saved = appendEvidence(ws, {
      taskId: K4_TASK_ID,
      sources: [
        {
          sourceId: 'map',
          citation: 'Synthetic zoning map',
          publisher: 'Synthetic City',
          authority: 'agency-database',
          retrievedOn: '2026-10-14',
        },
      ],
      evidence: [
        {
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
        },
      ],
    });

    // Overwrite the committed transaction file with arbitrary bytes.
    writeFileSync(join(ws, saved.relativePath), '{}');

    // readEvidenceStore must throw because the file's content hash no
    // longer matches the hash embedded in its filename.
    expect(() => readEvidenceStore(ws, K4_TASK_ID)).toThrow('hash mismatch');
  });
});
