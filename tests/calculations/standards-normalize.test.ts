/**
 * PB-033: normalizeDevelopmentStandard unit tests.
 *
 * Covers all Table 2-3 AE column fields, the AE zone-code parsing variants,
 * density exactness through the evidence path, and the max_lot_coverage
 * footnote (10) block.
 *
 * Tests marked "instruction text" check that the normalizer honours a specific
 * constraint stated in the PB-033 prompt, not live model behaviour.
 */
import { describe, expect, it } from 'vitest';
import {
  NORMALIZED_STANDARDS_FIELDS,
  normalizeDevelopmentStandard,
} from '../../src/calculations/standards-normalize.js';
import { calcMaxUnitsRatio } from '../../src/calculations/acreage.js';

// ─── ft-valued fields ─────────────────────────────────────────────────────────

describe('front_setback normalization', () => {
  it('parses "35 ft." (verbatim Table 2-3 AE value)', () => {
    expect(normalizeDevelopmentStandard('standards.front_setback', '35 ft.')).toEqual({
      kind: 'ok',
      normalizedValue: { numeric: 35, unit: 'ft' },
    });
  });

  it('parses "35 ft" without trailing period', () => {
    expect(normalizeDevelopmentStandard('standards.front_setback', '35 ft')).toEqual({
      kind: 'ok',
      normalizedValue: { numeric: 35, unit: 'ft' },
    });
  });

  it('parses "35 feet"', () => {
    expect(normalizeDevelopmentStandard('standards.front_setback', '35 feet')).toEqual({
      kind: 'ok',
      normalizedValue: { numeric: 35, unit: 'ft' },
    });
  });

  it('returns missing-unit for a bare number ("35")', () => {
    expect(normalizeDevelopmentStandard('standards.front_setback', '35')).toMatchObject({
      kind: 'indeterminate',
      reason: 'missing-unit',
    });
  });

  it('returns unrecognized-unit for "35 meters"', () => {
    expect(normalizeDevelopmentStandard('standards.front_setback', '35 meters')).toMatchObject({
      kind: 'indeterminate',
      reason: 'unrecognized-unit',
    });
  });
});

describe('rear_setback normalization', () => {
  it('parses "20 ft." (Table 2-3 AE rear value)', () => {
    expect(normalizeDevelopmentStandard('standards.rear_setback', '20 ft.')).toEqual({
      kind: 'ok',
      normalizedValue: { numeric: 20, unit: 'ft' },
    });
  });
});

describe('max_height normalization', () => {
  it('parses "35 ft." (Table 2-3 AE height value)', () => {
    expect(normalizeDevelopmentStandard('standards.max_height', '35 ft.')).toEqual({
      kind: 'ok',
      normalizedValue: { numeric: 35, unit: 'ft' },
    });
  });

  it('extracts first number when passage has parenthetical (e.g. emergency-exit note)', () => {
    // Model may return a longer span; normalizer takes the first ft value
    expect(normalizeDevelopmentStandard('standards.max_height', '35 ft. (see note)')).toEqual({
      kind: 'ok',
      normalizedValue: { numeric: 35, unit: 'ft' },
    });
  });
});

// ─── side_setback — instruction text check ───────────────────────────────────

describe('side_setback normalization — instruction text, not model behaviour', () => {
  // This test checks the instruction: side_setback maps to "Side (each)" only.
  // "Street side" (35 ft) is a known limitation documented in standards-normalize.ts.
  // A real model run receives the full Table 2-3 passage and may extract either row.
  it('parses "20 ft." as the Side (each) value', () => {
    expect(normalizeDevelopmentStandard('standards.side_setback', '20 ft.')).toEqual({
      kind: 'ok',
      normalizedValue: { numeric: 20, unit: 'ft' },
    });
  });

  it('returns missing-unit for a bare number — model must include unit', () => {
    expect(normalizeDevelopmentStandard('standards.side_setback', '20')).toMatchObject({
      kind: 'indeterminate',
      reason: 'missing-unit',
    });
  });
});

// ─── min_lot_area ─────────────────────────────────────────────────────────────

