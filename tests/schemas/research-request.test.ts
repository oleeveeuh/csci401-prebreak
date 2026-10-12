import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createRequestedFieldLookup,
  parseResearchRequest,
  ResearchRequest,
  requestedFieldLookup,
  validateResearchRequest,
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

  it('retains APN formatting, explicit unknowns, context extensions and validated findings', () => {
    const existingFindings = [
      {
        fieldId: 'parcel.apn',
        status: 'evidenced',
        value: { kind: 'text', value: '0000-001-00' },
        sourceIds: ['county-assessor'],
        inputFactIds: [],
        candidates: [],
        documentTypes: [],
      },
    ];
    const request = {
      ...input(),
      subject: { apn: '0000-001-00', address: null, county: 'Example County' },
      projectContext: {
        notes: ['Keep both claims.'],
        proposedUnits: 12,
        applicantClaims: { acreage: 1.25 },
      },
      existingFindings,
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
    // Windows aliases: device names match on the stem before the first dot,
    // and trailing dots/spaces would silently read back as a different name.
    'documents/NUL.pdf',
    'nul.pdf',
    'documents/com1/x.pdf',
    'documents/aux.pdf',
    'documents/report.pdf.',
    'documents/report.pdf ',
    'documents/name..',
  ])('rejects unsafe document reference %s', (path) => {
    const request = input();
    request.documents[0]!.path = path;
    expect(() => parseResearchRequest(request, lookup)).toThrow(/input-bundle path/);
  });

  it('accepts near-miss names that are neither Windows-reserved nor dot/space-final', () => {
    const request = input();
    request.documents[0]!.path = 'documents/auxiliary/com10/notes v2.pdf';
    expect(parseResearchRequest(request, lookup).documents[0]!.path).toBe(
      'documents/auxiliary/com10/notes v2.pdf',
    );
  });

  it('rejects ambiguous duplicate document IDs', () => {
    const request = input();
    request.documents.push({ ...request.documents[0]!, path: 'documents/another.pdf' });
    expect(() => parseResearchRequest(request, lookup)).toThrow(/duplicate document ID/);
  });

  it('retains non-JSON extensions on the request but rejects them inside findings', () => {
    // Extension objects on the request survive; the schema does not prune them.
    expect(
      parseResearchRequest({ ...input(), extension: { retained: true } }, lookup).extension,
    ).toEqual({ retained: true });
    // A finding is a schema-validated record: values that are not findings
    // are rejected, not silently preserved as opaque JSON.
    expect(() =>
      parseResearchRequest({ ...input(), existingFindings: [{ callback: () => 1 }] }, lookup),
    ).toThrow();
    expect(() => parseResearchRequest({ ...input(), extension: undefined }, lookup)).toThrow();
  });

  it.each([
    [
      'an unknown status',
      {
        fieldId: 'parcel.apn',
        status: 'confirmed-by-rumor',
        value: { kind: 'text', value: '0000-001-00' },
        sourceIds: ['county-assessor'],
        inputFactIds: [],
        candidates: [],
        documentTypes: [],
      },
    ],
    [
      'a conflicting finding with fewer than two candidates',
      {
        fieldId: 'parcel.apn',
        status: 'conflicting',
        sourceIds: [],
        inputFactIds: [],
        candidates: [{ value: { kind: 'text', value: 'a' }, sourceIds: ['county-assessor'] }],
        documentTypes: [],
      },
    ],
    [
      'an unknown property on a finding',
      {
        fieldId: 'parcel.apn',
        status: 'evidenced',
        value: { kind: 'text', value: '0000-001-00' },
        extra: { invented: true },
        sourceIds: ['county-assessor'],
        inputFactIds: [],
        candidates: [],
        documentTypes: [],
      },
    ],
    [
      'an evidenced finding without sources',
      {
        fieldId: 'parcel.apn',
        status: 'evidenced',
        value: { kind: 'text', value: '0000-001-00' },
        sourceIds: [],
        inputFactIds: [],
        candidates: [],
        documentTypes: [],
      },
    ],
  ])('rejects a prior finding that violates the sponsor schema: %s', (_label, finding) => {
    expect(() =>
      parseResearchRequest({ ...input(), existingFindings: [finding] }, lookup),
    ).toThrow();
  });
});

describe('structured intake validation', () => {
  it('returns the parsed request unchanged when validation succeeds', () => {
    expect(validateResearchRequest(structuredClone(example), lookup)).toEqual({
      ok: true,
      request: example,
    });
  });

  it('returns every shape-validation issue with its field path instead of throwing', () => {
    const result = validateResearchRequest(
      {
        ...input(),
        version: 2,
        existingFindings: [{ fieldId: 'parcel.apn', status: 'invented' }],
      },
      lookup,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const paths = result.errors.map((error) => error.path.join('.'));
      expect(paths).toContain('version');
      expect(paths.some((path) => path.startsWith('existingFindings.0'))).toBe(true);
    }
  });

  it('reports catalog membership on top of a shape-valid request', () => {
    const result = validateResearchRequest(
      { ...input(), requestedFieldIds: ['parcel.typo'] },
      lookup,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.map((error) => error.path.join('.'))).toContain('requestedFieldIds.0');
    }
  });

  it('rejects exactly like the throwing API for an unknown field', () => {
    const request = { ...input(), requestedFieldIds: ['parcel.typo'] };
    expect(() => parseResearchRequest(request, lookup)).toThrow(/unknown field ID/);
    expect(validateResearchRequest(request, lookup).ok).toBe(false);
  });

  it('accepts every shared request-valid fixture (PB-006 contract)', () => {
    const fixtureDir = join('tests', 'fixtures', 'pb-006');
    const names = readdirSync(fixtureDir).filter((name) => name.startsWith('request-valid-'));
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      const fixture: unknown = JSON.parse(readFileSync(join(fixtureDir, name), 'utf8'));
      expect(validateResearchRequest(fixture, lookup), name).toMatchObject({ ok: true });
    }
  });

  it('rejects every shared request-invalid fixture for its documented reason', () => {
    const fixtureDir = join('tests', 'fixtures', 'pb-006');
    const invalidRequests: Array<[string, RegExp]> = [
      ['request-invalid-contract-version.json', /version/],
      ['request-invalid-unknown-field-id.json', /unknown field ID/],
    ];
    for (const [name, reason] of invalidRequests) {
      const fixture: unknown = JSON.parse(readFileSync(join(fixtureDir, name), 'utf8'));
      expect(() => parseResearchRequest(fixture, lookup), name).toThrow(reason);
    }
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
