/**
 * PB-037 schema tests: the case-scout assignment contract, its deterministic
 * identities, and the assignment cross-checks a scout reply must pass.
 */
import { describe, expect, it } from 'vitest';
import {
  CaseScoutAssignment,
  SCOUT_EXPECTED_RESULT,
  ScoutFindingsValidationError,
  parseScoutFindingsForAssignment,
  scoutAssignmentTask,
  scoutAssignmentTaskId,
  scoutFindingsId,
  scoutSourceId,
  validateScoutFindingsForAssignment,
} from '../../src/schemas/scout-assignment.js';
import type { ScoutFindings } from '../../src/schemas/scout-findings.js';
import { defaultBudgetLimits } from '../../src/orchestration/budget-controller.js';

const AT = '2026-10-25T00:00:00.000Z';
const TASK_ID = '11111111-1111-4111-8111-111111111111';

export const validAssignment = {
  formatVersion: 'case-scout-assignment-1',
  taskId: TASK_ID,
  role: 'zoning-scout',
  question: 'What base zoning district applies to the parcel?',
  fieldIds: ['land_use.base_zoning_code'],
  tools: ['read', 'web_search'],
  expectedResult: SCOUT_EXPECTED_RESULT,
  budget: defaultBudgetLimits(),
  jurisdictions: ['City of Example'],
  retrievedOn: '2026-10-25',
  createdAt: AT,
};

const assignment = CaseScoutAssignment.parse(validAssignment);
const ASSIGNMENT_SHA = 'a'.repeat(64);

const baseFindings = (): ScoutFindings => ({
  recordVersion: 1,
  findingsId: scoutFindingsId(TASK_ID, 'zoning-scout', assignment.question),
  taskId: TASK_ID,
  question: assignment.question,
  scoutedBy: 'zoning-scout',
  sourceCandidates: [
    {
      candidateId: 'cand-1',
      citation: 'Example Municipal Code 18.20.030',
      publisher: 'City of Example',
      authority: 'municipal-code',
      relevance: 'Sets the base district for the parcel.',
      retrievedOn: '2026-10-25',
    },
  ],
  openQuestions: [],
  createdAt: AT,
  assignmentSha256: ASSIGNMENT_SHA,
  fieldIds: ['land_use.base_zoning_code'],
  completion: 'complete',
  limitations: [],
  failures: [],
});

describe('CaseScoutAssignment', () => {
  it('accepts a valid assignment', () => {
    expect(() => CaseScoutAssignment.parse(validAssignment)).not.toThrow();
  });

  it('rejects duplicate field IDs and duplicate tools', () => {
    expect(() => CaseScoutAssignment.parse({ ...validAssignment, fieldIds: ['a', 'a'] })).toThrow(
      /duplicate field ID/,
    );
    expect(() =>
      CaseScoutAssignment.parse({ ...validAssignment, tools: ['read', 'read'] }),
    ).toThrow(/duplicate tool/);
  });

  it('rejects a malformed tool name, a wrong format version, and a wrong expected result', () => {
    expect(() => CaseScoutAssignment.parse({ ...validAssignment, tools: ['Read'] })).toThrow();
    expect(() =>
      CaseScoutAssignment.parse({ ...validAssignment, formatVersion: 'case-scout-assignment-2' }),
    ).toThrow();
    expect(() =>
      CaseScoutAssignment.parse({ ...validAssignment, expectedResult: 'free-text' }),
    ).toThrow();
  });

  it('requires a valid budget on the assignment', () => {
    expect(() =>
      CaseScoutAssignment.parse({
        ...validAssignment,
        budget: { ...defaultBudgetLimits(), maxToolCalls: 0 },
      }),
    ).toThrow();
  });

  it('requires at least one field ID and one tool', () => {
    expect(() => CaseScoutAssignment.parse({ ...validAssignment, fieldIds: [] })).toThrow();
    expect(() => CaseScoutAssignment.parse({ ...validAssignment, tools: [] })).toThrow();
  });
});

describe('deterministic scout identities', () => {
  it('derives the findings ID from task, role, and question', () => {
    const first = scoutFindingsId(TASK_ID, 'zoning-scout', 'Q1');
    expect(first).toBe(scoutFindingsId(TASK_ID, 'zoning-scout', 'Q1'));
    expect(first).not.toBe(scoutFindingsId(TASK_ID, 'zoning-scout', 'Q2'));
    expect(first).not.toBe(scoutFindingsId(TASK_ID, 'document-scout', 'Q1'));
  });

  it('derives the per-field assignment task from the assignment', () => {
    const task = scoutAssignmentTask(assignment, 'land_use.base_zoning_code');
    expect(task.taskId).toBe(
      scoutAssignmentTaskId(
        TASK_ID,
        'land_use.base_zoning_code',
        'zoning-scout',
        assignment.question,
      ),
    );
    expect(task).toEqual(
      scoutAssignmentTask(CaseScoutAssignment.parse(validAssignment), 'land_use.base_zoning_code'),
    );
    expect(task.catalogRowId).toBe('land_use.base_zoning_code');
    expect(task.assignedRole).toBe('zoning-scout');
  });

  it('derives the source ID from candidate content, not key order', () => {
    const candidate = baseFindings().sourceCandidates[0]!;
    const reordered = {
      retrievedOn: candidate.retrievedOn,
      relevance: candidate.relevance,
      authority: candidate.authority,
      publisher: candidate.publisher,
      citation: candidate.citation,
      candidateId: candidate.candidateId,
    };
    expect(scoutSourceId(TASK_ID, candidate)).toBe(scoutSourceId(TASK_ID, reordered));
    expect(scoutSourceId(TASK_ID, candidate)).not.toBe(
      scoutSourceId(TASK_ID, { ...candidate, citation: 'Other citation' }),
    );
    expect(scoutSourceId(TASK_ID, candidate)).not.toBe(scoutSourceId('other-task', candidate));
  });
});

