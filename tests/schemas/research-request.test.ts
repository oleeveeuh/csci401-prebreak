import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  createRequestedFieldLookup,
  parseResearchRequest,
  ResearchRequest,
  requestedFieldLookup,
  fieldCatalog,
} from '../../src/schemas/index.js';

const example: unknown = JSON.parse(readFileSync('examples/sponsor/input.example.json', 'utf8'));
const catalogData: unknown = JSON.parse(
  readFileSync('examples/sponsor/site-dossier-catalog.v1.json', 'utf8'),
);
const lookup = createRequestedFieldLookup(catalogData);
const input = () => ResearchRequest.parse(structuredClone(example));

describe('standalone research request', () => {
  it('accepts the actual sponsor request unchanged without legacy project requirements', () => {
    const parsed = parseResearchRequest(example, lookup);
    expect(parsed).toEqual(example);
    expect(parsed).not.toHaveProperty('targetUnits');
    expect(parsed).not.toHaveProperty('projectType');
    expect(parsed).not.toHaveProperty('projectId');
    expect(lookup.fieldIds.size).toBe(139);
    expect(parsed.requestedFieldIds).toHaveLength(5);
  });

  it('retains APN formatting, explicit unknowns, context extensions and opaque findings', () => {
    const request = {
      ...input(),
      subject: { apn: '0000-001-00', address: null, county: 'Example County' },
      projectContext: {
        notes: ['Keep both claims.'],
        proposedUnits: 12,
        applicantClaims: { acreage: 1.25 },
      },
      existingFindings: [
        { fieldId: 'parcel.apn', extra: { candidates: [null, { value: '0000-001-00' }] } },
        ['unconfirmed shape'],
        null,
      ],
      extension: { retained: true },
    };
    expect(parseResearchRequest(request, lookup)).toEqual(request);
  });

  it.each([
    [{ address: 'A supplied address' }],
    [{ apn: '000-001' }],
    [{ coordinates: { lat: 0, lon: 0 } }],
  ])('accepts a provisional minimal locator: %j', (subject) => {
    expect(
      parseResearchRequest({ ...input(), subject, projectContext: {} }, lookup).subject,
    ).toEqual(subject);
  });

  it.each([
    [{ version: 2 }, /version/],
    [{ taskId: ' ' }, /taskId/],
    [{ objective: '' }, /objective/],
    [{ subject: { apn: 123 } }, /apn/],
    [{ subject: {} }, /property locator/],
    [{ subject: { coordinates: { lat: 91, lon: 0 } } }, /lat/],
    [{ projectContext: { notes: 'not an array' } }, /notes/],
    [{ requestedFieldIds: [] }, /requestedFieldIds/],
    [{ requestedFieldIds: ['parcel.typo'] }, /unknown field ID.*parcel.typo/],
    [{ requestedFieldIds: ['parcel.apn', 'parcel.apn'] }, /duplicate field ID/],
    [{ existingFindings: {} }, /existingFindings/],
    [{ documents: {} }, /documents/],
  ])('rejects malformed request %j with a useful reason', (changes, error) => {
    expect(() => parseResearchRequest({ ...input(), ...changes }, lookup)).toThrow(error);
  });

  it('does not silently default missing top-level fields', () => {
    const { existingFindings: _findings, ...missing } = input();
    expect(() => parseResearchRequest(missing, lookup)).toThrow(/existingFindings/);
  });

  it.each([
    '../outside.pdf',
    '/absolute.pdf',
    'C:/file.pdf',
    'C:\\file.pdf',
    '\\\\server\\file.pdf',
    'documents/../file.pdf',
    'documents//file.pdf',
  ])('rejects unsafe document reference %s', (path) => {
    const request = input();
    request.documents[0]!.path = path;
    expect(() => parseResearchRequest(request, lookup)).toThrow(/input-bundle path/);
  });

  it('rejects ambiguous duplicate document IDs', () => {
    const request = input();
    request.documents.push({ ...request.documents[0]!, path: 'documents/another.pdf' });
    expect(() => parseResearchRequest(request, lookup)).toThrow(/duplicate document ID/);
  });

  it('does not drop non-JSON properties from findings or extensions', () => {
    expect(() =>
      parseResearchRequest({ ...input(), existingFindings: [{ callback: () => 1 }] }, lookup),
    ).toThrow();
    expect(() => parseResearchRequest({ ...input(), extension: undefined }, lookup)).toThrow();
  });
});

describe('PB-005 catalog integration', () => {
  it('uses the full PB-005 lookup by default, including fields outside the sponsor example', () => {
    const requestedFieldIds = fieldCatalog.fields.map((field) => field.id);
    expect(parseResearchRequest({ ...input(), requestedFieldIds }).requestedFieldIds).toEqual(
      requestedFieldIds,
    );
    expect(parseResearchRequest(example)).toEqual(
      parseResearchRequest(example, requestedFieldLookup),
    );
    expect(() => parseResearchRequest({ ...input(), requestedFieldIds: ['parcel.typo'] })).toThrow(
      /unknown field ID/,
    );
  });

  it('rejects old fixture rows instead of using a development fallback', () => {
    expect(() => createRequestedFieldLookup({ rows: [{ rowId: 'dev-fixture-1' }] })).toThrow();
  });
  it('requires full PB-005 validation when creating a lookup from custom JSON', () => {
    const fields = fieldCatalog.fields.map((field) => ({ ...field }));
    expect(() => createRequestedFieldLookup({ ...fieldCatalog, fieldCount: 1 })).toThrow(
      /declares/,
    );
    expect(() =>
      createRequestedFieldLookup({ ...fieldCatalog, fields: [fields[0], ...fields.slice(0, -1)] }),
    ).toThrow(/duplicate field ID/);
    expect(() =>
      createRequestedFieldLookup({
        ...fieldCatalog,
        fields: [{ ...fields[0], valueKind: 'invented' }, ...fields.slice(1)],
      }),
    ).toThrow(/valueKind/);
    expect(() =>
      createRequestedFieldLookup({ ...fieldCatalog, findingStatuses: ['supported'] }),
    ).toThrow(/findingStatuses/);
    expect(() => (lookup.fieldIds as Set<string>).add('invented.field')).toThrow(/read-only/);
  });
});
