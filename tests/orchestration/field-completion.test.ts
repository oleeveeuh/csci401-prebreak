import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import {
  checkFieldCoverage,
  finalizeFieldCoverage,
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
