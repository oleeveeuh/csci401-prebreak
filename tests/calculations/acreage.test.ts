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
    // PB-025 / parcel-assessor.ts pattern: buildFactAndEvidence (line 364) never
    // sets normalizedValue, so assessor-sourced facts arrive without it.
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
