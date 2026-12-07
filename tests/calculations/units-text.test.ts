/**
 * Code review fix: numbers and areas written as text are read whole, never
 * by their leading digits (parseFloat read "1,200" as 1 and "21,780 sq ft"
 * as 21 acres).
 */
import { describe, expect, it } from 'vitest';
import { parseAreaToAcres, parseNumberText } from '../../src/calculations/units.js';
import { normalizeDevelopmentStandard } from '../../src/calculations/standards-normalize.js';

describe('parseNumberText', () => {
  it.each([
    ['1,200', 1200],
    ['1200', 1200],
    [' 2.30 ', 2.3],
    ['-4', -4],
    ['.5', 0.5],
    ['1,234,567.89', 1234567.89],
  ])('reads %j as %d', (text, value) => {
    expect(parseNumberText(text)).toBe(value);
  });

  it.each(['21,780 sq ft', '12 units', '1,20', '1,2000', '', 'n/a', '1.2.3', '1e5'])(
    'refuses %j',
    (text) => {
      expect(parseNumberText(text)).toBeNull();
    },
  );
});

describe('parseAreaToAcres', () => {
  it.each([
    ['0.5', 0.5],
    ['0.5 ac', 0.5],
    ['0.5 ac.', 0.5],
    ['2.3 Acres', 2.3],
    ['1 acre', 1],
    ['21,780 sq ft', 0.5],
    ['21,780 sq. ft.', 0.5],
    ['21780 SF', 0.5],
    ['43,560 ft²', 1],
    ['43560 square feet', 1],
    ['1,200', 1200],
  ])('reads %j as %d acres', (text, acres) => {
    expect(parseAreaToAcres(text)).toBe(acres);
  });

  it('converts hectares and square meters', () => {
    expect(parseAreaToAcres('1 ha')).toBeCloseTo(2.4710538, 6);
    expect(parseAreaToAcres('4,046.8564224 sq m')).toBeCloseTo(1, 9);
  });

  it.each(['about 12 acres', '12 acres per deed', '5 lots', '12 / 3', '', 'acres'])(
    'refuses %j',
    (text) => {
      expect(parseAreaToAcres(text)).toBeNull();
    },
  );
});

describe('parseFeet keeps thousands', () => {
  it('reads "1,200 ft" as 1200 ft, not 200', () => {
    expect(normalizeDevelopmentStandard('standards.front_setback', 'at least 1,200 ft.')).toEqual({
      kind: 'ok',
      normalizedValue: { numeric: 1200, unit: 'ft' },
    });
  });

  it('does not start a match inside a longer number', () => {
    expect(normalizeDevelopmentStandard('standards.front_setback', '1,2000 ft')).not.toEqual({
      kind: 'ok',
      normalizedValue: { numeric: 2000, unit: 'ft' },
    });
  });

  it('reads the ordinance form "thirty-five (35) feet"', () => {
    expect(
      normalizeDevelopmentStandard('standards.front_setback', 'thirty-five (35) feet'),
    ).toEqual({
      kind: 'ok',
      normalizedValue: { numeric: 35, unit: 'ft' },
    });
    expect(normalizeDevelopmentStandard('standards.max_height', '(35) feet')).toEqual({
      kind: 'ok',
      normalizedValue: { numeric: 35, unit: 'ft' },
    });
  });

  it('still reads "35 feet"', () => {
    expect(normalizeDevelopmentStandard('standards.front_setback', '35 feet')).toEqual({
      kind: 'ok',
      normalizedValue: { numeric: 35, unit: 'ft' },
    });
  });
});
