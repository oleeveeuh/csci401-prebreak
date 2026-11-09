import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { calcMaxUnitsRatio, readAssemblageAcres } from '../../src/calculations/acreage.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import { appendEvidence } from '../../src/evidence/store.js';

describe('calcMaxUnitsRatio', () => {
  it('computes floor(acres × numerator / denominator) correctly', () => {
    // Sanger first-slice: 187 acres at 1 unit per 20 acres
    expect(calcMaxUnitsRatio(187, 1, 20)).toBe(9);
    // Integer density: 10 du/acre on 50 acres
    expect(calcMaxUnitsRatio(50, 10, 1)).toBe(500);
    // Zero units
    expect(calcMaxUnitsRatio(0, 5, 1)).toBe(0);
  });

  it('avoids the float-precision trap for 1/20 density on 200 acres', () => {
    // 200 × (1/20) = 10 exactly; integer-order arithmetic must not round down
    expect(calcMaxUnitsRatio(200, 1, 20)).toBe(10);
    // Also verify via calcMaxUnits equivalence: floor(200 * 0.05) === 10
    expect(Math.floor(200 * (1 / 20))).toBe(10);
  });

  it('throws RangeError for negative or zero-denominator inputs', () => {
    expect(() => calcMaxUnitsRatio(-1, 1, 20)).toThrow(RangeError);
    expect(() => calcMaxUnitsRatio(100, -1, 20)).toThrow(RangeError);
    expect(() => calcMaxUnitsRatio(100, 1, 0)).toThrow(RangeError);
    expect(() => calcMaxUnitsRatio(100, 1, -5)).toThrow(RangeError);
  });
});

// ---------------------------------------------------------------------------
// readAssemblageAcres — unit allowlist
// ---------------------------------------------------------------------------

const TASK_ID = 'task-pb040-acreage-unit-test';
const RECORDED_AT = '2026-11-08T00:00:00.000Z';

const roots: string[] = [];
afterEach(() => {
  for (const path of roots.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

function makeWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'prebreak-acreage-unit-test-'));
  roots.push(root);
  const request = {
    version: 1,
    taskId: TASK_ID,
    objective: 'readAssemblageAcres unit-allowlist test',
    subject: { address: '100 Test St, Testville, CA 90000' },
    projectContext: {},
    requestedFieldIds: ['parcel.gross_acres'],
    existingFindings: [],
    documents: [],
  };
  const ws = initializeStakeholderWorkspace(
    request,
    { taskId: TASK_ID, pathBase: 'caller-input-bundle', entries: [], createdAt: RECORDED_AT },
    root,
  );
  if (!ws.ok) throw new Error(JSON.stringify(ws.errors));
  return ws.workspacePath;
}

function seedWithUnit(ws: string, unit: string): void {
  appendEvidence(ws, {
    taskId: TASK_ID,
    sources: [
      {
        sourceId: 'src-acreage-unit-test',
        citation: 'County assessor record APN TEST-001',
        publisher: 'County Assessor',
        authority: 'agency-database',
        retrievedOn: RECORDED_AT,
      },
    ],
    evidence: [
      {
        evidenceId: 'ev-acreage-unit-test',
        subjectId: 'parcel.gross_acres',
        fact: {
          factId: 'fact-acreage-unit-test',
          value: '5',
          normalizedValue: { numeric: 5, unit },
          supportingPassage: `Gross acres: 5 ${unit}`,
          sourceId: 'src-acreage-unit-test',
          claimType: 'measured-quantity',
          derivation: 'source-extracted-value',
        },
        confidence: 'high',
        confidenceRationale: 'Direct assessor record.',
        recordedAt: RECORDED_AT,
      },
    ],
  });
}

