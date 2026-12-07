/**
 * PB-033: deterministic normalization of development-standards field values.
 *
 * Pure functions; no network, no model, no clock, no I/O.
 *
 * normalizeDevelopmentStandard converts the model's raw extracted text (the
 * verbatim span from the ordinance quotation) into a typed {numeric, unit}
 * normalizedValue.  It is called by the standards synthesis stage BEFORE
 * adoptLandUseResult so that fields whose deterministic value cannot be
 * established never reach the append-only evidence store.
 *
 * Supported fields (Table 2-3, AE column, Fresno County Zoning Ordinance
 * Article 2, Sec. 808.2.040):
 *   standards.front_setback   35 ft  → {35, 'ft'}
 *   standards.side_setback    20 ft  → {20, 'ft'}  (Side (each) only; see LIMITATIONS)
 *   standards.rear_setback    20 ft  → {20, 'ft'}
 *   standards.max_height      35 ft  → {35, 'ft'}
 *   standards.min_lot_area    N acres (from zone designation) → {N, 'acre'}
 *   standards.max_density     1/N du/acre (from zone designation) → {1/N, 'du/acre'}
 *   standards.max_lot_coverage  "None (10)" — always indeterminate (see LIMITATIONS)
 *
 * LIMITATIONS (open items for a future PR):
 *   1. "Street side" (35 ft) and "Reversed corner" (35 ft) are distinct rows in
 *      Table 2-3 that this module does not distinguish from side_setback.  The
 *      model receives the full table passage; it may extract either row value.
 *      Only "Side (each)" is deterministically mapped.  Side setback tests in
 *      standards-normalize.test.ts check this instruction text, not model behavior.
 *   2. standards.max_lot_coverage is blocked until footnote (10) is confirmed:
 *      its definition is not in the saved Article 2 source.  "None" must not be
 *      coerced to 0 or not-applicable; requires-document is the only safe status.
 *      A "None" reading gets its own reason so the record shows what the table said.
 *   3. AL zone is not covered here.  sangerCodeStatuteResolver returns not-found
 *      for AL zones; this normalizer returns unrecognized-field for non-AE field
 *      references that arrive (they should not).
 *   4. This normalizer does not validate rawText content for density or
 *      min_lot_area; it uses only zoneCode.  The model's extracted text carries
 *      the Table 2-3 density template ("1 DU/based upon zone designation, as in
 *      1/20 or 1/640"), which cannot be parsed to a single numeric without the
 *      zone designation.  rawText is accepted as-is.
 *
 * Float note for max_density (AE-20 → 0.05 du/acre):
 *   The evidence schema stores a single float; there is no separate denominator
 *   field.  readDensityFromEvidence returns densityUnitsPerAcre as a float, and
 *   deriveAssemblageMaxUnits calls calcMaxUnitsRatio(acres, densityUnitsPerAcre, 1).
 *   For AE-20: 0.05 = 1/20.  calcMaxUnitsRatio(N, 0.05, 1) = floor(N * 0.05 / 1).
 *   Because 0.05_IEEE > 1/20_exact, N * 0.05 > N/20 for all N, so the product can
 *   only overshoot an integer boundary, never undershoot.  For integer N the gap
 *   between consecutive multiples of 1/20 is exactly 0.05, which is orders of
 *   magnitude larger than the float error (< 1e-15 for N ≤ 10^6).  No floor error
 *   occurs.  See tests/calculations/standards-normalize.test.ts for 187- and
 *   200-acre proofs.
 */

export type NormalizeResult =
  | { kind: 'ok'; normalizedValue: { numeric: number; unit: string } }
  | { kind: 'indeterminate'; reason: string };

/**
 * Parse the zone designation number from an AE zone code.
 * AE-20, AE20 → 20.  AE-640 → 640.  Bare AE → missing-zone-designation-number.
 * AE-5 → ae-5-not-allowed (Table 2-3 explicitly prohibits rezoning to AE-5).
 */
function aeDesignationNumber(
  zoneCode: string,
): { kind: 'ok'; n: number } | { kind: 'err'; reason: string } {
  const upper = zoneCode.trim().toUpperCase();
  if (/^AE$/.test(upper)) {
    return { kind: 'err', reason: 'missing-zone-designation-number' };
  }
  const match = /^AE-?(\d+)$/.exec(upper);
  if (!match) {
    return { kind: 'err', reason: 'unrecognized-zone-format' };
  }
  const n = parseInt(match[1]!, 10);
  if (n === 5) {
    return { kind: 'err', reason: 'ae-5-not-allowed' };
  }
  return { kind: 'ok', n };
}

