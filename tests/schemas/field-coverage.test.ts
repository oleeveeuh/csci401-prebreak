import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  COVERAGE_STATES,
  FieldCoverage,
  FieldCoverageRecord,
} from '../../src/schemas/field-coverage.js';
import { FINDING_STATUSES } from '../../src/schemas/field-catalog.js';
import { ResolutionStatus } from '../../src/schemas/evidence.js';
import { Finding } from '../../src/schemas/finding.js';

const record = (overrides: Record<string, unknown> = {}) => ({
  fieldId: 'parcel.apn',
  domain: 'parcel',
  valueKind: 'text',
  state: 'pending',
  ...overrides,
});

const coverage = (records: unknown[]) => ({
  coverageVersion: 1,
  taskId: 'task-1',
  catalog: { id: 'prebreak-site-dossier', version: 1 },
  records,
});

describe('FieldCoverageRecord', () => {
  it('accepts every state without a finding status except completed', () => {
    for (const state of COVERAGE_STATES.filter((s) => s !== 'completed')) {
      expect(FieldCoverageRecord.safeParse(record({ state })).success).toBe(true);
    }
  });

  it('requires a finding status on a completed record', () => {
    expect(FieldCoverageRecord.safeParse(record({ state: 'completed' })).success).toBe(false);
    expect(
      FieldCoverageRecord.safeParse(record({ state: 'completed', findingStatus: 'evidenced' }))
        .success,
    ).toBe(true);
  });

  it('rejects a finding status on a record that is not completed', () => {
    for (const state of ['pending', 'assigned', 'attempted', 'remaining']) {
      expect(
        FieldCoverageRecord.safeParse(record({ state, findingStatus: 'not-found' })).success,
      ).toBe(false);
    }
  });

  it('rejects an unknown state, value kind, or finding status', () => {
    expect(FieldCoverageRecord.safeParse(record({ state: 'done' })).success).toBe(false);
    expect(FieldCoverageRecord.safeParse(record({ valueKind: 'blob' })).success).toBe(false);
    expect(
      FieldCoverageRecord.safeParse(record({ state: 'completed', findingStatus: 'pending' }))
        .success,
    ).toBe(false);
  });

  it('notes an existing finding status without completing the field', () => {
    const parsed = FieldCoverageRecord.parse(record({ existingFindingStatus: 'evidenced' }));
    expect(parsed.state).toBe('pending');
    expect(parsed.findingStatus).toBeUndefined();
  });
});

describe('FieldCoverage', () => {
  it('accepts one record per field', () => {
    expect(
      FieldCoverage.safeParse(
        coverage([record(), record({ fieldId: 'title.easements', domain: 'title' })]),
      ).success,
    ).toBe(true);
  });

  it('rejects two records for the same field', () => {
    const result = FieldCoverage.safeParse(coverage([record(), record()]));
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toMatch(/more than one coverage record/);
  });

  it('rejects empty coverage and unknown keys', () => {
    expect(FieldCoverage.safeParse(coverage([])).success).toBe(false);
    expect(FieldCoverage.safeParse({ ...coverage([record()]), extra: 1 }).success).toBe(false);
  });
});

describe('internal coverage states never appear as a finding status', () => {
  it('shares no value with the finding statuses or the internal resolution status', () => {
    for (const state of COVERAGE_STATES) {
      expect(FINDING_STATUSES).not.toContain(state);
      expect(ResolutionStatus.options).not.toContain(state);
    }
  });

  it('is rejected by the Finding schema', () => {
    const output = JSON.parse(readFileSync('examples/sponsor/output.example.json', 'utf8'));
    const notFound = output.dossierPatches
      .flatMap((patch: { facts: Array<{ status: string }> }) => patch.facts)
      .find((fact: { status: string }) => fact.status === 'not-found');
    expect(Finding.safeParse(notFound).success).toBe(true);
    for (const state of COVERAGE_STATES) {
      expect(Finding.safeParse({ ...notFound, status: state }).success).toBe(false);
    }
  });
});
