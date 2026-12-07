/**
 * How a research agent should write a packet's values so the Workspace
 * Lead's compile and verification can publish them (lead-run.ts:
 * compilePreparedInput, gateOnVerification; lead-derivations.ts).
 *
 * Exported for the agents' prompts (lead-dispatch.ts owns those and may
 * include this text); nothing here changes a prompt by itself. Each rule
 * names the code that enforces it.
 */
const VALUE_FORMAT_LINES: readonly string[] = [
  'Value format (the Lead types every value in code and publishes it only when verification verifies it):',
  '- One value-bearing fact per value: its "value" is the exact span of the passage that states the field\'s value (e.g. "35 feet", "AE-20"). Facts whose values differ are a disagreement, and the field is not compiled.',
  '- A fact that quotes a passage only as context must use derivation "direct-source-quotation" with its "value" equal to its whole "supportingPassage". It is not compared as a second value, but it must still carry the packet\'s value (for text fields, contain it in its words; for numbers, state the same number).',
  '- A number must appear in the passage as written by the value: a fraction ("1/20"), a word ("twenty"), or a unit conversion is not found in the passage and does not verify.',
  '- Lists: "value" is a JSON array of strings written as one string (e.g. "[\\"A\\",\\"B\\"]"), with one fact per item quoting where that item was read.',
  '- An explicit "none" for a list (e.g. no overlay zone applies): "value" is "[]" with status "evidenced", and at least one fact quoting the source that states there is none (for example the zoning map entry reading "None"). If the source simply does not mention it, report "not-found" instead.',
  '- land_use.base_zoning_code: the value is the code alone (e.g. "AE-20" or "AE20"), as written in the source.',
  '- standards.max_density and standards.min_lot_area: when Table 2-3 states them by zone designation ("1 DU/based upon zone designation, as in 1/20 or 1/640"), quote that row as the fact (its text must contain "zone designation"; in a PDF the row often breaks after "zone", so quote it across the line break, e.g. "1 DU/based upon zone designation, as in 1/20 or 1/640"). Code computes the number from the run\'s zoning code (AE-20 gives 0.05 du/acre and 20 acres); do not compute it yourself.',
  '- parcel.gross_acres: quote the acreage when the source states acres. When the source states only an area in square feet (e.g. an ArcGIS Shape__Area attribute), quote that number as the fact\'s value and state its unit, either in the value ("537,500 sq ft") or as normalizedValue {"numeric": 537500, "unit": "sq ft"}; code converts it to acres. A Shape__Area value with no stated unit is not converted.',
  '- Use status "derived" only for a value code computes from another requested field (max_density, min_lot_area from land_use.base_zoning_code); anything else is "evidenced".',
];

export const LEAD_VALUE_FORMAT_INSTRUCTIONS = VALUE_FORMAT_LINES.join('\n');

/** Field-specific rules: shown only to the launch researching that field. */
const FIELD_RULES: readonly (readonly [prefix: string, fields: readonly string[]])[] = [
  ['- land_use.base_zoning_code:', ['land_use.base_zoning_code']],
  [
    '- standards.max_density and standards.min_lot_area:',
    ['standards.max_density', 'standards.min_lot_area'],
  ],
  ['- parcel.gross_acres:', ['parcel.gross_acres']],
  ['- An explicit "none" for a list', []],
];

/**
 * The value-format rules one launch needs: the general rules, plus the
 * rules for its own field only, so every first turn does not carry the
 * whole list. `listField` adds the explicit-"none" rule for list fields.
 */
export function valueFormatInstructions(fieldId: string, listField: boolean): string {
  return VALUE_FORMAT_LINES.filter((line) => {
    const rule = FIELD_RULES.find(([prefix]) => line.startsWith(prefix));
    if (rule === undefined) return true;
    if (rule[0].startsWith('- An explicit "none"')) return listField;
    return rule[1].includes(fieldId);
  }).join('\n');
}

/** Whether the field has a value-format rule of its own (FIELD_RULES). */
export function hasFieldValueRule(fieldId: string): boolean {
  return FIELD_RULES.some(([, fields]) => fields.includes(fieldId));
}
