import { describe, expect, it } from 'vitest';
import {
  canonicalApn,
  jurisdictionIdentity,
  jurisdictionKey,
  sameApn,
  sameJurisdiction,
} from '../../src/schemas/place-identity.js';

// Code review fix: the same parcel or jurisdiction spelled two ways compared
// as different, producing false conflicts and false wrong-parcel refusals.

describe('APN identity', () => {
  it('ignores separator style and position', () => {
    for (const spelling of [
      '0123456789',
      '0123 456 789',
      '0123.456.789',
      '0123–456–789',
      '012-345-6789',
      ' 0123-456-789 ',
    ]) {
      expect(sameApn(spelling, '0123-456-789')).toBe(true);
    }
  });

  it('ignores letter case', () => {
    expect(sameApn('123-45-67a', '1234567A')).toBe(true);
    expect(canonicalApn('123-45-67a')).toBe('1234567A');
  });

  it('keeps leading zeros: a dropped zero may be another book number', () => {
    expect(sameApn('0123456789', '123456789')).toBe(false);
    expect(sameApn('001-234-56', '1-234-56')).toBe(false);
  });

  it('keeps genuinely different parcels apart', () => {
    expect(sameApn('0123-456-789', '0123-456-788')).toBe(false);
    expect(sameApn('123-45-67A', '123-45-67B')).toBe(false);
  });

  it('never matches an APN with no letters or digits', () => {
    expect(sameApn('---', '---')).toBe(false);
  });
});

describe('jurisdiction identity', () => {
  it('reads every county spelling as the same county', () => {
    const spellings = [
      'Fresno County',
      'County of Fresno',
      'fresno county, ca',
      'Fresno County, California',
      'Fresno Co.',
      'FRESNO CO',
      'Fresno Cnty',
      'Fresno, County of',
      '  Fresno   County ',
    ];
    for (const a of spellings) {
      expect(jurisdictionIdentity(a)).toEqual({
        base: 'fresno',
        level: 'county',
        countyLabeled: true,
      });
      for (const b of spellings) expect(sameJurisdiction(a, b)).toBe(true);
    }
  });

  it('reads a labeled city as the bare place name', () => {
    expect(sameJurisdiction('City of Sanger', 'Sanger')).toBe(true);
    expect(sameJurisdiction('Town of Sanger', 'sanger, ca')).toBe(true);
    expect(sameJurisdiction('Sanger, City of', 'SANGER')).toBe(true);
    expect(sameJurisdiction({ name: 'City of Sanger', level: 'city' }, 'Sanger')).toBe(true);
  });

  it('matches a bare name against a declared county of that name', () => {
    expect(sameJurisdiction('Fresno County', { name: 'Fresno', level: 'county' })).toBe(true);
    expect(sameJurisdiction('Fresno', { name: 'Fresno', level: 'county' })).toBe(true);
  });

  it('keeps a city and a county of the same name apart', () => {
    expect(sameJurisdiction('City of Fresno', 'County of Fresno')).toBe(false);
    expect(sameJurisdiction('City of Fresno', 'Fresno County')).toBe(false);
    expect(sameJurisdiction('Fresno', 'Fresno County')).toBe(false);
    expect(sameJurisdiction('Fresno', 'Fresno Co.')).toBe(false);
    expect(sameJurisdiction({ name: 'Fresno', level: 'city' }, 'Fresno County')).toBe(false);
    expect(
      sameJurisdiction({ name: 'Fresno', level: 'city' }, { name: 'Fresno', level: 'county' }),
    ).toBe(false);
    expect(sameJurisdiction({ name: 'Fresno', level: 'city' }, 'County of Fresno')).toBe(false);
  });

  it('keeps different places apart', () => {
    expect(sameJurisdiction('Sanger', 'Fresno')).toBe(false);
    expect(sameJurisdiction('Fresno County', 'Tulare County')).toBe(false);
    expect(sameJurisdiction('', '')).toBe(false);
  });

  it('does not read "City" at the end of a name as a label', () => {
    expect(jurisdictionIdentity('Union City').base).toBe('union city');
    expect(sameJurisdiction('Union City', 'Union')).toBe(false);
  });

  it('only city and county declared levels carry identity', () => {
    expect(jurisdictionIdentity('Fresno', 'other').level).toBeNull();
    expect(jurisdictionIdentity('Fresno', 'state').level).toBeNull();
  });

  it('keys declared names so equivalent spellings group together', () => {
    expect(jurisdictionKey('County of Fresno', 'county')).toBe(
      jurisdictionKey('Fresno County', 'county'),
    );
    expect(jurisdictionKey('Fresno', 'county')).toBe(jurisdictionKey('Fresno Co.', 'county'));
    expect(jurisdictionKey('Fresno', 'city')).not.toBe(jurisdictionKey('Fresno', 'county'));
  });
});
