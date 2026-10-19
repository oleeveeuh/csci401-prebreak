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