describe('min_lot_area normalization', () => {
  it('AE-20 → 20 acres', () => {
    expect(
      normalizeDevelopmentStandard('standards.min_lot_area', '20 acres (or by...)', 'AE-20'),
    ).toEqual({ kind: 'ok', normalizedValue: { numeric: 20, unit: 'acre' } });
  });

  it('AE20 (no hyphen) → 20 acres', () => {
    expect(normalizeDevelopmentStandard('standards.min_lot_area', '...', 'AE20')).toEqual({
      kind: 'ok',
      normalizedValue: { numeric: 20, unit: 'acre' },
    });
  });

  it('AE-40 → 40 acres', () => {
    expect(normalizeDevelopmentStandard('standards.min_lot_area', '...', 'AE-40')).toEqual({
      kind: 'ok',
      normalizedValue: { numeric: 40, unit: 'acre' },
    });
  });

  it('bare AE → missing-zone-designation-number', () => {
    expect(normalizeDevelopmentStandard('standards.min_lot_area', '...', 'AE')).toMatchObject({
      kind: 'indeterminate',
      reason: 'missing-zone-designation-number',
    });
  });

  it('AE-5 → ae-5-not-allowed (Table 2-3 explicitly prohibits rezoning to AE-5)', () => {
    expect(normalizeDevelopmentStandard('standards.min_lot_area', '...', 'AE-5')).toMatchObject({
      kind: 'indeterminate',
      reason: 'ae-5-not-allowed',
    });
  });

  it('no zoneCode → missing-zone-code', () => {
    expect(normalizeDevelopmentStandard('standards.min_lot_area', '20 acres')).toMatchObject({
      kind: 'indeterminate',
      reason: 'missing-zone-code',
    });
  });
});

// ─── max_density ──────────────────────────────────────────────────────────────

describe('max_density normalization', () => {
  it('AE-20 → 0.05 du/acre (1 DU per 20 acres)', () => {
    const result = normalizeDevelopmentStandard(
      'standards.max_density',
      '1 DU/based upon zone designation, as in 1/20 or 1/640',
      'AE-20',
    );
    expect(result).toEqual({ kind: 'ok', normalizedValue: { numeric: 0.05, unit: 'du/acre' } });
  });

  it('AE20 (no hyphen) → same 0.05 du/acre', () => {
    const result = normalizeDevelopmentStandard('standards.max_density', '...', 'AE20');
    expect(result).toEqual({ kind: 'ok', normalizedValue: { numeric: 0.05, unit: 'du/acre' } });
  });

  it('AE-40 → 0.025 du/acre (1 DU per 40 acres)', () => {
    const result = normalizeDevelopmentStandard('standards.max_density', '...', 'AE-40');
    expect(result).toEqual({ kind: 'ok', normalizedValue: { numeric: 0.025, unit: 'du/acre' } });
  });

  it('bare AE → missing-zone-designation-number', () => {
    expect(normalizeDevelopmentStandard('standards.max_density', '...', 'AE')).toMatchObject({
      kind: 'indeterminate',
      reason: 'missing-zone-designation-number',
    });
  });

  it('AE-5 → ae-5-not-allowed', () => {
    expect(normalizeDevelopmentStandard('standards.max_density', '...', 'AE-5')).toMatchObject({
      kind: 'indeterminate',
      reason: 'ae-5-not-allowed',
    });
  });

  it('no zoneCode → missing-zone-code', () => {
    expect(normalizeDevelopmentStandard('standards.max_density', '...')).toMatchObject({
      kind: 'indeterminate',
      reason: 'missing-zone-code',
    });
  });
});

// ─── Density exactness through the evidence path ──────────────────────────────

describe('density exactness: AE-20 through calcMaxUnitsRatio', () => {
  // normalizeDevelopmentStandard produces 0.05 du/acre for AE-20.
  // readDensityFromEvidence returns that float as densityUnitsPerAcre.
  // deriveAssemblageMaxUnits calls calcMaxUnitsRatio(acres, 0.05, 1).
  //
  // Float safety: 0.05_IEEE > 1/20_exact, so N * 0.05 > N/20 for all N.
  // The product can only overshoot an integer, never undershoot.
  // For N ≤ 10^6 the float error is < 1e-12, well below the 0.05 gap between
  // consecutive multiples of 1/20.  No floor boundary crossing occurs.

  it('200 acres at AE-20 density (0.05 du/acre) gives exactly 10 units', () => {
    const density = normalizeDevelopmentStandard('standards.max_density', '...', 'AE-20');
    expect(density.kind).toBe('ok');
    if (density.kind === 'ok') {
      const { numeric } = density.normalizedValue;
      expect(calcMaxUnitsRatio(200, numeric, 1)).toBe(10);
    }
  });

  it('187 acres at AE-20 density (0.05 du/acre) gives exactly 9 units (floors correctly)', () => {
    const density = normalizeDevelopmentStandard('standards.max_density', '...', 'AE-20');
    expect(density.kind).toBe('ok');
    if (density.kind === 'ok') {
      const { numeric } = density.normalizedValue;
      // 187 * 0.05 = 9.350000000000001; floor → 9
      expect(calcMaxUnitsRatio(187, numeric, 1)).toBe(9);
    }
  });

  it('integer-multiple boundary: 400 acres at AE-20 gives 20 (no float overshoot)', () => {
    const density = normalizeDevelopmentStandard('standards.max_density', '...', 'AE-20');
    expect(density.kind).toBe('ok');
    if (density.kind === 'ok') {
      expect(calcMaxUnitsRatio(400, density.normalizedValue.numeric, 1)).toBe(20);
    }
  });
});