function seedWithoutNormalizedValue(ws: string): void {
  appendEvidence(ws, {
    taskId: TASK_ID,
    sources: [
      {
        sourceId: 'src-no-unit',
        citation: 'County assessor record APN TEST-002',
        publisher: 'County Assessor',
        authority: 'agency-database',
        retrievedOn: RECORDED_AT,
      },
    ],
    evidence: [
      {
        evidenceId: 'ev-no-unit',
        subjectId: 'parcel.gross_acres',
        fact: {
          factId: 'fact-no-unit',
          value: '5',
          supportingPassage: 'Gross acres from assessor: 5',
          sourceId: 'src-no-unit',
          claimType: 'measured-quantity',
          derivation: 'source-extracted-value',
        },
        confidence: 'high',
        confidenceRationale: 'Direct assessor record.',
        recordedAt: RECORDED_AT,
      },
    ],
  });
}

describe("readAssemblageAcres unit allowlist — PB-026 / sanger evidence uses 'acre'", () => {
  it("accepts unit 'acre' (PB-026 / sanger-resolvers.ts stores this unit)", () => {
    const ws = makeWorkspace();
    seedWithUnit(ws, 'acre');
    const result = readAssemblageAcres(ws, TASK_ID);
    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok') return;
    expect(result.totalAcres).toBe(5);
  });

  it("accepts unit 'acres'", () => {
    const ws = makeWorkspace();
    seedWithUnit(ws, 'acres');
    const result = readAssemblageAcres(ws, TASK_ID);
    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok') return;
    expect(result.totalAcres).toBe(5);
  });

  it("returns indeterminate('missing-value') when normalizedValue is absent", () => {
    // Before the PB-025 fix, parcel-assessor.ts never set normalizedValue.
    // This test documents the behaviour that the fix eliminates; it also acts
    // as a regression guard: if a caller omits normalizedValue the function
    // must still return missing-value rather than silently skipping the item.
    const ws = makeWorkspace();
    seedWithoutNormalizedValue(ws);
    expect(readAssemblageAcres(ws, TASK_ID)).toEqual({
      kind: 'indeterminate',
      reason: 'missing-value',
    });
  });

  it("returns indeterminate('incompatible-unit') for unit 'sqft'", () => {
    const ws = makeWorkspace();
    seedWithUnit(ws, 'sqft');
    expect(readAssemblageAcres(ws, TASK_ID)).toEqual({
      kind: 'indeterminate',
      reason: 'incompatible-unit',
    });
  });
});

// ---------------------------------------------------------------------------
// readAssemblageAcres — both PB-025 (assessor) and PB-026 (GIS) present
// ---------------------------------------------------------------------------

