import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import {
  checkFieldCoverage,
  finalizeFieldCoverage,
  readDensityFromEvidence,
  deriveAssemblageMaxUnits,
} from '../../src/orchestration/field-completion.js';
import {
  createFieldCoverage,
  initializeFieldCoverage,
  readFieldCoverage,
  reopenFields,
  saveFieldCoverage,
  transitionField,
} from '../../src/orchestration/field-coverage.js';
import { buildDocumentManifestFromDocuments } from '../../src/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import { appendEvidence, readEvidenceStore } from '../../src/evidence/store.js';
import { readAssemblageAcres, ACREAGE_CALC_VERSION } from '../../src/calculations/acreage.js';
import { saveResearchResult } from '../../src/output/research-result.js';
import type { FieldCoverage } from '../../src/schemas/field-coverage.js';
import { fieldCatalog, getField } from '../../src/schemas/field-catalog.js';
import { FieldCoverage as FieldCoverageSchema } from '../../src/schemas/field-coverage.js';
import { ResearchRequest } from '../../src/schemas/research-request.js';
import { readFileSync } from 'node:fs';

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));
const sponsorRequest = () => ResearchRequest.parse(readJson('examples/sponsor/input.example.json'));

/** Build a small FieldCoverage for two catalog fields. */
function twoFieldCoverage(
  entries: Array<{ fieldId: string; state: 'completed' | 'remaining'; findingStatus?: string }>,
): FieldCoverage {
  return FieldCoverageSchema.parse({
    coverageVersion: 1,
    taskId: 'task-pb040-test',
    catalog: { id: fieldCatalog.id, version: fieldCatalog.version },
    records: entries.map(({ fieldId, state, findingStatus }) => {
      const field = getField(fieldId)!;
      return {
        fieldId,
        domain: field.domain,
        valueKind: field.valueKind,
        state,
        ...(findingStatus !== undefined ? { findingStatus } : {}),
      };
    }),
  });
}