// ─── max_lot_coverage — footnote (10) block ───────────────────────────────────

describe('max_lot_coverage normalization', () => {
  it('always returns indeterminate with footnote reason, regardless of rawText', () => {
    const footnote = 'footnote (10) is not defined in the saved Article 2 source';
    // Even an empty value (unavailable result) must not bypass the block
    expect(normalizeDevelopmentStandard('standards.max_lot_coverage', '')).toEqual({
      kind: 'indeterminate',
      reason: footnote,
    });
    expect(normalizeDevelopmentStandard('standards.max_lot_coverage', '30%')).toEqual({
      kind: 'indeterminate',
      reason: footnote,
    });
  });

  it('names a "None" reading in its reason and still blocks it', () => {
    for (const raw of ['None', 'None (10)', ' none ']) {
      const result = normalizeDevelopmentStandard('standards.max_lot_coverage', raw);
      expect(result.kind).toBe('indeterminate');
      if (result.kind === 'indeterminate') {
        expect(result.reason).toContain('Table 2-3 reads "None"');
        expect(result.reason).toContain('footnote (10) is not defined');
      }
    }
    // A word that merely starts with "none" is not a "None" reading.
    const other = normalizeDevelopmentStandard('standards.max_lot_coverage', 'Nonetheless 30%');
    expect(other).toMatchObject({
      reason: 'footnote (10) is not defined in the saved Article 2 source',
    });
  });

  it('never coerces "None" to 0', () => {
    const result = normalizeDevelopmentStandard('standards.max_lot_coverage', 'None (10)');
    expect(result.kind).toBe('indeterminate');
    if (result.kind === 'ok') {
      // Should not reach here; guard so numeric: 0 is not silently accepted
      expect(result.normalizedValue.numeric).not.toBe(0);
    }
  });
});

// ─── Unrecognized field ───────────────────────────────────────────────────────

describe('unrecognized fields', () => {
  it('standards.max_far → unrecognized-field (FAR has no Table 2-3 AE row)', () => {
    expect(normalizeDevelopmentStandard('standards.max_far', '1.0')).toMatchObject({
      kind: 'indeterminate',
      reason: 'unrecognized-field',
    });
  });

  it('a non-standards field → unrecognized-field', () => {
    expect(normalizeDevelopmentStandard('land_use.base_zoning_code', 'AE-20')).toMatchObject({
      kind: 'indeterminate',
      reason: 'unrecognized-field',
    });
  });
});

// ─── Gate scope ───────────────────────────────────────────────────────────────

describe('NORMALIZED_STANDARDS_FIELDS', () => {
  it('lists exactly the fields the normalizer handles', () => {
    for (const fieldId of NORMALIZED_STANDARDS_FIELDS) {
      const result = normalizeDevelopmentStandard(fieldId, '35 ft.', 'AE20');
      if (result.kind === 'indeterminate') expect(result.reason).not.toBe('unrecognized-field');
    }
    expect(NORMALIZED_STANDARDS_FIELDS.size).toBe(7);
  });

  it('leaves out standards.allowed_uses, which has no numeric form for the gate to check', () => {
    expect(NORMALIZED_STANDARDS_FIELDS.has('standards.allowed_uses')).toBe(false);
    expect(
      normalizeDevelopmentStandard('standards.allowed_uses', 'Single-Family Dwelling'),
    ).toEqual({
      kind: 'indeterminate',
      reason: 'unrecognized-field',
    });
  });
});
