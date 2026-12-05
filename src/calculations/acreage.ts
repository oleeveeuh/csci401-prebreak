/**
 * PB-040: assemblage acreage helpers.
 *
 * readAssemblageAcres reads parcel.gross_acres evidence from a site workspace.
 * calcMaxUnitsRatio performs integer-order arithmetic to avoid float precision
 * issues when density is expressed as a rational number (e.g., 1 unit per 20 acres).
 *
 * When PB-025 (assessor) and PB-026 (GIS) both run on the same parcel they each
 * produce a parcel.gross_acres evidence item. readAssemblageAcres groups items by
 * normalizedValue.numeric (within DEDUP_TOLERANCE) so corroborating items for the
 * same parcel are counted once. Items whose string representations differ ('5' vs
 * '5.0') but whose numeric values agree collapse to one group.
 *
 * Items with distinct numeric values return indeterminate('conflicting-values'),
 * whether or not a ConflictRecord exists. Without parcel identity in the evidence
 * struct there is no safe way to distinguish two sources disagreeing on one parcel
 * from two distinct parcels in an assemblage; the conservative choice is to surface
 * the ambiguity rather than silently sum or silently pick one.
 *
 * Version constant for use by callers building Derived findings (PB-043).
 * Derivation string stays exactly 'arithmetic-from-cited-inputs' (Zod enum
 * in evidence.ts); the version is returned to callers, not persisted.
 */
import { floorWhole } from './units.js';
import { readEvidenceStore } from '../evidence/store.js';

/** Caller version label — embed in Finding.Derived.method when building DossierPatch. */
export const ACREAGE_CALC_VERSION = 'pb040-v1';

/**
 * Unit strings accepted as acres for parcel.gross_acres evidence.
 * PB-026 / sanger-resolvers.ts stores 'acre' (singular).
 * PB-025 / parcel-assessor.ts stores 'acre' (singular) after the PB-025 normalizedValue fix.
 */
const ACRES_UNITS = new Set(['acre', 'acres']);

/** Float tolerance for treating two normalizedValue.numeric values as equal. */
const DEDUP_TOLERANCE = 1e-9;

export type AcreageResult =
  | {
      kind: 'ok';
      totalAcres: number;
      /** evidenceIds for all items that contributed (including corroborating duplicates). */
      evidenceIds: string[];
      /** factIds for all items that contributed (including corroborating duplicates). */
      parcelFactIds: string[];
    }
  | {
      kind: 'indeterminate';
      reason: 'no-parcel-evidence' | 'missing-value' | 'incompatible-unit' | 'conflicting-values';
    };

/**
 * Read gross_acres evidence from the site evidence store.
 *
 * Returns indeterminate when any item is missing normalizedValue, carries a
 * non-acres unit, is involved in a ConflictRecord, or when items carry distinct
 * numeric acreage values (even without a ConflictRecord).
 *
 * On success, all items are in a single numeric-agreement group; both evidenceIds
 * and parcelFactIds list every contributing item so callers can cite all sources.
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
    return { kind: 'indeterminate', reason: 'conflicting-values' };
  }

  // Validate normalizedValue for every item before grouping.
  for (const item of parcelItems) {
    if (item.fact.normalizedValue === undefined) {
      return { kind: 'indeterminate', reason: 'missing-value' };
    }
    if (!ACRES_UNITS.has(item.fact.normalizedValue.unit)) {
      return { kind: 'indeterminate', reason: 'incompatible-unit' };
    }
  }

  // Group by normalizedValue.numeric with tolerance.
  // Items within DEDUP_TOLERANCE of an existing group's value are treated as
  // corroborating evidence for the same parcel.
  type ItemType = (typeof parcelItems)[number];
  const groups: Array<{ acres: number; items: ItemType[] }> = [];
  for (const item of parcelItems) {
    const acres = item.fact.normalizedValue!.numeric;
    const group = groups.find((g) => Math.abs(g.acres - acres) < DEDUP_TOLERANCE);
    if (group) {
      group.items.push(item);
    } else {
      groups.push({ acres, items: [item] });
    }
  }

  // Multiple distinct groups: cannot safely sum without parcel identity.
  if (groups.length !== 1) {
    return { kind: 'indeterminate', reason: 'conflicting-values' };
  }

  // groups.length === 1 is established; the type narrowing for index access
  // requires an explicit guard rather than groups[0] with noUncheckedIndexedAccess.
  const group = groups.find(() => true);
  if (group === undefined) {
    return { kind: 'indeterminate', reason: 'conflicting-values' };
  }

  return {
    kind: 'ok',
    totalAcres: group.acres,
    evidenceIds: group.items.map((item) => item.evidenceId),
    parcelFactIds: group.items.map((item) => item.fact.factId),
  };
}

/**
 * Maximum unit count using integer-order arithmetic:
 * Math.floor(totalAcres * numerator / denominator).
 *
 * Prefer this over Math.floor(acres * (n/d)) when the density is a rational
 * like 1/20 — the intermediate product (acres * numerator) stays integer-safe
 * and avoids float rounding past a boundary (e.g., 300 * (1/3) ≈ 100.000...1
 * rounds down when it should be exactly 100). A density passed as a decimal
 * (numerator 1/49, denominator 1) still carries float error, so the floor
 * treats a result within that error of a whole number as whole (floorWhole).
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
  return floorWhole((totalAcres * numerator) / denominator);
}
