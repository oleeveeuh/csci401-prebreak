import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseOutput, sponsorContractPath } from '../../src/schemas/index.js';

function fixturePath(name: string): URL {
  return new URL(`../fixtures/pb-006/${name}`, import.meta.url);
}

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(fixturePath(name), 'utf8'));
}

describe('PB-006 shared result fixtures', () => {
  it.each([
    'result-valid-sponsor-partial.json',
    'result-valid-synthetic-complete.json',
    'result-valid-conflicting-finding.json',
  ])('accepts %s through the public result validator', (name) => {
    expect(() => parseOutput(fixture(name))).not.toThrow();
  });

  it.each([
    ['result-invalid-dangling-source.json', /cites unknown source nonexistent-source/],
    ['result-invalid-wrong-value-kind.json', /catalog expects text/],
    ['result-invalid-progress-mismatch.json', /both attempted and remaining/],
  ] as const)('rejects %s for its documented reason', (name, reason) => {
    expect(() => parseOutput(fixture(name))).toThrow(reason);
  });
});

describe('PB-006 sponsor fixture provenance', () => {
  it.each([
    ['request-valid-sponsor.json', 'input.example.json'],
    ['result-valid-sponsor-partial.json', 'output.example.json'],
  ] as const)('keeps the data in %s identical to the supplied %s', (name, source) => {
    // Fixture formatting may differ; every supplied JSON value must survive.
    expect(fixture(name)).toStrictEqual(
      JSON.parse(readFileSync(sponsorContractPath(source), 'utf8')),
    );
  });
});
