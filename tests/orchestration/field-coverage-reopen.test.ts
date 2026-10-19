/**
 * PB-018: reopenFields, the explicit reopen step docs/field-coverage.md
 * describes. Kept apart from PB-011's own tests (field-coverage.test.ts),
 * which are unchanged.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import {
  FieldCoverageError,
  initializeFieldCoverage,
  readFieldCoverage,
  reopenFields,
  saveFieldCoverage,
  transitionField,
} from '../../src/orchestration/field-coverage.js';
import { sponsorRequest, stakeholderWorkspace, tempRoots } from '../helpers/lead-fixtures.js';

const { newRoot, cleanupRoots } = tempRoots('prebreak-coverage-reopen-test-');
afterEach(cleanupRoots);

/** A workspace whose first field is completed (evidenced) and second is remaining. */
function finishedCoverage(): string {
  const workspace = stakeholderWorkspace(newRoot);
  if (!initializeFieldCoverage(workspace).ok) throw new Error('coverage init failed');
  const [first, second] = sponsorRequest().requestedFieldIds;
  let coverage = readFieldCoverage(workspace);
  coverage = transitionField(coverage, first!, 'assigned');
  coverage = transitionField(coverage, first!, 'attempted');
  coverage = transitionField(coverage, first!, 'completed', 'evidenced');
  coverage = transitionField(coverage, second!, 'remaining');
  saveFieldCoverage(workspace, coverage);
  return workspace;
}

function codeOf(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(FieldCoverageError);
    return (error as FieldCoverageError).code;
  }
  return expect.unreachable('expected FieldCoverageError');
}

describe('reopenFields', () => {
  it('reopens completed and remaining fields to pending, changing no other field', () => {
    const workspace = finishedCoverage();
    const [first, second] = sponsorRequest().requestedFieldIds;
    const before = readFieldCoverage(workspace);
    const after = reopenFields(workspace, [first!, second!]);
    expect(readFieldCoverage(workspace)).toEqual(after);
    for (const [index, record] of before.records.entries()) {
      if (record.fieldId === first || record.fieldId === second) {
        expect(after.records[index]!.state).toBe('pending');
        expect(after.records[index]!.findingStatus).toBeUndefined();
      } else {
        expect(after.records[index]).toEqual(record);
      }
    }
  });

  it('keeps an existing-finding note', () => {
    const workspace = finishedCoverage();
    const [first] = sponsorRequest().requestedFieldIds;
    const coverage = readFieldCoverage(workspace);
    // Rewrite the saved file directly: the note is set at creation in practice.
    const path = `${workspace}/coverage/field-coverage.json`;
    const withNote = {
      ...coverage,
      records: coverage.records.map((r) =>
        r.fieldId === first ? { ...r, existingFindingStatus: 'evidenced' as const } : r,
      ),
    };
    writeFileSync(path, `${JSON.stringify(withNote, null, 2)}\n`);
    const after = reopenFields(workspace, [first!]);
    expect(after.records[0]).toMatchObject({
      state: 'pending',
      existingFindingStatus: 'evidenced',
    });
  });

  it('refuses fields that are not final, and fields not in the coverage', () => {
    const workspace = finishedCoverage();
    const [, , third] = sponsorRequest().requestedFieldIds;
    expect(codeOf(() => reopenFields(workspace, [third!]))).toBe('invalid-transition');
    expect(codeOf(() => reopenFields(workspace, ['parcel.not_requested']))).toBe('unknown-field');
  });

  it('leaves saveFieldCoverage refusing to reopen final fields', () => {
    const workspace = finishedCoverage();
    const [first] = sponsorRequest().requestedFieldIds;
    const coverage = readFieldCoverage(workspace);
    const reopened = {
      ...coverage,
      records: coverage.records.map((r) => {
        if (r.fieldId !== first) return r;
        const { findingStatus: _status, ...rest } = r;
        return { ...rest, state: 'pending' as const };
      }),
    };
    expect(codeOf(() => saveFieldCoverage(workspace, reopened))).toBe('invalid-coverage');
  });
});
