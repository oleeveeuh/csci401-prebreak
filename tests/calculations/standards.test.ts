import { describe, expect, it } from 'vitest';
import { calcMaxUnits, calcBuildableArea } from '../../src/calculations/standards.js';

describe('calcMaxUnits', () => {
  it('multiplies density by acres', () => {
    expect(calcMaxUnits(10, 2)).toBe(20);
    expect(calcMaxUnits(25, 4)).toBe(100);
  });

  it('floors fractional result', () => {
    expect(calcMaxUnits(3, 1.5)).toBe(4); // 4.5 → 4
    expect(calcMaxUnits(1.5, 1.0)).toBe(1); // 1.5 → 1
    expect(calcMaxUnits(7, 0.9)).toBe(6); // 6.3 → 6
  });

  it('returns 0 when density is zero', () => {
    expect(calcMaxUnits(0, 5)).toBe(0);
    expect(calcMaxUnits(0, 0)).toBe(0);
  });

  it('returns 0 when acres are zero', () => {
    expect(calcMaxUnits(20, 0)).toBe(0);
  });

  it('throws RangeError on negative density', () => {
    expect(() => calcMaxUnits(-1, 1)).toThrow(RangeError);
    expect(() => calcMaxUnits(-0.001, 10)).toThrow(RangeError);
  });

  it('throws RangeError on negative acres', () => {
    expect(() => calcMaxUnits(10, -2)).toThrow(RangeError);
    expect(() => calcMaxUnits(5, -0.001)).toThrow(RangeError);
  });

  it('handles large values without overflow', () => {
    expect(calcMaxUnits(100, 1000)).toBe(100_000);
  });

  it('floors exactly at integer boundary', () => {
    expect(calcMaxUnits(4, 2.5)).toBe(10); // exactly 10.0 → 10
    expect(calcMaxUnits(2, 3)).toBe(6); // exactly 6.0 → 6
  });
});

describe('calcBuildableArea', () => {
  it('multiplies FAR by lot sqft', () => {
    expect(calcBuildableArea(2.0, 10_000)).toBe(20_000);
    expect(calcBuildableArea(0.5, 8_000)).toBe(4_000);
  });

  it('floors fractional result', () => {
    expect(calcBuildableArea(1.5, 10_001)).toBe(15_001); // 15001.5 → 15001
    expect(calcBuildableArea(0.3, 100)).toBe(30); // 30.0 → 30
    expect(calcBuildableArea(1.1, 9)).toBe(9); // 9.9 → 9
  });

  it('returns 0 when FAR is zero', () => {
    expect(calcBuildableArea(0, 5_000)).toBe(0);
    expect(calcBuildableArea(0, 0)).toBe(0);
  });

  it('returns 0 when lot sqft is zero', () => {
    expect(calcBuildableArea(2.5, 0)).toBe(0);
  });

  it('throws RangeError on negative FAR', () => {
    expect(() => calcBuildableArea(-0.5, 1_000)).toThrow(RangeError);
    expect(() => calcBuildableArea(-2, 5_000)).toThrow(RangeError);
  });

  it('throws RangeError on negative lot sqft', () => {
    expect(() => calcBuildableArea(2.0, -1)).toThrow(RangeError);
    expect(() => calcBuildableArea(1.5, -0.1)).toThrow(RangeError);
  });

  it('handles large values', () => {
    expect(calcBuildableArea(10, 100_000)).toBe(1_000_000);
  });

  it('floors exactly at integer boundary', () => {
    expect(calcBuildableArea(2.0, 5_000)).toBe(10_000); // exactly 10000.0 → 10000
  });
});
