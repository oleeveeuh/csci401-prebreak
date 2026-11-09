/**
 * PB-040: pure area-unit normalization.
 *
 * All conversion constants use the international acre (43,560 sq ft exactly,
 * per NIST SP 811 / US survey). Functions are deterministic with no side effects.
 *
 * Version constant for use by callers building Derived findings (PB-043).
 * Derivation string stays exactly 'arithmetic-from-cited-inputs' (Zod enum
 * in evidence.ts); the version is returned to callers, not persisted.
 */

/** International acre: exactly 43,560 square feet (NIST SP 811). */
export const SQUARE_FEET_PER_ACRE = 43_560;
export const SQUARE_METERS_PER_ACRE = 4_046.856_422_4;
export const HECTARES_PER_ACRE = 0.404_685_642_24;

/** Caller version label — embed in Finding.Derived.method when building DossierPatch. */
export const UNITS_NORM_VERSION = 'pb040-v1';

export const AREA_UNIT_ALLOWLIST = new Set([
  'acres',
  'acre',
  'ac',
  'sq ft',
  'sqft',
  'square feet',
  'square foot',
  'sq meters',
  'square meters',
  'm²',
  'sqm',
  'hectares',
  'ha',
]);

export type AreaNormalizeResult =
  { kind: 'ok'; acres: number } | { kind: 'indeterminate'; reason: 'incompatible-unit' };

/**
 * Convert an area value to acres.
 * Returns indeterminate for any unit not in AREA_UNIT_ALLOWLIST.
 * Throws RangeError for negative values.
 */
export function normalizeAreaToAcres(value: number, unit: string): AreaNormalizeResult {
  if (value < 0) {
    throw new RangeError(
      `normalizeAreaToAcres: value must be non-negative (value=${value}, unit=${unit})`,
    );
  }
  const u = unit.trim();
  if (u === 'acres' || u === 'acre' || u === 'ac') {
    return { kind: 'ok', acres: value };
  }
  if (u === 'sq ft' || u === 'sqft' || u === 'square feet' || u === 'square foot') {
    return { kind: 'ok', acres: value / SQUARE_FEET_PER_ACRE };
  }
  if (u === 'sq meters' || u === 'square meters' || u === 'm²' || u === 'sqm') {
    return { kind: 'ok', acres: value / SQUARE_METERS_PER_ACRE };
  }
  if (u === 'hectares' || u === 'ha') {
    return { kind: 'ok', acres: value / HECTARES_PER_ACRE };
  }
  return { kind: 'indeterminate', reason: 'incompatible-unit' };
}