describe('readAssemblageAcres — both assessor and GIS items present for the same parcel', () => {
  it('agreeing stages: returns ok with totalAcres counted once, not doubled', () => {
    // PB-025 fix: assessor now sets normalizedValue {numeric:5, unit:'acres'}.
    // PB-026 / sanger sets normalizedValue {numeric:5, unit:'acre'}.
    // Both have fact.value '5', so dedup-by-value collapses them to one item.
    const ws = makeWorkspace();
    appendEvidence(ws, {
      taskId: TASK_ID,
      sources: [
        {
          sourceId: 'src-assessor-agree',
          citation: 'County Assessor APN 001',
          publisher: 'County Assessor',
          authority: 'agency-database',
          retrievedOn: RECORDED_AT,
        },
      ],
      evidence: [
        {
          evidenceId: 'ev-assessor-agree',
          subjectId: 'parcel.gross_acres',
          fact: {
            factId: 'fact-assessor-agree',
            value: '5',
            normalizedValue: { numeric: 5, unit: 'acres' },
            supportingPassage: 'Assessor gross acres: 5',
            sourceId: 'src-assessor-agree',
            claimType: 'measured-quantity',
            derivation: 'source-extracted-value',
          },
          confidence: 'medium',
          confidenceRationale: 'Assessor record',
          recordedAt: RECORDED_AT,
        },
      ],
    });
    appendEvidence(ws, {
      taskId: TASK_ID,
      sources: [
        {
          sourceId: 'src-gis-agree',
          citation: 'County GIS layer',
          publisher: 'County GIS',
          authority: 'agency-database',
          retrievedOn: RECORDED_AT,
        },
      ],
      evidence: [
        {
          evidenceId: 'ev-gis-agree',
          subjectId: 'parcel.gross_acres',
          fact: {
            factId: 'fact-gis-agree',
            value: '5',
            normalizedValue: { numeric: 5, unit: 'acre' },
            supportingPassage: 'GIS gross acres: 5',
            sourceId: 'src-gis-agree',
            claimType: 'measured-quantity',
            derivation: 'source-extracted-value',
          },
          confidence: 'high',
          confidenceRationale: 'GIS layer',
          recordedAt: RECORDED_AT,
        },
      ],
    });
    const result = readAssemblageAcres(ws, TASK_ID);
    expect(result).toMatchObject({ kind: 'ok', totalAcres: 5 });
  });

  it('disagreeing stages: returns indeterminate when a ConflictRecord is present', () => {
    // The evidence store never auto-creates ConflictRecords; the ingestion
    // pipeline must create them explicitly when two stages disagree.
    // This test simulates that by seeding an explicit ConflictRecord.
    const ws = makeWorkspace();
    // Seed assessor item first (no conflict yet — GIS item doesn't exist yet).
    appendEvidence(ws, {
      taskId: TASK_ID,
      sources: [
        {
          sourceId: 'src-assessor-dis',
          citation: 'County Assessor APN 002',
          publisher: 'County Assessor',
          authority: 'agency-database',
          retrievedOn: RECORDED_AT,
        },
      ],
      evidence: [
        {
          evidenceId: 'ev-assessor-dis',
          subjectId: 'parcel.gross_acres',
          fact: {
            factId: 'fact-assessor-dis',
            value: '5',
            normalizedValue: { numeric: 5, unit: 'acres' },
            supportingPassage: 'Assessor gross acres: 5',
            sourceId: 'src-assessor-dis',
            claimType: 'measured-quantity',
            derivation: 'source-extracted-value',
          },
          confidence: 'medium',
          confidenceRationale: 'Assessor record',
          recordedAt: RECORDED_AT,
        },
      ],
    });
    // Seed GIS item + ConflictRecord together: the store validates that all
    // evidenceIds in a ConflictRecord exist in the merged state, so the
    // ConflictRecord must be committed in the same batch as the last missing
    // evidence item (ev-gis-dis). ev-assessor-dis is already in the store.
    appendEvidence(ws, {
      taskId: TASK_ID,
      sources: [
        {
          sourceId: 'src-gis-dis',
          citation: 'County GIS layer',
          publisher: 'County GIS',
          authority: 'agency-database',
          retrievedOn: RECORDED_AT,
        },
      ],
      evidence: [
        {
          evidenceId: 'ev-gis-dis',
          subjectId: 'parcel.gross_acres',
          fact: {
            factId: 'fact-gis-dis',
            value: '5.2',
            normalizedValue: { numeric: 5.2, unit: 'acre' },
            supportingPassage: 'GIS gross acres: 5.2',
            sourceId: 'src-gis-dis',
            claimType: 'measured-quantity',
            derivation: 'source-extracted-value',
          },
          confidence: 'high',
          confidenceRationale: 'GIS layer',
          recordedAt: RECORDED_AT,
        },
      ],
      conflicts: [
        {
          conflictId: 'conflict-dis-001',
          subjectId: 'parcel.gross_acres',
          evidenceIds: ['ev-assessor-dis', 'ev-gis-dis'],
          description: 'Assessor reports 5 acres; GIS reports 5.2 acres.',
          recordedAt: RECORDED_AT,
        },
      ],
    });
    expect(readAssemblageAcres(ws, TASK_ID)).toEqual({
      kind: 'indeterminate',
      reason: 'conflicting-acres',
    });
  });

  it('assessor-only after PB-025 fix: returns ok without requiring GIS layer', () => {
    // Before PB-025 fix this would return missing-value; after the fix
    // parcel-assessor.ts sets normalizedValue {unit:'acres'} so it works alone.
    const ws = makeWorkspace();
    seedWithUnit(ws, 'acres');
    expect(readAssemblageAcres(ws, TASK_ID)).toMatchObject({ kind: 'ok', totalAcres: 5 });
  });
});
