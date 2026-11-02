import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ZodError } from 'zod';
import {
  OutputValidationError,
  fieldCatalog,
  parseLegacyOutput,
  parseOutput,
  sponsorContractPath,
} from '../../src/schemas/index.js';

interface RawFact {
  fieldId: string;
  status: string;
  inputFactIds: string[];
  value?: unknown;
  sourceIds: string[];
  candidates: { value: unknown; sourceIds: string[] }[];
}

interface RawOutput {
  dossierPatches: { facts: RawFact[] }[];
  attemptedFieldIds: string[];
  remainingFieldIds: string[];
}

const EXTENDED_EXAMPLE_PATH = fileURLToPath(
  new URL('../../examples/team/output.extended.example.json', import.meta.url),
);

function exampleOutput(): RawOutput {
  return JSON.parse(readFileSync(sponsorContractPath('output.example.json'), 'utf8')) as RawOutput;
}

function extendedOutput(): RawOutput {
  return JSON.parse(readFileSync(EXTENDED_EXAMPLE_PATH, 'utf8')) as RawOutput;
}

function facts(output: RawOutput): RawFact[] {
  return output.dossierPatches[0]!.facts;
}

function fact(output: RawOutput, status: string): RawFact {
  return facts(output).find((candidate) => candidate.status === status)!;
}

function issuesOf(output: RawOutput): string[] {
  try {
    parseOutput(output);
  } catch (error) {
    if (error instanceof OutputValidationError) return error.issues;
    throw error;
  }
  return [];
}

describe('research output', () => {
  it('parses the sponsor output example', () => {
    expect(() => parseOutput(exampleOutput())).not.toThrow();
  });

  it('parses the team extended output example', () => {
    const statuses = new Set(
      parseOutput(extendedOutput()).dossierPatches[0]!.facts.map((f) => f.status),
    );
    expect([...statuses].sort()).toEqual(['derived', 'evidenced', 'not-applicable', 'unavailable']);
  });

  it('rejects a status outside the catalog, including the old internal names', () => {
    for (const status of ['supported', 'requires-customer-document', 'pending']) {
      const output = exampleOutput();
      fact(output, 'evidenced').status = status;
      expect(() => parseOutput(output), status).toThrow(ZodError);
    }
  });

  it('never returns not-researched as a finding status', () => {
    const output = exampleOutput();
    const notFound = fact(output, 'not-found');
    notFound.status = 'not-researched';
    expect(() => parseOutput(output)).toThrow(ZodError);
  });

  it('rejects a derived finding whose input fact is not in the output', () => {
    const output = extendedOutput();
    fact(output, 'derived').inputFactIds = ['assessment.land_value', 'parcel.apn'];
    expect(issuesOf(output)).toContainEqual(
      expect.stringContaining('input fact parcel.apn, which is not another finding'),
    );
  });

  it('rejects a derived finding that uses itself as an input fact', () => {
    const output = extendedOutput();
    const derived = fact(output, 'derived');
    derived.inputFactIds = [derived.fieldId];
    expect(issuesOf(output)).toContainEqual(
      expect.stringContaining('which is not another finding'),
    );
  });

  it('rejects a not-applicable finding whose input fact is not in the output', () => {
    const output = extendedOutput();
    fact(output, 'not-applicable').inputFactIds = ['parcel.apn'];
    expect(issuesOf(output)).toContainEqual(
      expect.stringContaining('input fact parcel.apn, which is not another finding'),
    );
  });

  it('rejects a fact that cites a source not in its patch', () => {
    const output = exampleOutput();
    fact(output, 'evidenced').sourceIds = ['nowhere'];
    expect(issuesOf(output)).toContainEqual(expect.stringContaining('unknown source nowhere'));
  });

  it('rejects a candidate that cites a source not in its patch', () => {
    const output = exampleOutput();
    fact(output, 'conflicting').candidates[0]!.sourceIds = ['nowhere'];
    expect(issuesOf(output)).toContainEqual(expect.stringContaining('unknown source nowhere'));
  });

  it('rejects an unknown fieldId', () => {
    const output = exampleOutput();
    fact(output, 'evidenced').fieldId = 'parcel.not_a_field';
    output.attemptedFieldIds.push('parcel.not_a_field');
    expect(issuesOf(output)).toContainEqual(expect.stringContaining('not in the catalog'));
  });

  it('rejects a field that is both attempted and remaining', () => {
    const output = exampleOutput();
    output.remainingFieldIds.push(output.attemptedFieldIds[0]!);
    expect(issuesOf(output)).toContainEqual(
      expect.stringContaining('both attempted and remaining'),
    );
  });

  it('rejects a finding for a field left unfinished in remainingFieldIds', () => {
    // A run stopped by its budget moves unfinished fields to remainingFieldIds;
    // none of them may also come back as a finding.
    const output = exampleOutput();
    const unfinished = fact(output, 'evidenced').fieldId;
    output.attemptedFieldIds = output.attemptedFieldIds.filter((id) => id !== unfinished);
    output.remainingFieldIds.push(unfinished);
    expect(issuesOf(output)).toContainEqual(
      expect.stringContaining(`fact ${unfinished} is not in attemptedFieldIds`),
    );
  });

  it('rejects a fact whose field was not attempted', () => {
    const output = exampleOutput();
    output.attemptedFieldIds = output.attemptedFieldIds.filter(
      (fieldId) => fieldId !== fact(output, 'evidenced').fieldId,
    );
    expect(issuesOf(output)).toContainEqual(expect.stringContaining('not in attemptedFieldIds'));
  });

  it('rejects the same field in more than one fact', () => {
    const output = exampleOutput();
    fact(output, 'not-found').fieldId = fact(output, 'evidenced').fieldId;
    expect(issuesOf(output)).toContainEqual(expect.stringContaining('more than one finding'));
  });

  it('rejects a value whose kind differs from the catalog', () => {
    const output = exampleOutput();
    const evidenced = fact(output, 'evidenced');
    expect(fieldCatalog.fields.find((field) => field.id === evidenced.fieldId)?.valueKind).toBe(
      'text',
    );
    evidenced.value = { kind: 'number', value: 12 };
    expect(issuesOf(output)).toContainEqual(expect.stringContaining('the catalog expects text'));
  });

  it('rejects a candidate value whose kind differs from the catalog', () => {
    const output = exampleOutput();
    fact(output, 'conflicting').candidates[1]!.value = { kind: 'boolean', value: true };
    expect(issuesOf(output)).toContainEqual(expect.stringContaining('the catalog expects text'));
  });

  it('reports shape errors as ZodError, not OutputValidationError', () => {
    const output = exampleOutput();
    fact(output, 'conflicting').candidates.pop();
    expect(() => parseOutput(output)).toThrow(ZodError);
  });
});

