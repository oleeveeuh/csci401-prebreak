/**
 * PB-040: field-coverage completion helpers.
 *
 * checkFieldCoverage validates that every record in a FieldCoverage is in a
 * terminal state (completed or remaining) and that every fieldId appears in
 * the caller's requestedFieldIds. It does NOT verify that qualifying evidence
 * was produced for completed fields — it proves only that a findingStatus is
 * present (checklist item 1 is PARTIAL by design; evidence quality is PB-038's
 * job).
 *
 * finalizeFieldCoverage is a convenience wrapper: it reads the workspace's
 * coverage, moves every unfinished field to remaining, and writes the result
 * back atomically.
 */
import {
  coverageFieldLists,
  markUnfinishedRemaining,
  readFieldCoverage,
  saveFieldCoverage,
} from './field-coverage.js';
import type { FieldCoverage } from '../schemas/field-coverage.js';

export type CoverageCheckResult =
  | { ok: true; attemptedFieldIds: string[]; remainingFieldIds: string[] }
  | { ok: false; violations: string[] };

/**
 * Validate that a coverage is in a final state and consistent with the
 * original request's field list.
 *
 * Returns ok:true with the attemptedFieldIds / remainingFieldIds split that
 * the output contract expects. Returns ok:false with one message per
 * violation; all violations are collected before returning.
 */
export function checkFieldCoverage(
  coverage: FieldCoverage,
  requestedFieldIds: readonly string[],
): CoverageCheckResult {
  const requested = new Set(requestedFieldIds);
  const violations: string[] = [];

  for (const record of coverage.records) {
    if (record.state !== 'completed' && record.state !== 'remaining') {
      violations.push(`${record.fieldId} is ${record.state} (expected completed or remaining)`);
    }
    if (!requested.has(record.fieldId)) {
      violations.push(`${record.fieldId} is not in requestedFieldIds`);
    }
  }

  if (violations.length > 0) {
    return { ok: false, violations };
  }

  return { ok: true, ...coverageFieldLists(coverage) };
}

/**
 * Move every pending, assigned, or attempted field to remaining, then save.
 * Fields already completed or remaining are untouched.
 */
export function finalizeFieldCoverage(workspacePath: string): void {
  const coverage = readFieldCoverage(workspacePath);
  const updated = markUnfinishedRemaining(coverage);
  saveFieldCoverage(workspacePath, updated);
}
