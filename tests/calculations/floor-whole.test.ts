/**
 * Code review fix: counts computed in floating point are floored without
 * losing a whole unit to rounding error (49 × 1/49 was 0).
 */
import { describe, expect, it } from 'vitest';
import { floorWhole } from '../../src/calculations/units.js';
import { calcMaxUnitsRatio } from '../../src/calculations/acreage.js';
import { calcBuildableArea, calcMaxUnits } from '../../src/calculations/standards.js';

describe('floorWhole', () => {
  it('treats a product within float error of a whole number as whole', () => {
    expect(floorWhole(49 * (1 / 49))).toBe(1);
    expect(floorWhole(0.29 * 100)).toBe(29);
    expect(floorWhole(110.00000000000001)).toBe(110);
  });

  it('still floors a genuinely fractional count', () => {
    expect(floorWhole(0.999)).toBe(0);
    expect(floorWhole(2.5)).toBe(2);
    expect(floorWhole(99.9999)).toBe(99);
    expect(floorWhole(0)).toBe(0);
  });
});

describe('unit calculations', () => {
  it('49 acres at 1 unit per 49 acres is 1 unit, not 0', () => {
    expect(calcMaxUnitsRatio(49, 1 / 49, 1)).toBe(1);
    expect(calcMaxUnits(1 / 49, 49)).toBe(1);
    // Every AE-n designation at exactly n acres allows one unit.
    for (let n = 1; n <= 640; n += 1) {
      expect(calcMaxUnitsRatio(n, 1 / n, 1)).toBe(1);
    }
  });

  it('a FAR of 0.29 on 100 sq ft is 29 sq ft, not 28', () => {
    expect(calcBuildableArea(0.29, 100)).toBe(29);
  });

  it('still floors fractional units', () => {
    expect(calcMaxUnitsRatio(48, 1 / 49, 1)).toBe(0);
    expect(calcMaxUnits(1 / 20, 59)).toBe(2);
  });
});
