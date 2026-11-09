/**
 * PB-040: assemblage acreage helpers.
 *
 * readAssemblageAcres reads parcel.gross_acres evidence from a site workspace
 * and sums the numeric values across all parcels. calcMaxUnitsRatio performs
 * integer-order arithmetic to avoid float precision issues when density is
 * expressed as a rational number (e.g., 1 unit per 20 acres).
 *
 * Version constant for use by callers building Derived findings (PB-043).
 * Derivation string stays exactly 'arithmetic-from-cited-inputs' (Zod enum
 * in evidence.ts); the version is returned to callers, not persisted.
 */
import { readEvidenceStore } from '../evidence/store.js';

/** Caller version label — embed in Finding.Derived.method when building DossierPatch. */
export const ACREAGE_CALC_VERSION = 'pb040-v1';

/**
 * Unit strings accepted as acres for parcel.gross_acres evidence.
 * PB-026 / sanger-resolvers.ts stores unit 'acre' (singular).
 * PB-025 / parcel-assessor.ts never sets normalizedValue, so those
 * facts arrive with normalizedValue === undefined and return missing-value.
 */
const ACRES_UNITS = new Set(['acre', 'acres']);

export type AcreageResult =
  | { kind: 'ok'; totalAcres: number; evidenceIds: string[] }
  | {
      kind: 'indeterminate';
      reason: 'no-parcel-evidence' | 'missing-value' | 'incompatible-unit' | 'conflicting-acres';
    };

/**
 * Sum gross_acres evidence across all parcels in the site evidence store.
 * Returns indeterminate when any parcel is missing, has no normalizedValue,
 * carries a non-acres unit, or is involved in a conflict record.
 */
export function readAssemblageAcres(workspacePath: string, taskId: string): AcreageResult {
  const store = readEvidenceStore(workspacePath, taskId);
  const parcelItems = store.evidence.filter((item) => item.subjectId === 'parcel.gross_acres');

  if (parcelItems.length === 0) {
    return { kind: 'indeterminate', reason: 'no-parcel-evidence' };
  }

  const parcelEvidenceIds = new Set(parcelItems.map((item) => item.evidenceId));
  const hasConflict = store.conflicts.some(
    (c) =>
      c.subjectId === 'parcel.gross_acres' && c.evidenceIds.some((id) => parcelEvidenceIds.has(id)),
  );
  if (hasConflict) {
    return { kind: 'indeterminate', reason: 'conflicting-acres' };
  }

  const values: number[] = [];
  for (const item of parcelItems) {
    if (item.fact.normalizedValue === undefined) {
      return { kind: 'indeterminate', reason: 'missing-value' };
    }
    if (!ACRES_UNITS.has(item.fact.normalizedValue.unit)) {
      return { kind: 'indeterminate', reason: 'incompatible-unit' };
    }
    values.push(item.fact.normalizedValue.numeric);
  }

  const totalAcres = values.reduce((sum, v) => sum + v, 0);
  return { kind: 'ok', totalAcres, evidenceIds: parcelItems.map((item) => item.evidenceId) };
}

/**
 * Maximum unit count using integer-order arithmetic:
 * Math.floor(totalAcres * numerator / denominator).
 *
 * Prefer this over Math.floor(acres * (n/d)) when the density is a rational
 * like 1/20 — the intermediate product (acres * numerator) stays integer-safe
 * and avoids float rounding past a boundary (e.g., 300 * (1/3) ≈ 100.000...1
 * rounds down when it should be exactly 100).
 */
export function calcMaxUnitsRatio(
  totalAcres: number,
  numerator: number,
  denominator: number,
): number {
  if (totalAcres < 0 || numerator < 0 || denominator <= 0) {
    throw new RangeError(
      `calcMaxUnitsRatio: inputs must be non-negative (acres=${totalAcres}, numerator=${numerator}, denominator=${denominator})`,
    );
  }
  return Math.floor((totalAcres * numerator) / denominator);
}
