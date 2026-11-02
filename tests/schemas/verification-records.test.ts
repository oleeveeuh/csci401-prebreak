import { describe, expect, it } from 'vitest';
import type { ScoutFindings } from '../../src/schemas/scout-findings.js';
import { parseScoutFindings } from '../../src/schemas/scout-findings.js';
import {
  parseVerificationAssessment,
  VerificationAssessment,
} from '../../src/schemas/verification.js';

const validFindings: ScoutFindings = {
  recordVersion: 1,
  findingsId: 'findings-1',
  taskId: 'task-1',
  question: 'Which code section governs rear setbacks?',
  scoutedBy: 'zoning-scout',
  sourceCandidates: [
    {
      candidateId: 'cand-1',
      citation: 'Testville Municipal Code 18.20.030',
      publisher: 'City of Testville',
      authority: 'municipal-code',
      jurisdiction: 'US-CA-Testville',
      relevance: 'Contains the rear-yard setback table.',
      retrievedOn: '2026-10-16',
    },
  ],
  openQuestions: [],
  createdAt: '2026-10-16T00:00:00.000Z',
  fieldIds: ['land_use.base_zoning_code'],
  completion: 'complete',
  limitations: [],
  failures: [],
};

const validAssessment: VerificationAssessment = {
  recordVersion: 1,
  assessmentId: 'assess-1',
  taskId: 'task-1',
  subjectPacketId: 'packet-1',
  verdict: 'needs-review',
  checks: [
    { checkId: 'check-1', method: 'derivation-recomputed', passed: true },
    {
      checkId: 'check-2',
      method: 'passage-support',
      passed: false,
      note: 'Passage does not name the district.',
    },
  ],
  assessedBy: 'verification',
  createdAt: '2026-10-16T00:00:00.000Z',
};

describe('ScoutFindings', () => {
  it('accepts a valid record', () => {
    expect(() => parseScoutFindings(validFindings)).not.toThrow();
  });

  it('accepts open questions with no candidates', () => {
    expect(() =>
      parseScoutFindings({
        ...validFindings,
        sourceCandidates: [],
        openQuestions: [
          { questionId: 'q-1', question: 'Is the code online?', blocker: 'No public URL found.' },
        ],
      }),
    ).not.toThrow();
  });

  it('rejects a record with neither candidates nor open questions', () => {
    expect(() =>
      parseScoutFindings({ ...validFindings, sourceCandidates: [], openQuestions: [] }),
    ).toThrow(/neither source candidates nor open questions/);
  });

  it('rejects repeated candidate ids', () => {
    expect(() =>
      parseScoutFindings({
        ...validFindings,
        sourceCandidates: [validFindings.sourceCandidates[0]!, validFindings.sourceCandidates[0]!],
      }),
    ).toThrow(/repeat a candidate id/);
  });

  it('rejects unknown fields and a wrong record version', () => {
    expect(() => parseScoutFindings({ ...validFindings, surprise: true })).toThrow();
    expect(() => parseScoutFindings({ ...validFindings, recordVersion: 2 })).toThrow();
  });
});

describe('ScoutFindings (PB-037 case-scout extensions)', () => {
  it('still parses a pre-PB-037 record that carries none of the new fields', () => {
    const record = {
      recordVersion: 1,
      findingsId: 'findings-old',
      taskId: 'task-1',
      question: 'Which code section governs rear setbacks?',
      scoutedBy: 'zoning-scout',
      sourceCandidates: [],
      openQuestions: [
        { questionId: 'q-1', question: 'Is the code online?', blocker: 'No public URL found.' },
      ],
      createdAt: '2026-10-16T00:00:00.000Z',
    };
    const parsed = parseScoutFindings(record);
    expect(parsed.completion).toBe('complete'); // defaulted, never absent
    expect(parsed.fieldIds).toEqual([]);
    expect(parsed.limitations).toEqual([]);
    expect(parsed.failures).toEqual([]);
    expect(parsed.assignmentSha256).toBeUndefined();
  });

  it('defaults every PB-037 field on a full parse', () => {
    const old = {
      recordVersion: validFindings.recordVersion,
      findingsId: validFindings.findingsId,
      taskId: validFindings.taskId,
      question: validFindings.question,
      scoutedBy: validFindings.scoutedBy,
      sourceCandidates: validFindings.sourceCandidates,
      openQuestions: validFindings.openQuestions,
      createdAt: validFindings.createdAt,
    };
    const parsed = parseScoutFindings(old);
    expect(parsed.completion).toBe('complete');
    expect(parsed.fieldIds).toEqual([]);
    expect(parsed.limitations).toEqual([]);
    expect(parsed.failures).toEqual([]);
  });

  it('accepts an explicit limited record whose honesty lives in its limitations', () => {
    expect(() =>
      parseScoutFindings({
        ...validFindings,
        sourceCandidates: [],
        completion: 'limited',
        limitations: ['the assignment budget ran out before any source could be verified'],
      }),
    ).not.toThrow();
  });

  it('accepts an explicit unresolved record with a failure entry', () => {
    expect(() =>
      parseScoutFindings({
        ...validFindings,
        sourceCandidates: [],
        openQuestions: [],
        completion: 'unresolved',
        limitations: [],
        failures: [{ attempted: 'fetch the municipal code', reason: 'the host was unreachable' }],
      }),
    ).not.toThrow();
  });

  it('still rejects a record with no work and no explicit wall', () => {
    expect(() =>
      parseScoutFindings({
        ...validFindings,
        sourceCandidates: [],
        openQuestions: [],
        completion: 'limited',
        limitations: [],
        failures: [],
      }),
    ).toThrow(/neither source candidates nor open questions/);
  });

  it('rejects an unknown completion state and a malformed failure', () => {
    expect(() => parseScoutFindings({ ...validFindings, completion: 'finished' })).toThrow();
    expect(() =>
      parseScoutFindings({
        ...validFindings,
        failures: [{ attempted: '', reason: 'why' }],
      }),
    ).toThrow();
  });
});

