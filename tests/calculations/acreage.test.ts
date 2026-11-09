import { describe, expect, it } from 'vitest';
import { calcMaxUnitsRatio } from '../../src/calculations/acreage.js';

describe('calcMaxUnitsRatio', () => {
  it('computes floor(acres × numerator / denominator) correctly', () => {
    // Sanger first-slice: 187 acres at 1 unit per 20 acres
    expect(calcMaxUnitsRatio(187, 1, 20)).toBe(9);
    // Integer density: 10 du/acre on 50 acres
    expect(calcMaxUnitsRatio(50, 10, 1)).toBe(500);
    // Zero units
    expect(calcMaxUnitsRatio(0, 5, 1)).toBe(0);
  });

  it('avoids the float-precision trap for 1/20 density on 200 acres', () => {
    // 200 × (1/20) = 10 exactly; integer-order arithmetic must not round down
    expect(calcMaxUnitsRatio(200, 1, 20)).toBe(10);
    // Also verify via calcMaxUnits equivalence: floor(200 * 0.05) === 10
    expect(Math.floor(200 * (1 / 20))).toBe(10);
  });

  it('throws RangeError for negative or zero-denominator inputs', () => {
    expect(() => calcMaxUnitsRatio(-1, 1, 20)).toThrow(RangeError);
    expect(() => calcMaxUnitsRatio(100, -1, 20)).toThrow(RangeError);
    expect(() => calcMaxUnitsRatio(100, 1, 0)).toThrow(RangeError);
    expect(() => calcMaxUnitsRatio(100, 1, -5)).toThrow(RangeError);
  });
});