describe('checkFieldCoverage', () => {
  it('returns ok:true when all fields are completed', () => {
    const coverage = twoFieldCoverage([
      { fieldId: 'parcel.apn', state: 'completed', findingStatus: 'evidenced' },
      { fieldId: 'parcel.gross_acres', state: 'completed', findingStatus: 'not-found' },
    ]);
    const result = checkFieldCoverage(coverage, ['parcel.apn', 'parcel.gross_acres']);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.attemptedFieldIds).toEqual(['parcel.apn', 'parcel.gross_acres']);
    expect(result.remainingFieldIds).toEqual([]);
  });

  it('returns ok:true with correct split for a mix of completed and remaining', () => {
    const coverage = twoFieldCoverage([
      { fieldId: 'parcel.apn', state: 'completed', findingStatus: 'evidenced' },
      { fieldId: 'parcel.gross_acres', state: 'remaining' },
    ]);
    const result = checkFieldCoverage(coverage, ['parcel.apn', 'parcel.gross_acres']);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.attemptedFieldIds).toEqual(['parcel.apn']);
    expect(result.remainingFieldIds).toEqual(['parcel.gross_acres']);
  });

  it('returns ok:false when a field is in pending state', () => {
    let coverage = createFieldCoverage(sponsorRequest());
    // Complete the first field; leave rest pending.
    const firstId = coverage.records[0]!.fieldId;
    coverage = transitionField(coverage, firstId, 'assigned');
    coverage = transitionField(coverage, firstId, 'attempted');
    coverage = transitionField(coverage, firstId, 'completed', 'evidenced');

    const result = checkFieldCoverage(coverage, sponsorRequest().requestedFieldIds);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const pendingFields = coverage.records.filter((r) => r.state === 'pending');
    expect(pendingFields.length).toBeGreaterThan(0);
    expect(result.violations.length).toBe(pendingFields.length);
    expect(result.violations[0]).toMatch(/is pending/);
  });

  it('returns ok:false when a field is in assigned state', () => {
    let coverage = createFieldCoverage(sponsorRequest());
    const firstId = coverage.records[0]!.fieldId;
    coverage = transitionField(coverage, firstId, 'assigned');
    // Mark all others remaining so only firstId is non-terminal.
    coverage = {
      ...coverage,
      records: coverage.records.map((r) =>
        r.state === 'pending' ? { ...r, state: 'remaining' as const } : r,
      ),
    };

    const result = checkFieldCoverage(coverage, sponsorRequest().requestedFieldIds);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]).toMatch(new RegExp(`${firstId}.*is assigned`));
  });

  it('returns ok:false when a field is in attempted state', () => {
    let coverage = createFieldCoverage(sponsorRequest());
    const firstId = coverage.records[0]!.fieldId;
    coverage = transitionField(coverage, firstId, 'assigned');
    coverage = transitionField(coverage, firstId, 'attempted');
    // Mark all others remaining.
    coverage = {
      ...coverage,
      records: coverage.records.map((r) =>
        r.state === 'pending' ? { ...r, state: 'remaining' as const } : r,
      ),
    };

    const result = checkFieldCoverage(coverage, sponsorRequest().requestedFieldIds);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]).toMatch(new RegExp(`${firstId}.*is attempted`));
  });

  it('schema prevents duplicate fieldIds from reaching checkFieldCoverage', () => {
    // FieldCoverage.superRefine rejects duplicates at parse time, so a coverage
    // object with duplicates can never be passed to checkFieldCoverage.
    const field = getField('parcel.apn')!;
    expect(() =>
      FieldCoverageSchema.parse({
        coverageVersion: 1,
        taskId: 'task-pb040-test',
        catalog: { id: fieldCatalog.id, version: fieldCatalog.version },
        records: [
          {
            fieldId: 'parcel.apn',
            domain: field.domain,
            valueKind: field.valueKind,
            state: 'remaining',
          },
          {
            fieldId: 'parcel.apn',
            domain: field.domain,
            valueKind: field.valueKind,
            state: 'remaining',
          },
        ],
      }),
    ).toThrow();
  });

  it('schema prevents a completed field from carrying no findingStatus', () => {
    const field = getField('parcel.apn')!;
    expect(() =>
      FieldCoverageSchema.parse({
        coverageVersion: 1,
        taskId: 'task-pb040-test',
        catalog: { id: fieldCatalog.id, version: fieldCatalog.version },
        records: [
          {
            fieldId: 'parcel.apn',
            domain: field.domain,
            valueKind: field.valueKind,
            state: 'completed',
          },
        ],
      }),
    ).toThrow();
  });

  it('attemptedFieldIds and remainingFieldIds are always disjoint', () => {
    const coverage = twoFieldCoverage([
      { fieldId: 'parcel.apn', state: 'completed', findingStatus: 'evidenced' },
      { fieldId: 'parcel.gross_acres', state: 'remaining' },
    ]);
    const result = checkFieldCoverage(coverage, ['parcel.apn', 'parcel.gross_acres']);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const attempted = new Set(result.attemptedFieldIds);
    for (const id of result.remainingFieldIds) {
      expect(attempted.has(id)).toBe(false);
    }
  });

  it('returns ok:false when coverage contains a fieldId not in requestedFieldIds', () => {
    const coverage = twoFieldCoverage([
      { fieldId: 'parcel.apn', state: 'completed', findingStatus: 'evidenced' },
      { fieldId: 'parcel.gross_acres', state: 'remaining' },
    ]);
    // Provide a requestedFieldIds that omits parcel.gross_acres.
    const result = checkFieldCoverage(coverage, ['parcel.apn']);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]).toMatch(/parcel\.gross_acres.*not in requestedFieldIds/);
  });

  it('collects all violations in a single pass, not just the first', () => {
    let coverage = createFieldCoverage(sponsorRequest());
    // Complete the first field; mark all others remaining.
    const firstId = coverage.records[0]!.fieldId;
    coverage = transitionField(coverage, firstId, 'assigned');
    coverage = transitionField(coverage, firstId, 'attempted');
    coverage = transitionField(coverage, firstId, 'completed', 'evidenced');
    coverage = {
      ...coverage,
      records: coverage.records.map((r) =>
        r.state === 'pending' ? { ...r, state: 'remaining' as const } : r,
      ),
    };

    // requestedFieldIds omits the last field — it IS in coverage, so a violation.
    const requested = sponsorRequest().requestedFieldIds.slice(0, -1);
    const result = checkFieldCoverage(coverage, requested);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.violations.length).toBeGreaterThanOrEqual(1);
    expect(result.violations.some((v) => v.includes('not in requestedFieldIds'))).toBe(true);
  });
});

