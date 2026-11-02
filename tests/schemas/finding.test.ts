import { describe, expect, it } from 'vitest';
import {
  FINDING_STATUSES,
  Finding,
  FindingValue,
  LegacyFindingValue,
  VALUE_KINDS,
} from '../../src/schemas/index.js';

const text = (value: string) => ({ kind: 'text' as const, value });

function base() {
  return {
    fieldId: 'parcel.apn',
    sourceIds: ['s1'],
    inputFactIds: [],
    candidates: [],
    documentTypes: [],
  };
}

const candidate = (value: string, sourceId: string) => ({
  value: text(value),
  sourceIds: [sourceId],
});

describe('Finding', () => {
  it('covers exactly the catalog statuses', () => {
    expect(Finding.options.map((option) => option.shape.status.value).sort()).toEqual(
      [...FINDING_STATUSES].sort(),
    );
  });

  it('accepts one minimal finding per status', () => {
    const findings = [
      { ...base(), status: 'evidenced', value: text('0123') },
      {
        ...base(),
        sourceIds: [],
        inputFactIds: ['parcel.other'],
        status: 'derived',
        value: text('0123'),
        method: 'copied',
      },
      {
        ...base(),
        status: 'conflicting',
        candidates: [candidate('R-4', 's1'), candidate('MU-2', 's2')],
      },
      { ...base(), status: 'not-found' },
      { ...base(), status: 'unavailable', reason: 'paywalled' },
      { ...base(), status: 'not-applicable', reason: 'no such thing here' },
      {
        ...base(),
        sourceIds: [],
        inputFactIds: ['parcel.other'],
        status: 'not-applicable',
        reason: 'no such thing here',
      },
      {
        ...base(),
        sourceIds: [],
        status: 'requires-document',
        documentTypes: ['preliminary title report'],
        reason: 'needs a title report',
      },
    ];
    for (const finding of findings) {
      expect(Finding.safeParse(finding).success, finding.status).toBe(true);
    }
  });

  it('rejects a conflicting finding with one candidate', () => {
    const finding = { ...base(), status: 'conflicting', candidates: [candidate('R-4', 's1')] };
    expect(Finding.safeParse(finding).success).toBe(false);
  });

  it('rejects a conflicting candidate with no sources', () => {
    const finding = {
      ...base(),
      status: 'conflicting',
      candidates: [candidate('R-4', 's1'), { value: text('MU-2'), sourceIds: [] }],
    };
    expect(Finding.safeParse(finding).success).toBe(false);
  });

  it('rejects a conflicting finding that picks a value', () => {
    const finding = {
      ...base(),
      status: 'conflicting',
      value: text('R-4'),
      candidates: [candidate('R-4', 's1'), candidate('MU-2', 's2')],
    };
    expect(Finding.safeParse(finding).success).toBe(false);
  });

  it('rejects an evidenced finding with no sources', () => {
    const finding = { ...base(), sourceIds: [], status: 'evidenced', value: text('0123') };
    expect(Finding.safeParse(finding).success).toBe(false);
  });

  it('rejects an evidenced finding with no value', () => {
    expect(Finding.safeParse({ ...base(), status: 'evidenced' }).success).toBe(false);
  });

  it('rejects a requires-document finding with no document types', () => {
    const finding = {
      ...base(),
      sourceIds: [],
      status: 'requires-document',
      reason: 'needs a title report',
    };
    expect(Finding.safeParse(finding).success).toBe(false);
  });

  it('rejects a value on statuses that carry none', () => {
    const findings = [
      { ...base(), status: 'not-found' },
      { ...base(), status: 'unavailable', reason: 'paywalled' },
      { ...base(), status: 'not-applicable', reason: 'no such thing here' },
    ];
    for (const finding of findings) {
      expect(Finding.safeParse(finding).success, finding.status).toBe(true);
      expect(Finding.safeParse({ ...finding, value: text('0123') }).success, finding.status).toBe(
        false,
      );
    }
  });

  describe('not-found', () => {
    it('accepts search notes in place of a source searched', () => {
      const finding = {
        ...base(),
        sourceIds: [],
        status: 'not-found',
        searchNotes: 'Searched by APN',
      };
      expect(Finding.safeParse(finding).success).toBe(true);
    });

    it('rejects a not-found finding with neither a source searched nor search notes', () => {
      const finding = { ...base(), sourceIds: [], status: 'not-found' };
      expect(Finding.safeParse(finding).success).toBe(false);
    });
  });

  describe('requires-document', () => {
    it('rejects a requires-document finding with no reason', () => {
      const finding = {
        ...base(),
        sourceIds: [],
        status: 'requires-document',
        documentTypes: ['preliminary title report'],
      };
      expect(Finding.safeParse(finding).success).toBe(false);
    });
  });

  describe('derived', () => {
    const derived = () => ({
      ...base(),
      sourceIds: [],
      inputFactIds: ['parcel.other'],
      status: 'derived',
      value: text('0123'),
      method: 'copied',
    });

    it('rejects a derived finding with no method', () => {
      const { method: _omitted, ...finding } = derived();
      expect(Finding.safeParse(finding).success).toBe(false);
    });

    it('rejects a derived finding with no input facts', () => {
      expect(Finding.safeParse({ ...derived(), inputFactIds: [] }).success).toBe(false);
    });

    it('rejects a derived finding with no value', () => {
      const { value: _omitted, ...finding } = derived();
      expect(Finding.safeParse(finding).success).toBe(false);
    });
  });

  describe('unavailable', () => {
    it('rejects an unavailable finding with no sources', () => {
      const finding = { ...base(), sourceIds: [], status: 'unavailable', reason: 'paywalled' };
      expect(Finding.safeParse(finding).success).toBe(false);
    });

    it('rejects an unavailable finding with no reason', () => {
      expect(Finding.safeParse({ ...base(), status: 'unavailable' }).success).toBe(false);
    });
  });

  describe('not-applicable', () => {
    it('rejects a not-applicable finding with neither sources nor input facts', () => {
      const finding = { ...base(), sourceIds: [], status: 'not-applicable', reason: 'n/a' };
      expect(Finding.safeParse(finding).success).toBe(false);
    });

    it('rejects a not-applicable finding with no reason', () => {
      expect(Finding.safeParse({ ...base(), status: 'not-applicable' }).success).toBe(false);
    });
  });

  it('requires the always-present arrays', () => {
    const { documentTypes: _omitted, ...finding } = {
      ...base(),
      status: 'not-found',
    };
    expect(Finding.safeParse(finding).success).toBe(false);
  });
});

