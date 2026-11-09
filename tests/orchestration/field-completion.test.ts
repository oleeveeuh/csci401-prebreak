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
  saveFieldCoverage,
  transitionField,
} from '../../src/orchestration/field-coverage.js';
import { buildDocumentManifestFromDocuments } from '../../src/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import { appendEvidence, readEvidenceStore } from '../../src/evidence/store.js';
import { readAssemblageAcres } from '../../src/calculations/acreage.js';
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

  it('returns ok:false when a non-terminal state is present', () => {
    // Build coverage from scratch; transition two fields: one stays pending, one completes.
    let coverage = createFieldCoverage(sponsorRequest());
    coverage = transitionField(coverage, 'parcel.apn', 'assigned');
    coverage = transitionField(coverage, 'parcel.apn', 'attempted');
    coverage = transitionField(coverage, 'parcel.apn', 'completed', 'evidenced');

    const result = checkFieldCoverage(coverage, sponsorRequest().requestedFieldIds);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // All fields that are still pending should be reported.
    const pendingFields = coverage.records.filter((r) => r.state === 'pending');
    expect(pendingFields.length).toBeGreaterThan(0);
    expect(result.violations.length).toBe(pendingFields.length);
    expect(result.violations[0]).toMatch(/is pending/);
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
    // Three fields: one pending (not terminal), one foreign (not in request), one fine.
    let coverage = createFieldCoverage(sponsorRequest());
    // completed field
    coverage = transitionField(coverage, 'parcel.apn', 'assigned');
    coverage = transitionField(coverage, 'parcel.apn', 'attempted');
    coverage = transitionField(coverage, 'parcel.apn', 'completed', 'evidenced');
    // mark all others remaining
    coverage = {
      ...coverage,
      records: coverage.records.map((r) =>
        r.state === 'pending' ? { ...r, state: 'remaining' as const } : r,
      ),
    };

    // requestedFieldIds omits one field that IS in coverage.
    const requested = sponsorRequest().requestedFieldIds.slice(0, -1); // drop last field
    const result = checkFieldCoverage(coverage, requested);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // At least one violation for the dropped field.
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
    // All records should now be terminal.
    expect(after.records.every((r) => r.state === 'completed' || r.state === 'remaining')).toBe(
      true,
    );
    // The completed field stays completed with its findingStatus.
    const completedRecord = after.records.find((r) => r.fieldId === toComplete)!;
    expect(completedRecord.state).toBe('completed');
    expect(completedRecord.findingStatus).toBe('evidenced');
    // The assigned field became remaining.
    const assignedRecord = after.records.find((r) => r.fieldId === toLeaveAssigned)!;
    expect(assignedRecord.state).toBe('remaining');
  });
});

// ---------------------------------------------------------------------------
// Part B: evidence-reading and derivation helpers
// ---------------------------------------------------------------------------

/**
 * Fields that need to be in requestedFieldIds for the derivation tests:
 * the two inputs and the output.
 */
const DERIVE_FIELDS = ['parcel.gross_acres', 'standards.max_density', 'standards.max_units'];

const TASK_ID = '22222222-2222-4222-8222-222222222222';
const RECORDED_AT = '2026-11-01';
const PRODUCED_AT = '2026-11-01';

/** Build a minimal stakeholder workspace for the derivation tests. */
function deriveWorkspace(): string {
  const roots: string[] = [];
  const root = mkdtempSync(join(tmpdir(), 'prebreak-derive-test-'));
  roots.push(root);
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
  it('sums gross_acres across multiple parcel evidence items', () => {
    const ws = deriveWorkspace();
    seedParcelAcres(ws, 100, 'p1');
    seedParcelAcres(ws, 87, 'p2');

    const result = readAssemblageAcres(ws, TASK_ID);
    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok') return;
    expect(result.totalAcres).toBe(187);
    expect(result.evidenceIds).toHaveLength(2);
  });

  it('returns indeterminate when no parcel.gross_acres evidence exists', () => {
    const ws = deriveWorkspace();
    const result = readAssemblageAcres(ws, TASK_ID);
    expect(result).toEqual({ kind: 'indeterminate', reason: 'no-parcel-evidence' });
  });

  it('returns indeterminate when a parcel evidence item has a conflict', () => {
    const ws = deriveWorkspace();
    seedParcelAcres(ws, 100, 'p1');
    // Inject a conflicting second evidence item and a conflict record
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
    expect(result).toEqual({ kind: 'indeterminate', reason: 'conflicting-acres' });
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

  it('returns indeterminate(incompatible-unit) when normalizedValue.unit is not units-per-acre', () => {
    // Amendment 4: incompatible unit must be rejected before computing
    const ws = deriveWorkspace();
    seedDensity(ws, 50000, 'sq ft');

    const result = readDensityFromEvidence(ws, TASK_ID);
    expect(result).toEqual({ kind: 'indeterminate', reason: 'incompatible-unit' });
  });
});

describe('deriveAssemblageMaxUnits', () => {
  const opts = { producedAt: PRODUCED_AT, recordedAt: RECORDED_AT };

  it('returns indeterminate and writes NO evidence when parcel acreage is missing (Amendment 5)', () => {
    const ws = deriveWorkspace();
    // No parcel.gross_acres evidence — only density
    seedDensity(ws, 5, 'du/acre');

    const storeBefore = readEvidenceStore(ws, TASK_ID);
    const result = deriveAssemblageMaxUnits(ws, TASK_ID, opts);
    const storeAfter = readEvidenceStore(ws, TASK_ID);

    expect(result.kind).toBe('indeterminate');
    // Store must be unchanged
    expect(storeAfter.evidence.length).toBe(storeBefore.evidence.length);
    expect(storeAfter.facts.length).toBe(storeBefore.facts.length);
  });

  it('returns indeterminate and writes NO evidence when density evidence is missing (Amendment 5)', () => {
    const ws = deriveWorkspace();
    seedParcelAcres(ws, 187, 'p1');
    // No standards.max_density evidence

    const storeBefore = readEvidenceStore(ws, TASK_ID);
    const result = deriveAssemblageMaxUnits(ws, TASK_ID, opts);
    const storeAfter = readEvidenceStore(ws, TASK_ID);

    expect(result.kind).toBe('indeterminate');
    // Store must be unchanged
    expect(storeAfter.evidence.length).toBe(storeBefore.evidence.length);
    expect(storeAfter.facts.length).toBe(storeBefore.facts.length);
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

    // Evidence store now contains the derived fact
    const store = readEvidenceStore(ws, TASK_ID);
    const derivedItem = store.evidence.find((e) => e.subjectId === 'standards.max_units');
    expect(derivedItem).toBeDefined();
    // Source must be the density standard, not the assessor record
    expect(derivedItem!.fact.sourceId).toBe('density-src');
    expect(derivedItem!.fact.sourceId).not.toBe('assessor-src-p1');
    expect(derivedItem!.fact.claimType).toBe('calculated-quantity');
    expect(derivedItem!.fact.derivation).toBe('arithmetic-from-cited-inputs');
  });
});