describe('finalizeFieldCoverage', () => {
  const roots: string[] = [];
  const newRoot = () => {
    const path = mkdtempSync(join(tmpdir(), 'prebreak-completion-test-'));
    roots.push(path);
    return path;
  };
  afterEach(() => {
    for (const path of roots.splice(0)) {
      const rel = relative(resolve(tmpdir()), resolve(path));
      if (isAbsolute(rel) || !/^prebreak-completion-test-[^\\/]+$/.test(rel)) {
        throw new Error('unsafe test cleanup');
      }
      rmSync(path, { recursive: true, force: true });
    }
  });

  function stakeholderWorkspace(request = sponsorRequest()): string {
    const manifest = buildDocumentManifestFromDocuments(
      {
        taskId: request.taskId,
        documents: request.documents.map(({ id, name, path }) => ({ id, name, path })),
      },
      newRoot(),
    );
    if (!manifest.ok) throw new Error('manifest build failed');
    const workspace = initializeStakeholderWorkspace(request, manifest.manifest, newRoot());
    if (!workspace.ok) throw new Error('workspace initialization failed');
    return workspace.workspacePath;
  }

  it('marks unfinished fields remaining and leaves completed fields unchanged', () => {
    const workspace = stakeholderWorkspace();
    const init = initializeFieldCoverage(workspace);
    expect(init.ok).toBe(true);

    // Advance two fields: complete one, leave another in assigned, rest pending.
    let coverage = readFieldCoverage(workspace);
    const fieldIds = coverage.records.map((r) => r.fieldId);
    const toComplete = fieldIds[0]!;
    const toLeaveAssigned = fieldIds[1]!;

    coverage = transitionField(coverage, toComplete, 'assigned');
    coverage = transitionField(coverage, toComplete, 'attempted');
    coverage = transitionField(coverage, toComplete, 'completed', 'evidenced');
    coverage = transitionField(coverage, toLeaveAssigned, 'assigned');
    // Save the mid-run state.
    saveFieldCoverage(workspace, coverage);

    // Finalize.
    finalizeFieldCoverage(workspace);

    const after = readFieldCoverage(workspace);
    expect(after.records.every((r) => r.state === 'completed' || r.state === 'remaining')).toBe(
      true,
    );
    const completedRecord = after.records.find((r) => r.fieldId === toComplete)!;
    expect(completedRecord.state).toBe('completed');
    expect(completedRecord.findingStatus).toBe('evidenced');
    const assignedRecord = after.records.find((r) => r.fieldId === toLeaveAssigned)!;
    expect(assignedRecord.state).toBe('remaining');
  });

  it('survives a resume: reopenFields (PB-018) → re-work → finalizeFieldCoverage', () => {
    // Import line: reopenFields from '../../src/orchestration/field-coverage.js'
    const workspace = stakeholderWorkspace();
    initializeFieldCoverage(workspace);

    // Run 1: complete the first field, then finalize.
    let coverage = readFieldCoverage(workspace);
    const fieldId = coverage.records[0]!.fieldId;
    coverage = transitionField(coverage, fieldId, 'assigned');
    coverage = transitionField(coverage, fieldId, 'attempted');
    coverage = transitionField(coverage, fieldId, 'completed', 'evidenced');
    saveFieldCoverage(workspace, coverage);
    finalizeFieldCoverage(workspace);

    // Resume: PB-018 reopenFields opens the field for another attempt.
    // Call line: reopenFields(workspace, [fieldId])
    reopenFields(workspace, [fieldId]);

    // The reopened field is now pending. Finalize again → it becomes remaining.
    finalizeFieldCoverage(workspace);

    const after = readFieldCoverage(workspace);
    expect(after.records.every((r) => r.state === 'completed' || r.state === 'remaining')).toBe(
      true,
    );
    const record = after.records.find((r) => r.fieldId === fieldId)!;
    expect(record.state).toBe('remaining');
    expect(record.findingStatus).toBeUndefined();
  });

  it('saveResearchResult throws when completed coverage has no matching patch fact', () => {
    // Import line: saveResearchResult from '../../src/output/research-result.js'
    const workspace = stakeholderWorkspace();
    initializeFieldCoverage(workspace);

    // Complete the first field.
    let coverage = readFieldCoverage(workspace);
    const fieldId = coverage.records[0]!.fieldId;
    coverage = transitionField(coverage, fieldId, 'assigned');
    coverage = transitionField(coverage, fieldId, 'attempted');
    coverage = transitionField(coverage, fieldId, 'completed', 'evidenced');
    saveFieldCoverage(workspace, coverage);
    finalizeFieldCoverage(workspace);

    // checkFieldCoverage is now ok:true — coverage is terminal.
    const finalCoverage = readFieldCoverage(workspace);
    const checkResult = checkFieldCoverage(finalCoverage, sponsorRequest().requestedFieldIds);
    expect(checkResult.ok).toBe(true);

    // Attempting to export with no patch facts is refused: the completed field
    // has no matching finding, which violates the coverage/finding contract.
    // Call line: saveResearchResult(workspace, prepared)
    expect(() =>
      saveResearchResult(workspace, {
        taskId: sponsorRequest().taskId,
        summary: 'Export without matching fact',
        dossierPatches: [],
        supportingPaths: [],
      }),
    ).toThrow('coverage/finding mismatch');
  });
});

