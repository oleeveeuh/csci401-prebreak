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

/** A written number: digits with optional thousands commas and decimals. */
const NUMBER_TEXT = String.raw`(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+`;
const WHOLE_NUMBER = new RegExp(String.raw`^\s*(-?)(${NUMBER_TEXT})\s*$`, 'u');
const AREA_TEXT = new RegExp(String.raw`^\s*(${NUMBER_TEXT})\s*([^\d]*)$`, 'u');

/**
 * Parse text that is a number and nothing else: "1,200", "2.30", "-4".
 * Null for anything with other text in it ("21,780 sq ft", "12 units",
 * "1,20"). parseFloat read such text by its leading digits, so "1,200"
 * became 1 and "21,780 sq ft" became 21 (code review fix).
 */
export function parseNumberText(text: string): number | null {
  const match = WHOLE_NUMBER.exec(text);
  if (match === null) return null;
  const value = Number(match[2]!.replaceAll(',', ''));
  if (!Number.isFinite(value)) return null;
  return match[1] === '-' ? -value : value;
}

/** Spellings of the AREA_UNIT_ALLOWLIST units an assessor record may use. */
const AREA_UNIT_ALIASES: Readonly<Record<string, string>> = {
  '': 'acres',
  sf: 'sq ft',
  ft2: 'sq ft',
  'ft²': 'sq ft',
  'sq feet': 'sq ft',
  'square ft': 'sq ft',
  m2: 'm²',
  'sq m': 'sq meters',
  hectare: 'hectares',
};

/**
 * Read an area written as text, in acres: "0.5", "0.5 ac", "2.3 acres",
 * "21,780 sq ft", "21,780 SF", "1 ha". A bare number is acres (the unit of
 * parcel.gross_acres). Null when the text is not one number and one known
 * unit, so an unreadable value is never summed as a wrong one.
 */
export function parseAreaToAcres(text: string): number | null {
  const area = parseAreaText(text);
  if (area === null) return null;
  const result = normalizeAreaToAcres(area.value, area.unit);
  return result.kind === 'ok' ? result.acres : null;
}

/**
 * Read an area written as text into its number and its AREA_UNIT_ALLOWLIST
 * unit, as written: "21,780 sq ft" is 21780 'sq ft', "1 ha" is 1 'ha', and a
 * bare number is acres. Null when the text is not one number and one known
 * unit. The Lead's acreage derivation uses it to tell a value stated in
 * acres from one it must convert.
 */
export function parseAreaText(text: string): { value: number; unit: string } | null {
  const match = AREA_TEXT.exec(text);
  if (match === null) return null;
  const value = Number(match[1]!.replaceAll(',', ''));
  if (!Number.isFinite(value)) return null;
  const unit = areaUnitOf(match[2]!);
  return unit === null ? null : { value, unit };
}

/** The AREA_UNIT_ALLOWLIST spelling of a written area unit, or null when unknown. */
export function areaUnitOf(written: string): string | null {
  const spelled = written.toLowerCase().replaceAll('.', ' ').replace(/\s+/gu, ' ').trim();
  const unit = AREA_UNIT_ALIASES[spelled] ?? spelled;
  return AREA_UNIT_ALLOWLIST.has(unit) ? unit : null;
}

/** Relative slack for floating-point error in a product that should be whole. */
const WHOLE_SLACK = 1e-9;

/**
 * Floor a computed count, treating a product within floating-point error of
 * a whole number as that number. 49 × (1/49) is 0.9999999999999999 and
 * 0.29 × 100 is 28.999999999999996 in floating point; Math.floor made them 0
 * and 28 (code review fix). A genuinely fractional count still floors.
 */
export function floorWhole(value: number): number {
  const nearest = Math.round(value);
  return Math.abs(value - nearest) <= WHOLE_SLACK * Math.max(1, Math.abs(value))
    ? nearest
    : Math.floor(value);
}