describe('VerificationAssessment', () => {
  it('accepts a valid record', () => {
    expect(() => parseVerificationAssessment(validAssessment)).not.toThrow();
  });

  it("rejects 'verified' with a failed check", () => {
    expect(() => parseVerificationAssessment({ ...validAssessment, verdict: 'verified' })).toThrow(
      /failed/,
    );
  });

  it("rejects 'rejected' with no failed check", () => {
    const allPassed = validAssessment.checks.map((c) => ({ ...c, passed: true }));
    expect(() =>
      parseVerificationAssessment({ ...validAssessment, verdict: 'rejected', checks: allPassed }),
    ).toThrow(/no check failed/);
  });

  it("accepts 'verified' only when every check passed", () => {
    const allPassed = validAssessment.checks.map((c) => ({ ...c, passed: true }));
    expect(() =>
      parseVerificationAssessment({ ...validAssessment, verdict: 'verified', checks: allPassed }),
    ).not.toThrow();
  });

  it('rejects repeated check ids and empty check lists', () => {
    expect(() =>
      parseVerificationAssessment({
        ...validAssessment,
        checks: [validAssessment.checks[0]!, validAssessment.checks[0]!],
      }),
    ).toThrow(/repeats a check id/);
    expect(() => parseVerificationAssessment({ ...validAssessment, checks: [] })).toThrow();
  });

  it('carries verdicts, not facts: the schema has no place for adopted values', () => {
    const keys = Object.keys(VerificationAssessment.shape);
    expect(keys).not.toContain('value');
    expect(keys).not.toContain('proposedFacts');
    expect(keys).not.toContain('facts');
  });
});

// ---------------------------------------------------------------------------
// PB-038: the deterministic claim-verification record and its bridge onto
// the advisory assessment contract above.
// ---------------------------------------------------------------------------
import {
  assessmentForSubject,
  claimVerificationId,
  parseClaimVerificationRecord,
  verificationVerdictFor,
  type ClaimVerificationRecord,
  type SubjectVerification,
} from '../../src/schemas/verification.js';

const passedCheck = {
  checkId: 'fact-1#verbatim',
  method: 'passage-support' as const,
  passed: true,
};
const failedCheck = {
  checkId: 'fact-1#review',
  method: 'passage-support' as const,
  passed: false,
  note: 'support review found the passage insufficient',
};

function subject(overrides: Partial<SubjectVerification> = {}): SubjectVerification {
  return {
    subjectId: 'land_use.base_zoning_code',
    packetIds: ['packet-1'],
    resolutionStatus: 'evidenced',
    verdict: 'verified',
    candidates: [
      {
        evidenceId: 'fact-1',
        factId: 'fact-1',
        sourceId: 'docsrc-1',
        locator: 'document:notes;sha256:' + 'a'.repeat(64) + ';line:1',
        lowConfidenceOcr: false,
        verdict: 'verified',
        checks: [passedCheck],
      },
    ],
    conflicts: [],
    checks: [],
    notes: [],
    ...overrides,
  };
}

function record(overrides: Partial<ClaimVerificationRecord> = {}): ClaimVerificationRecord {
  return {
    formatVersion: 'claim-verification-1',
    recordVersion: 1,
    verificationId: 'claim-verify-0123456789abcdef',
    taskId: 'task-1',
    stateSha256: 'b'.repeat(64),
    extractionPath: `research/extractions/extraction-${'c'.repeat(64)}.json`,
    ocrPath: null,
    typedValueMappings: [],
    reviewer: { name: 'stub-reviewer', version: '1' },
    verifiedOn: '2026-11-01',
    subjects: [subject()],
    counts: { subjects: 1, verified: 1, unsupported: 0, contradicted: 0, unverifiable: 0 },
    unresolvedSourceIds: [],
    limitations: [],
    ...overrides,
  };
}