// ---------------------------------------------------------------------------
// Part B: evidence-reading and derivation helpers
// ---------------------------------------------------------------------------

const DERIVE_FIELDS = ['parcel.gross_acres', 'standards.max_density', 'standards.max_units'];
const TASK_ID = '22222222-2222-4222-8222-222222222222';
const RECORDED_AT = '2026-11-01';
const PRODUCED_AT = '2026-11-01';

/** Temp dirs created by deriveWorkspace(); cleaned up by the afterEach below. */
const deriveRoots: string[] = [];
afterEach(() => {
  for (const path of deriveRoots.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

/** Build a minimal stakeholder workspace for the derivation tests. */
function deriveWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'prebreak-derive-test-'));
  deriveRoots.push(root);
  const request = {
    version: 1,
    taskId: TASK_ID,
    objective: 'PB-040 derivation test',
    subject: { address: '100 Main Street, Example, CA 90000' },
    projectContext: {},
    requestedFieldIds: DERIVE_FIELDS,
    existingFindings: [],
    documents: [],
  };
  const ws = initializeStakeholderWorkspace(
    request,
    { taskId: TASK_ID, pathBase: 'caller-input-bundle', entries: [], createdAt: PRODUCED_AT },
    root,
  );
  if (!ws.ok) throw new Error(JSON.stringify(ws.errors));
  return ws.workspacePath;
}