describe('finalized patch collections (PB-042)', () => {
  // `controls` is reserved by the sponsor format and never defined by it, so
  // the finalized contract pins it to the empty array the examples show.
  it('accepts the sponsor example with its empty controls and authority searches', () => {
    const output = parseOutput(exampleOutput());
    expect(output.dossierPatches[0]!.controls).toEqual([]);
    expect(output.dossierPatches[0]!.authoritySearches).toEqual([]);
  });

  it('rejects any controls content', () => {
    const output = exampleOutput();
    (output.dossierPatches[0] as unknown as { controls: unknown[] }).controls = [
      { invented: true },
    ];
    expect(() => parseOutput(output)).toThrow(/controls has no stakeholder-defined content/);
  });

  it('parses a populated, explicitly-sourced authority search', () => {
    const output = exampleOutput();
    (
      output.dossierPatches[0] as unknown as {
        authoritySearches: unknown[];
      }
    ).authoritySearches = [
      {
        name: 'Example County Recorder',
        query: 'grantor-grantee index by APN 0123-456-789',
        found: false,
        jurisdiction: 'US-CA',
        authority: 'primary-document',
        authorityLevel: 'county',
      },
    ];
    const parsed = parseOutput(output);
    expect(parsed.dossierPatches[0]!.authoritySearches[0]).toEqual({
      name: 'Example County Recorder',
      query: 'grantor-grantee index by APN 0123-456-789',
      found: false,
      jurisdiction: 'US-CA',
      authority: 'primary-document',
      authorityLevel: 'county',
    });
  });

  it.each([
    ['missing name', { query: 'q', found: true }],
    ['missing query', { name: 'n', found: true }],
    ['missing found', { name: 'n', query: 'q' }],
    ['unknown extra key', { name: 'n', query: 'q', found: true, url: 'https://x.test' }],
    ['unknown authority classification', { name: 'n', query: 'q', found: true, authority: 'law' }],
    ['unknown authority level', { name: 'n', query: 'q', found: true, authorityLevel: 'galactic' }],
  ])('rejects an invalid authority search: %s', (_label, entry) => {
    const output = exampleOutput();
    (
      output.dossierPatches[0] as unknown as {
        authoritySearches: unknown[];
      }
    ).authoritySearches = [entry];
    expect(() => parseOutput(output)).toThrow(ZodError);
  });
});

describe('finalized finding placement (PB-042)', () => {
  it('rejects candidates on a finding that is not conflicting', () => {
    const output = exampleOutput();
    const evidenced = fact(output, 'evidenced');
    evidenced.candidates.push({
      value: { kind: 'text', value: '0123-456-789' },
      sourceIds: ['county-assessor'],
    });
    expect(issuesOf(output)).toContainEqual(
      expect.stringContaining('carries candidates without conflicting status'),
    );
  });

  it('rejects a conflicting finding whose sourceIds drop a candidate citation', () => {
    const output = exampleOutput();
    fact(output, 'conflicting').sourceIds = ['city-zoning-map'];
    expect(issuesOf(output)).toContainEqual(
      expect.stringContaining('sourceIds must retain all candidate citations'),
    );
  });

  it('rejects input facts on a status that does not define them', () => {
    const output = exampleOutput();
    fact(output, 'evidenced').inputFactIds = ['land_use.base_zoning_code'];
    expect(issuesOf(output)).toContainEqual(
      expect.stringContaining('carries input facts without derived or not-applicable status'),
    );
  });

  it('still accepts input facts on derived and not-applicable findings', () => {
    expect(() => parseOutput(extendedOutput())).not.toThrow();
  });

  it('keeps validating legacy snapshots without the finalized placement rules', () => {
    // A provisional-era shape that PB-019 accepted and must stay readable:
    // blank-looking text and unrestricted collections.
    const legacy = exampleOutput();
    (fact(legacy, 'evidenced') as unknown as { value: unknown }).value = {
      kind: 'text',
      value: ' ',
    };
    (
      legacy.dossierPatches[0] as unknown as {
        authoritySearches: unknown[];
        controls: unknown[];
      }
    ).authoritySearches = [{ anything: 'goes' }];
    expect(() => parseLegacyOutput(legacy)).not.toThrow();
    expect(() => parseOutput(legacy as unknown as RawOutput)).toThrow();
  });
});