describe('ClaimVerificationRecord (PB-038)', () => {
  it('accepts a consistent record', () => {
    expect(() => parseClaimVerificationRecord(record())).not.toThrow();
  });

  it('rejects counts that do not match the subjects', () => {
    expect(() =>
      parseClaimVerificationRecord(
        record({
          counts: { subjects: 1, verified: 0, unsupported: 0, contradicted: 0, unverifiable: 1 },
        }),
      ),
    ).toThrow(/counts/);
    expect(() =>
      parseClaimVerificationRecord(
        record({ subjects: [subject(), subject({ subjectId: 'parcel.apn' })] }),
      ),
    ).toThrow(/do not add up|counts/);
  });

  it("rejects 'verified' with a failed check anywhere in the subject", () => {
    expect(() =>
      parseClaimVerificationRecord(record({ subjects: [subject({ checks: [failedCheck] })] })),
    ).toThrow(/failed/);
  });

  it('rejects a non-verified verdict with no failed check', () => {
    expect(() =>
      parseClaimVerificationRecord(
        record({
          subjects: [subject({ verdict: 'unverifiable' })],
          counts: { subjects: 1, verified: 0, unsupported: 0, contradicted: 0, unverifiable: 1 },
        }),
      ),
    ).toThrow(/no check failed/);
  });

  it('rejects repeated check ids and repeated facts inside a subject', () => {
    expect(() =>
      parseClaimVerificationRecord(
        record({
          subjects: [subject({ checks: [{ ...passedCheck }] })],
        }),
      ),
    ).toThrow(/repeats check/);
    expect(() =>
      parseClaimVerificationRecord(
        record({
          subjects: [
            subject({
              candidates: [
                subject().candidates[0]!,
                { ...subject().candidates[0]!, evidenceId: 'fact-2' },
              ],
            }),
          ],
        }),
      ),
    ).toThrow(/repeats fact/);
  });

  it('rejects a verified candidate with failed checks and an unverifiable one without', () => {
    expect(() =>
      parseClaimVerificationRecord(
        record({
          subjects: [
            subject({
              candidates: [{ ...subject().candidates[0]!, checks: [failedCheck] }],
            }),
          ],
        }),
      ),
    ).toThrow();
    expect(() =>
      parseClaimVerificationRecord(
        record({
          subjects: [
            subject({
              verdict: 'unverifiable',
              candidates: [{ ...subject().candidates[0]!, verdict: 'unverifiable' }],
            }),
          ],
        }),
      ),
    ).toThrow();
  });

  it('derives the verification id purely from the recorded inputs', () => {
    const inputs = {
      taskId: 'task-1',
      stateSha256: 'b'.repeat(64),
      extractionPath: `research/extractions/extraction-${'c'.repeat(64)}.json`,
      ocrPath: null,
      typedValueMappings: [],
      reviewer: { name: 'stub-reviewer', version: '1' } as const,
      verifiedOn: '2026-11-01',
    };
    expect(claimVerificationId(inputs)).toBe(claimVerificationId(inputs));
    expect(claimVerificationId(inputs)).toMatch(/^claim-verify-[0-9a-f]{16}$/);
    expect(claimVerificationId({ ...inputs, verifiedOn: '2026-11-02' })).not.toBe(
      claimVerificationId(inputs),
    );
    expect(claimVerificationId({ ...inputs, reviewer: null })).not.toBe(
      claimVerificationId(inputs),
    );
  });

  it('bridges onto the advisory verdict contract', () => {
    expect(verificationVerdictFor('verified')).toBe('verified');
    expect(verificationVerdictFor('unsupported')).toBe('rejected');
    expect(verificationVerdictFor('contradicted')).toBe('rejected');
    expect(verificationVerdictFor('unverifiable')).toBe('needs-review');
  });

  it('builds an advisory assessment for packet-backed subjects only', () => {
    const verified = parseClaimVerificationRecord(record());
    const assessment = assessmentForSubject(verified, verified.subjects[0]!);
    expect(assessment).toBeDefined();
    expect(assessment!.verdict).toBe('verified');
    expect(assessment!.subjectPacketId).toBe('packet-1');
    expect(assessment!.taskId).toBe('task-1');
    expect(() => parseVerificationAssessment(assessment!)).not.toThrow();

    const contradicted = parseClaimVerificationRecord(
      record({
        subjects: [
          subject({
            verdict: 'contradicted',
            candidates: [
              {
                ...subject().candidates[0]!,
                verdict: 'contradicted',
                checks: [
                  {
                    checkId: 'fact-1#review',
                    method: 'passage-support' as const,
                    passed: false,
                    note: 'the passage supports an incompatible value',
                  },
                ],
              },
            ],
          }),
        ],
        counts: { subjects: 1, verified: 0, unsupported: 0, contradicted: 1, unverifiable: 0 },
      }),
    );
    const contradictedAssessment = assessmentForSubject(contradicted, contradicted.subjects[0]!);
    expect(contradictedAssessment!.verdict).toBe('rejected');
    // Unpacked evidence has no packet, so there is no assessment to build.
    const unpacked = parseClaimVerificationRecord(
      record({
        subjects: [subject({ packetIds: [], resolutionStatus: undefined })],
      }),
    );
    expect(assessmentForSubject(unpacked, unpacked.subjects[0]!)).toBeUndefined();
  });
});
