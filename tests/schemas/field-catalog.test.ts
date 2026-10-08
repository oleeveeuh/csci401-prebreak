import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import {
  AUTHORITY_LEVELS,
  AuthorityClassification,
  AuthorityLevel,
  FIELD_CATALOG_PATH,
  FINDING_STATUSES,
  FieldCatalog,
  VALUE_KINDS,
  catalogMetadata,
  fieldCatalog,
  getField,
  isKnownFieldId,
  requestedFieldLookup,
  sponsorContractPath,
} from '../../src/schemas/index.js';

function readSponsorJson(fileName: string): unknown {
  return JSON.parse(readFileSync(sponsorContractPath(fileName), 'utf8'));
}

// A mutable copy of the file, for building malformed catalogs.
type RawCatalog = {
  -readonly [K in keyof FieldCatalog]: FieldCatalog[K] extends readonly (infer T)[]
    ? { -readonly [P in keyof T]: T[P] }[]
    : FieldCatalog[K];
};

function rawCatalog(): RawCatalog {
  return JSON.parse(readFileSync(FIELD_CATALOG_PATH, 'utf8')) as RawCatalog;
}

// SHA-256 of each file exactly as the sponsor delivered it.
const SPONSOR_FILE_SHA256 = {
  'site-dossier-catalog.v1.json':
    'f0d7fca6cc422c6b384851a0c6ba07bad6fdfab6604ff8b850675b310d963ded',
  'input.example.json': 'e6a87eb3bb437f7ca202a35c12d744f6a8fea03e6dd9323f5da26d04d261fdf8',
  'output.example.json': 'a65710ec9cb13556a251b85771dce2a2e932f8c3fb1ca49a897dc8dc0e5ee524',
};