/**
 * Extract a feet value from an ordinance text span.
 * Accepts "35 ft.", "35 ft", "35 feet", "35 feet." and similar.
 * Returns missing-unit when no unit follows the number.
 * Returns unrecognized-unit when the number is followed by a non-ft unit string.
 */
function parseFeet(rawText: string): NormalizeResult {
  // Match "N ft" / "N feet" (with optional trailing period and surrounding text)
  // Thousands commas belong to the number ("1,200 ft" is 1200, not 200), and
  // a match never starts inside a longer number (code review fix).
  // Ordinances write "thirty-five (35) feet": the numeral may sit in
  // parentheses between the spelled-out number and the unit.
  const ftMatch =
    /(?<![\d,.])((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\)?\s*(?:ft\.?|feet\.?)(?![a-z])/i.exec(
      rawText,
    );
  if (ftMatch) {
    return {
      kind: 'ok',
      normalizedValue: { numeric: Number(ftMatch[1]!.replaceAll(',', '')), unit: 'ft' },
    };
  }
  // Number present but followed by non-ft letters → unrecognized unit
  const unitMatch = /(\d+(?:\.\d+)?)\s*([a-zA-Z]+)/.exec(rawText);
  if (unitMatch) {
    return { kind: 'indeterminate', reason: 'unrecognized-unit' };
  }
  // Number with no unit, or no number at all
  return { kind: 'indeterminate', reason: 'missing-unit' };
}

/**
 * The Table 2-3 fields this module normalizes. A standards field outside this
 * set (standards.allowed_uses, a Table 2-2 list) has no numeric form to check,
 * so the pre-adoption gate must not treat it as unrecognized.
 */
export const NORMALIZED_STANDARDS_FIELDS: ReadonlySet<string> = new Set([
  'standards.front_setback',
  'standards.side_setback',
  'standards.rear_setback',
  'standards.max_height',
  'standards.min_lot_area',
  'standards.max_density',
  'standards.max_lot_coverage',
]);

/**
 * Normalize a single development-standards field value extracted by the model.
 *
 * fieldId   — the catalog field ID (e.g. 'standards.front_setback')
 * rawText   — verbatim span the model extracted from the quoted ordinance passage
 * zoneCode  — the parcel's zone designation (e.g. 'AE-20', 'AE20'); required for
 *             density and lot-area fields
 */
export function normalizeDevelopmentStandard(
  fieldId: string,
  rawText: string,
  zoneCode?: string,
): NormalizeResult {
  switch (fieldId) {
    case 'standards.front_setback':
    case 'standards.rear_setback':
    case 'standards.max_height':
      return parseFeet(rawText);

    case 'standards.side_setback':
      // Maps to "Side (each)" only.  "Street side" (35 ft) is a known limitation
      // listed in the module header; it cannot be distinguished here.
      return parseFeet(rawText);

    case 'standards.min_lot_area': {
      if (zoneCode === undefined) {
        return { kind: 'indeterminate', reason: 'missing-zone-code' };
      }
      const parsed = aeDesignationNumber(zoneCode);
      if (parsed.kind === 'err') {
        return { kind: 'indeterminate', reason: parsed.reason };
      }
      return { kind: 'ok', normalizedValue: { numeric: parsed.n, unit: 'acre' } };
    }

    case 'standards.max_density': {
      if (zoneCode === undefined) {
        return { kind: 'indeterminate', reason: 'missing-zone-code' };
      }
      const parsed = aeDesignationNumber(zoneCode);
      if (parsed.kind === 'err') {
        return { kind: 'indeterminate', reason: parsed.reason };
      }
      // 1 DU per N acres = 1/N du/acre stored as a float.
      // See module header for float-safety proof.
      return { kind: 'ok', normalizedValue: { numeric: 1 / parsed.n, unit: 'du/acre' } };
    }

    case 'standards.max_lot_coverage':
      // "None (10)" in Table 2-3; footnote (10) is not in the saved Article 2 source.
      // Must not be coerced to 0 or not-applicable until a human confirms the footnote,
      // since the footnote may qualify "None".
      if (/^none\b/i.test(rawText.trim())) {
        return {
          kind: 'indeterminate',
          reason:
            'Table 2-3 reads "None" (no numeric limit), but its footnote (10) is not defined in the saved Article 2 source',
        };
      }
      return {
        kind: 'indeterminate',
        reason: 'footnote (10) is not defined in the saved Article 2 source',
      };

    default:
      return { kind: 'indeterminate', reason: 'unrecognized-field' };
  }
}
