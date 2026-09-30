import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { ZodError } from 'zod';
import {
  OutputValidationError,
  fieldCatalog,
  parseOutput,
  sponsorContractPath,
} from '../../src/schemas/index.js';

interface RawFact {
  fieldId: string;
  status: string;
  value?: unknown;
  sourceIds: string[];
  candidates: { value: unknown; sourceIds: string[] }[];
}

interface RawOutput {
  dossierPatches: { facts: RawFact[] }[];
  attemptedFieldIds: string[];
  remainingFieldIds: string[];
}

function exampleOutput(): RawOutput {
  return JSON.parse(readFileSync(sponsorContractPath('output.example.json'), 'utf8')) as RawOutput;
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