describe('sponsor field catalog', () => {
  it('has fieldCount fields, all 139 of them', () => {
    expect(fieldCatalog.fieldCount).toBe(139);
    expect(fieldCatalog.fields).toHaveLength(fieldCatalog.fieldCount);
  });

  it('gives every field exactly id, domain, label, and valueKind', () => {
    for (const field of rawCatalog().fields) {
      expect(Object.keys(field).sort(), field.id).toEqual(['domain', 'id', 'label', 'valueKind']);
    }
  });

  it('has unique field IDs', () => {
    const ids = fieldCatalog.fields.map((field) => field.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('prefixes every field ID with its domain', () => {
    for (const field of fieldCatalog.fields) {
      expect(field.id.startsWith(`${field.domain}.`), field.id).toBe(true);
    }
  });

  it('uses only declared value kinds', () => {
    for (const field of fieldCatalog.fields) {
      expect(fieldCatalog.valueKinds, field.id).toContain(field.valueKind);
    }
  });

  it('declares exactly the enums the TS types are built from', () => {
    const raw = rawCatalog();
    expect(raw.valueKinds).toEqual([...VALUE_KINDS]);
    expect(raw.findingStatuses).toEqual([...FINDING_STATUSES]);
    expect(raw.authorityLevels).toEqual([...AUTHORITY_LEVELS]);
  });
});

describe('authority levels', () => {
  it('accepts every level the catalog declares', () => {
    for (const level of AUTHORITY_LEVELS) {
      expect(AuthorityLevel.safeParse(level).success, level).toBe(true);
    }
  });

  it('stays separate from source classifications', () => {
    for (const classification of AuthorityClassification.options) {
      expect(AuthorityLevel.safeParse(classification).success, classification).toBe(false);
    }
  });
});

describe('sponsor contract files', () => {
  it.each(Object.entries(SPONSOR_FILE_SHA256))('%s is unmodified', (fileName, expected) => {
    // Hash with LF endings so a CRLF checkout made before .gitattributes still passes.
    const contents = readFileSync(sponsorContractPath(fileName), 'utf8').replace(/\r\n/g, '\n');
    const actual = createHash('sha256').update(contents).digest('hex');
    expect(
      actual,
      `examples/sponsor/${fileName} is stakeholder-controlled and must not be edited; ` +
        'a new contract version belongs in a new file',
    ).toBe(expected);
  });
});

describe('catalog immutability', () => {
  it('freezes the catalog, its arrays, and every field', () => {
    expect(Object.isFrozen(fieldCatalog)).toBe(true);
    expect(Object.isFrozen(fieldCatalog.fields)).toBe(true);
    expect(Object.isFrozen(fieldCatalog.valueKinds)).toBe(true);
    expect(fieldCatalog.fields.every((field) => Object.isFrozen(field))).toBe(true);
  });

  it('rejects writes at runtime', () => {
    const catalog = fieldCatalog as unknown as RawCatalog;
    expect(() => {
      catalog.fieldCount = 1;
    }).toThrow(TypeError);
    expect(() => catalog.fields.push(catalog.fields[0]!)).toThrow(TypeError);
    expect(() => {
      catalog.fields[0]!.label = 'changed';
    }).toThrow(TypeError);
    expect(() => {
      (getField('parcel.apn') as { label: string }).label = 'changed';
    }).toThrow(TypeError);
    expect(() => (requestedFieldLookup.fieldIds as Set<string>).add('x.y')).toThrow(TypeError);
    expect(() => (requestedFieldLookup.fieldIds as Set<string>).delete('parcel.apn')).toThrow(
      TypeError,
    );
    expect(() => {
      (catalogMetadata as { version: number }).version = 2;
    }).toThrow(TypeError);
    expect(fieldCatalog.fields).toHaveLength(139);
    expect(getField('parcel.apn')?.label).toBe('Assessor parcel number');
    expect(requestedFieldLookup.fieldIds.size).toBe(139);
  });
});

describe('field lookups', () => {
  it('finds a known field and rejects an unknown one', () => {
    expect(getField('parcel.apn')).toMatchObject({ domain: 'parcel', valueKind: 'text' });
    expect(getField('parcel.nope')).toBeUndefined();
    expect(isKnownFieldId('parcel.apn')).toBe(true);
    expect(isKnownFieldId('parcel.nope')).toBe(false);
  });

  it('exposes catalog version metadata', () => {
    expect(catalogMetadata).toEqual({
      id: 'prebreak-site-dossier',
      version: 1,
      fieldCount: 139,
    });
  });

  it('exposes a requested-field lookup for intake validation', () => {
    expect(requestedFieldLookup.catalogId).toBe(fieldCatalog.id);
    expect(requestedFieldLookup.catalogVersion).toBe(fieldCatalog.version);
    expect(requestedFieldLookup.fieldIds.size).toBe(139);
  });
});

describe('sponsor examples reference known fields', () => {
  it('input.example.json requests only known fields', () => {
    const input = z
      .object({ requestedFieldIds: z.array(z.string()).min(1) })
      .parse(readSponsorJson('input.example.json'));
    for (const id of input.requestedFieldIds) {
      expect(isKnownFieldId(id), id).toBe(true);
    }
  });

  it('output.example.json reports only known fields', () => {
    const output = z
      .object({
        dossierPatches: z.array(z.object({ facts: z.array(z.object({ fieldId: z.string() })) })),
        attemptedFieldIds: z.array(z.string()),
        remainingFieldIds: z.array(z.string()),
      })
      .parse(readSponsorJson('output.example.json'));
    const ids = [
      ...output.dossierPatches.flatMap((patch) => patch.facts.map((fact) => fact.fieldId)),
      ...output.attemptedFieldIds,
      ...output.remainingFieldIds,
    ];
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      expect(isKnownFieldId(id), id).toBe(true);
    }
  });
});

describe('FieldCatalog schema rejects a bad catalog', () => {
  it('rejects a fieldCount mismatch', () => {
    const raw = rawCatalog();
    raw.fields.pop();
    expect(FieldCatalog.safeParse(raw).success).toBe(false);
  });

  it('rejects a duplicate field ID', () => {
    const raw = rawCatalog();
    raw.fields[1] = { ...raw.fields[1]!, id: raw.fields[0]!.id };
    expect(FieldCatalog.safeParse(raw).success).toBe(false);
  });

  it('rejects a field ID outside its domain', () => {
    const raw = rawCatalog();
    raw.fields[0] = { ...raw.fields[0]!, id: 'title.apn' };
    expect(FieldCatalog.safeParse(raw).success).toBe(false);
  });

  it('rejects a field with no label, pointing at it', () => {
    const raw = rawCatalog();
    delete (raw.fields[0] as { label?: string }).label;
    const result = FieldCatalog.safeParse(raw);
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path)).toContainEqual(['fields', 0, 'label']);
  });

  it('rejects a field with an unknown value kind, pointing at it', () => {
    const raw = rawCatalog();
    (raw.fields[0] as { valueKind: string }).valueKind = 'currency';
    const result = FieldCatalog.safeParse(raw);
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path)).toContainEqual([
      'fields',
      0,
      'valueKind',
    ]);
  });

  it('rejects a finding status list that drifted from the TS declaration', () => {
    const raw = rawCatalog();
    raw.findingStatuses = raw.findingStatuses.filter((status) => status !== 'derived');
    expect(FieldCatalog.safeParse(raw).success).toBe(false);
  });
});
