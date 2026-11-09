import { describe, expect, it } from 'vitest';
import {
  AREA_UNIT_ALLOWLIST,
  HECTARES_PER_ACRE,
  SQUARE_FEET_PER_ACRE,
  SQUARE_METERS_PER_ACRE,
  normalizeAreaToAcres,
} from '../../src/calculations/units.js';

describe('normalizeAreaToAcres', () => {
  it('returns value unchanged for all acre-family aliases', () => {
    expect(normalizeAreaToAcres(5, 'acres')).toEqual({ kind: 'ok', acres: 5 });
    expect(normalizeAreaToAcres(5, 'acre')).toEqual({ kind: 'ok', acres: 5 });
    expect(normalizeAreaToAcres(5, 'ac')).toEqual({ kind: 'ok', acres: 5 });
  });

  it('round-trips sqft: 1 acre worth of sqft → 1 acre', () => {
    // Exact: SQUARE_FEET_PER_ACRE / SQUARE_FEET_PER_ACRE = 1
    expect(normalizeAreaToAcres(SQUARE_FEET_PER_ACRE, 'sq ft')).toEqual({ kind: 'ok', acres: 1 });
    expect(normalizeAreaToAcres(SQUARE_FEET_PER_ACRE * 10, 'sqft')).toEqual({
      kind: 'ok',
      acres: 10,
    });
    expect(normalizeAreaToAcres(SQUARE_FEET_PER_ACRE * 10, 'square feet')).toEqual({
      kind: 'ok',
      acres: 10,
    });
    expect(normalizeAreaToAcres(SQUARE_FEET_PER_ACRE * 10, 'square foot')).toEqual({
      kind: 'ok',
      acres: 10,
    });
  });

  it('round-trips sq meters: 1 acre worth of m² → 1 acre', () => {
    // Exact: SQUARE_METERS_PER_ACRE / SQUARE_METERS_PER_ACRE = 1
    expect(normalizeAreaToAcres(SQUARE_METERS_PER_ACRE, 'sq meters')).toEqual({
      kind: 'ok',
      acres: 1,
    });
    expect(normalizeAreaToAcres(SQUARE_METERS_PER_ACRE, 'square meters')).toEqual({
      kind: 'ok',
      acres: 1,
    });
    expect(normalizeAreaToAcres(SQUARE_METERS_PER_ACRE, 'm²')).toEqual({ kind: 'ok', acres: 1 });
    expect(normalizeAreaToAcres(SQUARE_METERS_PER_ACRE, 'sqm')).toEqual({ kind: 'ok', acres: 1 });
  });

  it('round-trips hectares: 1 acre worth of ha → 1 acre', () => {
    // Exact: HECTARES_PER_ACRE / HECTARES_PER_ACRE = 1
    expect(normalizeAreaToAcres(HECTARES_PER_ACRE, 'hectares')).toEqual({ kind: 'ok', acres: 1 });
    expect(normalizeAreaToAcres(HECTARES_PER_ACRE, 'ha')).toEqual({ kind: 'ok', acres: 1 });
  });

  it('cross-system: 10 acres in sqft round-trips via sq meters', () => {
    // 10 acres → sqft → acres, then same 10 acres → sq meters → acres
    const fromSqft = normalizeAreaToAcres(SQUARE_FEET_PER_ACRE * 10, 'sq ft');
    const fromSqm = normalizeAreaToAcres(SQUARE_METERS_PER_ACRE * 10, 'sq meters');
    expect(fromSqft).toEqual({ kind: 'ok', acres: 10 });
    expect(fromSqm).toEqual({ kind: 'ok', acres: 10 });
  });

  it('zero is accepted and produces zero acres', () => {
    expect(normalizeAreaToAcres(0, 'acres')).toEqual({ kind: 'ok', acres: 0 });
    expect(normalizeAreaToAcres(0, 'sq ft')).toEqual({ kind: 'ok', acres: 0 });
    expect(normalizeAreaToAcres(0, 'hectares')).toEqual({ kind: 'ok', acres: 0 });
  });

  it('trims surrounding whitespace from the unit string', () => {
    expect(normalizeAreaToAcres(5, ' acres ')).toEqual({ kind: 'ok', acres: 5 });
    expect(normalizeAreaToAcres(SQUARE_FEET_PER_ACRE, ' sq ft ')).toEqual({
      kind: 'ok',
      acres: 1,
    });
  });

  it('returns indeterminate for unknown units', () => {
    const unknown = { kind: 'indeterminate', reason: 'incompatible-unit' } as const;
    expect(normalizeAreaToAcres(100, 'sqft units')).toEqual(unknown);
    expect(normalizeAreaToAcres(100, 'furlongs')).toEqual(unknown);
    expect(normalizeAreaToAcres(100, 'ac re')).toEqual(unknown); // internal space — not a known alias
    expect(normalizeAreaToAcres(100, '')).toEqual(unknown);
  });

  it('throws RangeError for negative values', () => {
    expect(() => normalizeAreaToAcres(-1, 'acres')).toThrow(RangeError);
    expect(() => normalizeAreaToAcres(-0.001, 'sq ft')).toThrow(RangeError);
  });
});

describe('AREA_UNIT_ALLOWLIST', () => {
  it('contains every unit string the function accepts', () => {
    const accepted = [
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
    ];
    for (const u of accepted) {
      expect(AREA_UNIT_ALLOWLIST.has(u)).toBe(true);
    }
  });

  it('does not contain units that return indeterminate', () => {
    expect(AREA_UNIT_ALLOWLIST.has('furlongs')).toBe(false);
    expect(AREA_UNIT_ALLOWLIST.has('')).toBe(false);
  });
});