/** Seed parcel.gross_acres evidence. One call per parcel. */
function seedParcelAcres(ws: string, acres: number, parcelTag: string): void {
  appendEvidence(ws, {
    taskId: TASK_ID,
    sources: [
      {
        sourceId: `assessor-src-${parcelTag}`,
        citation: `County assessor record APN ${parcelTag}`,
        publisher: 'County Assessor',
        authority: 'agency-database',
        retrievedOn: RECORDED_AT,
      },
    ],
    evidence: [
      {
        evidenceId: `acres-ev-${parcelTag}`,
        subjectId: 'parcel.gross_acres',
        fact: {
          factId: `acres-fact-${parcelTag}`,
          value: String(acres),
          normalizedValue: { numeric: acres, unit: 'acre' },
          supportingPassage: `Gross acres from assessor: ${acres}`,
          sourceId: `assessor-src-${parcelTag}`,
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

/** Seed a parcel.gross_acres item with NO normalizedValue (unparseable). */
function seedParcelAcresNoValue(ws: string, parcelTag: string): void {
  appendEvidence(ws, {
    taskId: TASK_ID,
    sources: [
      {
        sourceId: `assessor-src-${parcelTag}`,
        citation: `County assessor record APN ${parcelTag}`,
        publisher: 'County Assessor',
        authority: 'agency-database',
        retrievedOn: RECORDED_AT,
      },
    ],
    evidence: [
      {
        evidenceId: `acres-ev-${parcelTag}`,
        subjectId: 'parcel.gross_acres',
        fact: {
          factId: `acres-fact-${parcelTag}`,
          value: 'unknown',
          // no normalizedValue
          supportingPassage: 'Assessor record missing numeric area.',
          sourceId: `assessor-src-${parcelTag}`,
          claimType: 'measured-quantity',
          derivation: 'source-extracted-value',
        },
        confidence: 'low',
        confidenceRationale: 'No numeric value extracted.',
        recordedAt: RECORDED_AT,
      },
    ],
  });
}

/** Seed standards.max_density evidence with a given unit string. */
function seedDensity(ws: string, density: number, unit: string): void {
  appendEvidence(ws, {
    taskId: TASK_ID,
    sources: [
      {
        sourceId: 'density-src',
        citation: 'City Municipal Code §4.2.1',
        publisher: 'City of Example',
        authority: 'municipal-code',
        retrievedOn: RECORDED_AT,
      },
    ],
    evidence: [
      {
        evidenceId: 'density-ev',
        subjectId: 'standards.max_density',
        fact: {
          factId: 'density-fact',
          value: String(density),
          normalizedValue: { numeric: density, unit },
          supportingPassage: `Max density: ${density} ${unit}`,
          sourceId: 'density-src',
          claimType: 'regulatory-standard',
          derivation: 'direct-source-quotation',
        },
        confidence: 'high',
        confidenceRationale: 'Direct code quotation.',
        recordedAt: RECORDED_AT,
      },
    ],
  });
}

describe('readAssemblageAcres', () => {
  it('returns ok with evidenceIds and parcelFactIds for corroborating items with same value', () => {
    // Two items for the same parcel (same numeric value) collapse to one entry
    // but all evidenceIds and parcelFactIds must be reported for citation.
    const ws = deriveWorkspace();
    seedParcelAcres(ws, 100, 'p1');
    seedParcelAcres(ws, 100, 'p1-b');

    const result = readAssemblageAcres(ws, TASK_ID);
    expect(result).toMatchObject({ kind: 'ok', totalAcres: 100 });
    if (result.kind !== 'ok') return;
    expect(result.evidenceIds).toHaveLength(2);
    expect(result.parcelFactIds).toHaveLength(2);
  });

  it('returns indeterminate when two items have distinct numeric values (no ConflictRecord)', () => {
    // Without parcel identity in the evidence struct there is no safe way to
    // distinguish two sources disagreeing on one parcel from two distinct parcels.
    // Conservative choice: surface the ambiguity as conflicting-values.
    const ws = deriveWorkspace();
    seedParcelAcres(ws, 100, 'p1');
    seedParcelAcres(ws, 87, 'p2');

    expect(readAssemblageAcres(ws, TASK_ID)).toEqual({
      kind: 'indeterminate',
      reason: 'conflicting-values',
    });
  });

  it('returns indeterminate when no parcel.gross_acres evidence exists', () => {
    const ws = deriveWorkspace();
    const result = readAssemblageAcres(ws, TASK_ID);
    expect(result).toEqual({ kind: 'indeterminate', reason: 'no-parcel-evidence' });
  });

  it('returns indeterminate when a parcel evidence item has a ConflictRecord', () => {
    const ws = deriveWorkspace();
    seedParcelAcres(ws, 100, 'p1');
    appendEvidence(ws, {
      taskId: TASK_ID,
      sources: [
        {
          sourceId: 'alt-assessor-src',
          citation: 'Alternative assessor record',
          publisher: 'County Assessor',
          authority: 'agency-database',
          retrievedOn: RECORDED_AT,
        },
      ],
      evidence: [
        {
          evidenceId: 'acres-ev-p1-alt',
          subjectId: 'parcel.gross_acres',
          fact: {
            factId: 'acres-fact-p1-alt',
            value: '95',
            normalizedValue: { numeric: 95, unit: 'acre' },
            supportingPassage: 'Alt assessor: 95 acres',
            sourceId: 'alt-assessor-src',
            claimType: 'measured-quantity',
            derivation: 'source-extracted-value',
          },
          confidence: 'low',
          confidenceRationale: 'Alternative record differs.',
          recordedAt: RECORDED_AT,
        },
      ],
      conflicts: [
        {
          conflictId: 'acres-conflict',
          subjectId: 'parcel.gross_acres',
          evidenceIds: ['acres-ev-p1', 'acres-ev-p1-alt'],
          description: 'Assessors disagree on parcel area',
          recordedAt: RECORDED_AT,
        },
      ],
    });

    const result = readAssemblageAcres(ws, TASK_ID);
    expect(result).toEqual({ kind: 'indeterminate', reason: 'conflicting-values' });
  });
});

describe('readDensityFromEvidence', () => {
  it('returns ok with density and sourceId when evidence has a recognized unit', () => {
    const ws = deriveWorkspace();
    seedDensity(ws, 5, 'du/acre');

    const result = readDensityFromEvidence(ws, TASK_ID);
    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok') return;
    expect(result.densityUnitsPerAcre).toBe(5);
    expect(result.densitySourceId).toBe('density-src');
  });

  it('returns indeterminate when no standards.max_density evidence exists', () => {
    const ws = deriveWorkspace();
    const result = readDensityFromEvidence(ws, TASK_ID);
    expect(result).toEqual({ kind: 'indeterminate', reason: 'no-evidence' });
  });

  it('returns indeterminate(missing-value) when the only evidence has an incompatible unit', () => {
    // Items with normalizedValue but an unrecognized unit do not qualify; with
    // no qualifying items the function returns missing-value, not incompatible-unit.
    const ws = deriveWorkspace();
    seedDensity(ws, 50000, 'sq ft');

    const result = readDensityFromEvidence(ws, TASK_ID);
    expect(result).toEqual({ kind: 'indeterminate', reason: 'missing-value' });
  });
});

describe('deriveAssemblageMaxUnits', () => {
  const opts = { producedAt: PRODUCED_AT, recordedAt: RECORDED_AT };

  it('returns indeterminate and writes NO evidence or coverage change when parcel acreage is missing', () => {
    const ws = deriveWorkspace();
    initializeFieldCoverage(ws);
    seedDensity(ws, 5, 'du/acre');

    const storeBefore = readEvidenceStore(ws, TASK_ID);
    const coverageBefore = readFieldCoverage(ws);
    const result = deriveAssemblageMaxUnits(ws, TASK_ID, opts);
    const storeAfter = readEvidenceStore(ws, TASK_ID);
    const coverageAfter = readFieldCoverage(ws);

    expect(result.kind).toBe('indeterminate');
    expect(storeAfter.evidence.length).toBe(storeBefore.evidence.length);
    expect(storeAfter.facts.length).toBe(storeBefore.facts.length);
    expect(coverageAfter).toEqual(coverageBefore);
  });

  it('returns indeterminate and writes NO evidence or coverage change when parcel evidence has no normalizedValue', () => {
    const ws = deriveWorkspace();
    initializeFieldCoverage(ws);
    seedParcelAcresNoValue(ws, 'p1');
    seedDensity(ws, 5, 'du/acre');

    const storeBefore = readEvidenceStore(ws, TASK_ID);
    const coverageBefore = readFieldCoverage(ws);
    const result = deriveAssemblageMaxUnits(ws, TASK_ID, opts);
    const storeAfter = readEvidenceStore(ws, TASK_ID);
    const coverageAfter = readFieldCoverage(ws);

    expect(result.kind).toBe('indeterminate');
    expect(storeAfter.evidence.length).toBe(storeBefore.evidence.length);
    expect(storeAfter.facts.length).toBe(storeBefore.facts.length);
    expect(coverageAfter).toEqual(coverageBefore);
  });

  it('returns indeterminate and writes NO evidence or coverage change when parcel acreage is conflicting', () => {
    const ws = deriveWorkspace();
    initializeFieldCoverage(ws);
    seedParcelAcres(ws, 100, 'p1');
    // Add a conflicting second item.
    appendEvidence(ws, {
      taskId: TASK_ID,
      sources: [
        {
          sourceId: 'alt-assessor-src',
          citation: 'Alternative assessor record',
          publisher: 'County Assessor',
          authority: 'agency-database',
          retrievedOn: RECORDED_AT,
        },
      ],
      evidence: [
        {
          evidenceId: 'acres-ev-p1-alt',
          subjectId: 'parcel.gross_acres',
          fact: {
            factId: 'acres-fact-p1-alt',
            value: '95',
            normalizedValue: { numeric: 95, unit: 'acre' },
            supportingPassage: 'Alt assessor: 95 acres',
            sourceId: 'alt-assessor-src',
            claimType: 'measured-quantity',
            derivation: 'source-extracted-value',
          },
          confidence: 'low',
          confidenceRationale: 'Alternative record differs.',
          recordedAt: RECORDED_AT,
        },
      ],
      conflicts: [
        {
          conflictId: 'acres-conflict',
          subjectId: 'parcel.gross_acres',
          evidenceIds: ['acres-ev-p1', 'acres-ev-p1-alt'],
          description: 'Assessors disagree on parcel area',
          recordedAt: RECORDED_AT,
        },
      ],
    });
    seedDensity(ws, 5, 'du/acre');

    const storeBefore = readEvidenceStore(ws, TASK_ID);
    const coverageBefore = readFieldCoverage(ws);
    const result = deriveAssemblageMaxUnits(ws, TASK_ID, opts);
    const storeAfter = readEvidenceStore(ws, TASK_ID);
    const coverageAfter = readFieldCoverage(ws);

    expect(result.kind).toBe('indeterminate');
    expect(storeAfter.evidence.length).toBe(storeBefore.evidence.length);
    expect(storeAfter.facts.length).toBe(storeBefore.facts.length);
    expect(coverageAfter).toEqual(coverageBefore);
  });

  it('returns indeterminate and writes NO evidence or coverage change when density evidence is missing', () => {
    const ws = deriveWorkspace();
    initializeFieldCoverage(ws);
    seedParcelAcres(ws, 187, 'p1');

    const storeBefore = readEvidenceStore(ws, TASK_ID);
    const coverageBefore = readFieldCoverage(ws);
    const result = deriveAssemblageMaxUnits(ws, TASK_ID, opts);
    const storeAfter = readEvidenceStore(ws, TASK_ID);
    const coverageAfter = readFieldCoverage(ws);

    expect(result.kind).toBe('indeterminate');
    expect(storeAfter.evidence.length).toBe(storeBefore.evidence.length);
    expect(storeAfter.facts.length).toBe(storeBefore.facts.length);
    expect(coverageAfter).toEqual(coverageBefore);
  });

  it('returns indeterminate and writes NO evidence or coverage change when density unit is incompatible', () => {
    const ws = deriveWorkspace();
    initializeFieldCoverage(ws);
    seedParcelAcres(ws, 187, 'p1');
    seedDensity(ws, 50000, 'sq ft');

    const storeBefore = readEvidenceStore(ws, TASK_ID);
    const coverageBefore = readFieldCoverage(ws);
    const result = deriveAssemblageMaxUnits(ws, TASK_ID, opts);
    const storeAfter = readEvidenceStore(ws, TASK_ID);
    const coverageAfter = readFieldCoverage(ws);

    expect(result.kind).toBe('indeterminate');
    expect(storeAfter.evidence.length).toBe(storeBefore.evidence.length);
    expect(storeAfter.facts.length).toBe(storeBefore.facts.length);
    expect(coverageAfter).toEqual(coverageBefore);
  });

  it('derives max units, ingests evidence, and cites the density source (not the assessor)', () => {
    const ws = deriveWorkspace();
    seedParcelAcres(ws, 187, 'p1');
    seedDensity(ws, 5, 'du/acre');

    const result = deriveAssemblageMaxUnits(ws, TASK_ID, opts);

    expect(result.kind).toBe('derived');
    if (result.kind !== 'derived') return;
    // 187 acres × 5 du/acre = floor(935) = 935
    expect(result.maxUnits).toBe(935);
    expect(result.totalAcres).toBe(187);
    expect(result.densityUnitsPerAcre).toBe(5);
    expect(result.inputFieldIds).toEqual(['parcel.gross_acres', 'standards.max_density']);

    const store = readEvidenceStore(ws, TASK_ID);
    const derivedItem = store.evidence.find((e) => e.subjectId === 'standards.max_units');
    expect(derivedItem).toBeDefined();
    // Source must be the density standard, not the assessor record.
    expect(derivedItem!.fact.sourceId).toBe('density-src');
    expect(derivedItem!.fact.sourceId).not.toBe('assessor-src-p1');
    expect(derivedItem!.fact.claimType).toBe('calculated-quantity');
    expect(derivedItem!.fact.derivation).toBe('arithmetic-from-cited-inputs');
    // Calculation provenance fields.
    expect(derivedItem!.fact.calculationVersion).toBe(ACREAGE_CALC_VERSION);
    expect(derivedItem!.fact.assumptions).toBeDefined();
    expect(derivedItem!.fact.assumptions!.length).toBeGreaterThan(0);
  });
});
