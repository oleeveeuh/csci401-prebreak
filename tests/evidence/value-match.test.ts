/**
 * Review fix: verification matches a value only as a whole token, and a
 * number only as a number. A plain substring test let "1" verify against a
 * record reading "10", and a list item "R" against "PR overlay".
 */
import { describe, expect, it } from 'vitest';
import { carriesValue, containsNumber, containsValue } from '../../src/evidence/value-match.js';
import {
  verifySubjectClaims,
  type ClaimVerificationSupport,
  type SavedRecordReader,
} from '../../src/evidence/verify-claims.js';

describe('containsValue: whole tokens only', () => {
  it.each([
    ['10', '1', false],
    ['r-10', 'r-1', false],
    ['pr overlay', 'r', false],
    ['thirty-five (35) feet', '3', false],
    ['1/200 du per acre', '1/20', false],
    ['zoned r-2 medium density', 'r-2', true],
    ['maximum height: 35 feet.', '35 feet', true],
    ['uses: a, b and c', 'b', true],
    ['1 du per 1/20 or 1/640', '1/20', true],
    ['"quoted."', '"quoted."', true],
  ])('%j contains %j: %s', (text, value, expected) => {
    expect(containsValue(text, value)).toBe(expected);
  });

  it('never matches an empty value, and equality always carries', () => {
    expect(containsValue('anything', '')).toBe(false);
    expect(carriesValue('', '')).toBe(true);
    expect(carriesValue('r-1', 'r-1')).toBe(true);
  });
});

describe('containsNumber: numbers as numbers', () => {
  it.each([
    ['10,000 square feet', 10000, true],
    ['35 feet', 35, true],
    ['pages 1, 2', 2, true],
    ['lowest -5 degrees', -5, true],
    ['10 acres', 1, false],
    ['1.5 acres', 1, false],
    ['the r-10 zone', 10, false],
    ['the r-10 zone', -10, false],
    ['1,2', 1, false],
  ])('%j states %d: %s', (text, value, expected) => {
    expect(containsNumber(text, value)).toBe(expected);
  });

  it('never matches a value that is not finite', () => {
    expect(containsNumber('NaN Infinity', Number.NaN)).toBe(false);
    expect(containsNumber('Infinity', Number.POSITIVE_INFINITY)).toBe(false);
  });
});

// A saved-record subject: one packet, its facts, and a reader that re-derives
// each fact's value from its locator (no documents, no reviewer).
const AT = '2026-10-31T00:00:00.000Z';
const SOURCE = {
  sourceId: 'src-1',
  citation: 'county-gis:layer',
  publisher: 'County',
  authority: 'primary-document',
  retrievedOn: '2026-10-31',
};
const fact = (factId: string, value: string, locator: string) => ({
  factId,
  value,
  supportingPassage: value,
  supportingLocator: locator,
  sourceId: SOURCE.sourceId,
  claimType: 'document-extract',
  derivation: 'direct-source-quotation',
});
function subject(
  fieldId: string,
  facts: ReturnType<typeof fact>[],
  packetValue: string,
  typed: { evidenceId: string; value: unknown }[] = [],
  supersededPacketIds: string[] = [],
) {
  const task = {
    taskId: `t-${fieldId}`,
    catalogRowId: fieldId,
    question: 'q',
    jurisdictions: ['X'],
    assignedRole: 'document-researcher',
    createdAt: AT,
  };
  const support = {
    request: { requestedFieldIds: [fieldId], subject: { apn: '123' } },
    manifest: {},
    documents: new Map(),
    locators: new Map(),
    state: {
      sources: [SOURCE],
      assignments: [task],
      evidence: facts.map((f) => ({
        evidenceId: `ev-${f.factId}`,
        subjectId: fieldId,
        fact: f,
        confidence: 'medium',
        confidenceRationale: 'x',
        recordedAt: AT,
      })),
      conflicts: [],
      packets: [
        {
          packetId: 'p1',
          task,
          catalogRowId: fieldId,
          resolutionStatus: 'evidenced',
          value: packetValue,
          proposedFacts: facts,
          sources: [SOURCE],
          supportingPassages: [],
          conflicts: [],
          limitations: { inputLimitations: [] },
          authoritiesSearched: [],
          openQuestions: [],
        },
      ],
    },
  } as unknown as ClaimVerificationSupport;
  const byLocator = new Map(facts.map((f) => [f.supportingLocator, f.value]));
  const recordReader: SavedRecordReader = {
    name: 'stub-record-reader',
    version: '1',
    rederive: (request) => ({
      outcome: 'derived',
      value: byLocator.get(request.locator)!,
      recordId: 'rec',
      sha256: 'a'.repeat(64),
      rule: 'attr',
    }),
  };
  return verifySubjectClaims(fieldId, support, {
    typedValueMappings: typed,
    reviewer: null,
    recordReader,
    supersededPacketIds,
  } as unknown as Parameters<typeof verifySubjectClaims>[2]);
}
const anchor = (result: ReturnType<typeof subject>) =>
  result.checks.find((check) => check.checkId.endsWith('value-anchor'))!;

describe('verification: a value inside a longer value does not verify', () => {
  it('a packet value "1" is not anchored by a verified fact "10"', () => {
    const result = subject('parcel.gross_acres', [fact('f1', '10', 'OBJECTID 1')], '1');
    expect(anchor(result).passed).toBe(false);
    expect(result.verdict).not.toBe('verified');
  });

  it('a typed 1 is not found in a record reading 10, while 10000 is found in "10,000"', () => {
    const one = subject('parcel.gross_acres', [fact('f1', '10', 'OBJECTID 1')], '10', [
      { evidenceId: 'ev-f1', value: { kind: 'number', value: 1 } },
    ]);
    expect(one.candidates[0]!.verdict).toBe('unsupported');
    const formatted = subject(
      'parcel.gross_acres',
      [fact('f1', '10,000', 'OBJECTID 1')],
      '10,000',
      [{ evidenceId: 'ev-f1', value: { kind: 'number', value: 10000 } }],
    );
    expect(formatted.candidates[0]!.verdict).toBe('verified');
    expect(formatted.verdict).toBe('verified');
  });

  it('a list item "R" is not carried by a fact "PR overlay"', () => {
    const facts = [fact('f1', 'PR overlay', 'OBJECTID 1'), fact('f2', 'H overlay', 'OBJECTID 2')];
    const short = subject('land_use.overlay_zones', facts, JSON.stringify(['R', 'H']));
    expect(anchor(short)).toMatchObject({ passed: false });
    expect(anchor(short).note).toContain('"R"');
    expect(short.verdict).toBe('unsupported');
    const whole = subject(
      'land_use.overlay_zones',
      facts,
      JSON.stringify(['PR overlay', 'H overlay']),
    );
    expect(whole.verdict).toBe('verified');
  });
});

describe('verification: superseded packets', () => {
  it('never sets aside the last packet for a field, and says so', () => {
    const facts = [fact('f1', '10', 'OBJECTID 1')];
    const result = subject('parcel.gross_acres', facts, '10', [], ['p1']);
    expect(result.packetIds).toEqual(['p1']);
    expect(result.verdict).toBe('verified');
    expect(result.notes.join(' ')).toContain('none was set aside');
  });
});