describe('FindingValue', () => {
  it('covers exactly the catalog value kinds', () => {
    expect(FindingValue.options.map((option) => option.shape.kind.value).sort()).toEqual(
      [...VALUE_KINDS].sort(),
    );
  });

  it('accepts one value of each kind', () => {
    const values = [
      text('R-4'),
      { kind: 'number', value: 1.25 },
      { kind: 'boolean', value: false },
      { kind: 'date', value: '2026-09-30' },
      { kind: 'list', value: ['sewer', 'water'] },
      { kind: 'range', value: { min: 10, max: 20 } },
      { kind: 'location', value: { lat: 34.0556, lon: -117.1825 } },
    ];
    for (const value of values) {
      expect(FindingValue.safeParse(value).success, value.kind).toBe(true);
    }
  });

  it('rejects a value whose shape does not match its kind', () => {
    expect(FindingValue.safeParse({ kind: 'number', value: '12' }).success).toBe(false);
    expect(FindingValue.safeParse({ kind: 'list', value: [1, 2] }).success).toBe(false);
  });

  it('rejects an inverted range', () => {
    expect(FindingValue.safeParse({ kind: 'range', value: { min: 20, max: 10 } }).success).toBe(
      false,
    );
  });

  it('accepts the finalized encoding of every kind, verbatim and unitless', () => {
    const values = [
      // Verbatim text, including leading zeros and internal separators.
      text('  0123-456-789  '),
      { kind: 'number', value: 0.25 },
      { kind: 'number', value: -3 },
      { kind: 'boolean', value: true },
      { kind: 'date', value: '2020-02-29' },
      { kind: 'list', value: ['attached garage', 'second unit'] },
      { kind: 'range', value: { min: -1.5, max: 4 } },
      { kind: 'location', value: { lat: -33.865, lon: 151.209 } },
    ];
    for (const value of values) {
      expect(FindingValue.safeParse(value).success, JSON.stringify(value)).toBe(true);
    }
  });

  it('rejects a non-finite number or range bound', () => {
    expect(
      FindingValue.safeParse({ kind: 'number', value: Number.POSITIVE_INFINITY }).success,
    ).toBe(false);
    expect(FindingValue.safeParse({ kind: 'number', value: Number.NaN }).success).toBe(false);
    expect(
      FindingValue.safeParse({ kind: 'range', value: { min: 0, max: Number.POSITIVE_INFINITY } })
        .success,
    ).toBe(false);
  });

  it('rejects a timestamp or impossible calendar date', () => {
    expect(FindingValue.safeParse({ kind: 'date', value: '2020-06-15T10:00:00Z' }).success).toBe(
      false,
    );
    expect(FindingValue.safeParse({ kind: 'date', value: '2020-06-15 10:00' }).success).toBe(false);
    expect(FindingValue.safeParse({ kind: 'date', value: '2021-02-30' }).success).toBe(false);
    expect(FindingValue.safeParse({ kind: 'date', value: 'June 15, 2020' }).success).toBe(false);
  });

  it('accepts real calendar dates in two-digit years', () => {
    // Date.UTC maps years 0-99 onto 1900+year; the calendar check must not.
    expect(FindingValue.safeParse({ kind: 'date', value: '0050-06-15' }).success).toBe(true);
    expect(FindingValue.safeParse({ kind: 'date', value: '0050-02-30' }).success).toBe(false);
  });

  it('rejects blank text but never trims or reformats it', () => {
    expect(FindingValue.safeParse({ kind: 'text', value: '' }).success).toBe(false);
    expect(FindingValue.safeParse({ kind: 'text', value: '   ' }).success).toBe(false);
    const verbatim = FindingValue.parse({ kind: 'text', value: '  pad  ' });
    expect(verbatim).toEqual({ kind: 'text', value: '  pad  ' });
  });

  it('rejects blank list items while preserving item order', () => {
    expect(FindingValue.safeParse({ kind: 'list', value: ['a', ''] }).success).toBe(false);
    expect(FindingValue.safeParse({ kind: 'list', value: [' '] }).success).toBe(false);
    expect(FindingValue.safeParse({ kind: 'list', value: [] }).success).toBe(true);
    expect(FindingValue.parse({ kind: 'list', value: ['b', 'a'] })).toEqual({
      kind: 'list',
      value: ['b', 'a'],
    });
  });
});

describe('LegacyFindingValue', () => {
  it('still accepts the provisional encodings that research-result-1 snapshots used', () => {
    const values = [
      { kind: 'date', value: '2020-06-15T10:00:00Z' },
      { kind: 'date', value: '2020-06-15 10:00' },
      { kind: 'text', value: ' ' },
      { kind: 'list', value: [' '] },
    ];
    for (const value of values) {
      expect(LegacyFindingValue.safeParse(value).success, JSON.stringify(value)).toBe(true);
    }
  });

  it('rejects structural garbage exactly like the finalized schema', () => {
    expect(LegacyFindingValue.safeParse({ kind: 'number', value: '12' }).success).toBe(false);
    expect(LegacyFindingValue.safeParse({ kind: 'range', value: { min: 9, max: 1 } }).success).toBe(
      false,
    );
    expect(
      LegacyFindingValue.safeParse({ kind: 'location', value: { lat: 95, lon: 0 } }).success,
    ).toBe(false);
  });
});