describe('validateScoutFindingsForAssignment', () => {
  it('accepts findings that echo the assignment exactly', () => {
    expect(() =>
      validateScoutFindingsForAssignment(baseFindings(), assignment, ASSIGNMENT_SHA),
    ).not.toThrow();
  });

  it('rejects a wrong task', () => {
    expect(() =>
      validateScoutFindingsForAssignment(
        { ...baseFindings(), taskId: 'other-task' },
        assignment,
        ASSIGNMENT_SHA,
      ),
    ).toThrow(ScoutFindingsValidationError);
  });

  it('rejects a widened or changed question', () => {
    expect(() =>
      validateScoutFindingsForAssignment(
        { ...baseFindings(), question: `${assignment.question} Also the overlay district.` },
        assignment,
        ASSIGNMENT_SHA,
      ),
    ).toThrow(/different question/);
  });

  it('rejects a foreign assignment hash', () => {
    expect(() =>
      validateScoutFindingsForAssignment(
        { ...baseFindings(), assignmentSha256: 'b'.repeat(64) },
        assignment,
        ASSIGNMENT_SHA,
      ),
    ).toThrow(/not this assignment/);
  });

  it('rejects a reply naming another role', () => {
    expect(() =>
      validateScoutFindingsForAssignment(
        { ...baseFindings(), scoutedBy: 'document-scout' },
        assignment,
        ASSIGNMENT_SHA,
      ),
    ).toThrow(/scoutedBy/);
  });

  it('rejects field IDs outside the assignment', () => {
    expect(() =>
      validateScoutFindingsForAssignment(
        { ...baseFindings(), fieldIds: ['land_use.base_zoning_code', 'parcel.apn'] },
        assignment,
        ASSIGNMENT_SHA,
      ),
    ).toThrow(/outside the assignment/);
  });

  it('rejects a reply that drops the field binding entirely', () => {
    expect(() =>
      validateScoutFindingsForAssignment(
        { ...baseFindings(), fieldIds: [] },
        assignment,
        ASSIGNMENT_SHA,
      ),
    ).toThrow(/at least one assigned field/);
  });

  it('rejects an invented or foreign findingsId', () => {
    expect(() =>
      validateScoutFindingsForAssignment(
        { ...baseFindings(), findingsId: 'scout-someone-elses-id' },
        assignment,
        ASSIGNMENT_SHA,
      ),
    ).toThrow(/findingsId must be the assignment's/);
  });

  it('rejects a wall-clock createdAt', () => {
    expect(() =>
      validateScoutFindingsForAssignment(
        { ...baseFindings(), createdAt: '2026-10-25T00:00:00.500Z' },
        assignment,
        ASSIGNMENT_SHA,
      ),
    ).toThrow(/createdAt/);
  });

  it('rejects dishonest completion claims', () => {
    expect(() =>
      validateScoutFindingsForAssignment(
        { ...baseFindings(), sourceCandidates: [] },
        assignment,
        ASSIGNMENT_SHA,
      ),
    ).toThrow(/"complete" requires at least one source candidate/);
    expect(() =>
      validateScoutFindingsForAssignment(
        {
          ...baseFindings(),
          // Candidates exist, but none can be stored: "complete" would promise
          // research the handoff could never deliver.
          sourceCandidates: [
            {
              candidateId: 'cand-1',
              citation: 'A blog post about zoning',
              relevance: 'Mentions the parcel but names no authority.',
            },
          ],
        },
        assignment,
        ASSIGNMENT_SHA,
      ),
    ).toThrow(/at least one candidate with complete provenance/);
    expect(() =>
      validateScoutFindingsForAssignment(
        {
          ...baseFindings(),
          sourceCandidates: [],
          completion: 'unresolved',
          openQuestions: [],
        },
        assignment,
        ASSIGNMENT_SHA,
      ),
    ).toThrow(/"unresolved" requires at least one open question/);
    expect(() =>
      validateScoutFindingsForAssignment(
        {
          ...baseFindings(),
          sourceCandidates: [],
          completion: 'limited',
          limitations: [],
          openQuestions: [],
        },
        assignment,
        ASSIGNMENT_SHA,
      ),
    ).toThrow(/"limited" must say what stopped it/);
  });

  it('collects every issue, not only the first', () => {
    try {
      validateScoutFindingsForAssignment(
        { ...baseFindings(), taskId: 'other', question: 'Changed' },
        assignment,
        ASSIGNMENT_SHA,
      );
      expect.unreachable();
    } catch (cause) {
      expect(cause).toBeInstanceOf(ScoutFindingsValidationError);
      const issues = (cause as ScoutFindingsValidationError).issues;
      expect(issues.some((issue) => issue.includes('task'))).toBe(true);
      expect(issues.some((issue) => issue.includes('question'))).toBe(true);
    }
  });

  it('parses and cross-validates unknown JSON', () => {
    const findings = baseFindings();
    expect(
      parseScoutFindingsForAssignment(
        JSON.parse(JSON.stringify(findings)),
        assignment,
        ASSIGNMENT_SHA,
      ),
    ).toEqual(findings);
    expect(() =>
      parseScoutFindingsForAssignment({ findings: 'nope' }, assignment, ASSIGNMENT_SHA),
    ).toThrow();
  });
});
