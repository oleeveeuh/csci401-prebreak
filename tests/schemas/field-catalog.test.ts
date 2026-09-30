import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import {
  AUTHORITY_LEVELS,
  FIELD_CATALOG_PATH,
  FINDING_STATUSES,
  FieldCatalog,
  VALUE_KINDS,
  fieldCatalog,
  getField,
  isKnownFieldId,
  requestedFieldLookup,
  sponsorContractPath,
} from '../../src/schemas/index.js';

function readSponsorJson(fileName: string): unknown {
  return JSON.parse(readFileSync(sponsorContractPath(fileName), 'utf8'));
}

function rawCatalog(): FieldCatalog {
  return JSON.parse(readFileSync(FIELD_CATALOG_PATH, 'utf8')) as FieldCatalog;
}

describe('sponsor field catalog', () => {
  it('has fieldCount fields, all 139 of them', () => {
    expect(fieldCatalog.fieldCount).toBe(139);
    expect(fieldCatalog.fields).toHaveLength(fieldCatalog.fieldCount);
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

describe('field lookups', () => {
  it('finds a known field and rejects an unknown one', () => {
    expect(getField('parcel.apn')).toMatchObject({ domain: 'parcel', valueKind: 'text' });
    expect(getField('parcel.nope')).toBeUndefined();
    expect(isKnownFieldId('parcel.apn')).toBe(true);
    expect(isKnownFieldId('parcel.nope')).toBe(false);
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

  it('rejects a finding status list that drifted from the TS declaration', () => {
    const raw = rawCatalog();
    raw.findingStatuses = raw.findingStatuses.filter((status) => status !== 'derived');
    expect(FieldCatalog.safeParse(raw).success).toBe(false);
  });
});
