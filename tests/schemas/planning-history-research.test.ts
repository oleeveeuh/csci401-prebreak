import { describe, expect, it } from 'vitest';
import {
  ComparableCriteria,
  PlanningHistoryAssignment,
  PlanningHistoryResearchResult,
  PlanningHistoryResearchValidationError,
  historyCaseKey,
  normalizeCaseRefKey,
  parsePlanningHistoryResearchResult,
  planningHistoryResearchTask,
  planningHistoryResearchTaskId,
  validatePlanningHistoryResearchResult,
  type HistoryCaseContext,
  type HistoryComparableContext,
  type PlanningHistoryResearchSupport,
} from '../../src/schemas/planning-history-research.js';

// ─── Fixture context, distilled the way the orchestration distills it ────────

const AT = '2026-10-28T12:00:00.000Z';

const CASE: HistoryCaseContext = {
  fieldId: 'history.entitlement_cases',
  caseRef: 'CUP-2019-004',
  description: 'Conditional use permit for a 24-unit apartment building',
  sourceIndex: 1,
  supportingPassage: 'CUP-2019-004 — 24-unit multifamily residential, 100 Main Street (fictional).',
  supportingLocator: 'case index row 3',
  outcome: {
    disposition: 'conditionally-approved',
    statedAs: 'Approved with conditions',
    decidedOn: '2019-06-12',
    decisionBody: 'Planning Commission',
    vote: '4-1',
    supportingPassage:
      'Motion to approve CUP-2019-004 subject to conditions carried 4-1 (fictional).',
    supportingLocator: 'minutes item 5B',
  },
  conditions: ['Provide 36 on-site parking spaces'],
  timeline: [{ event: 'decision', date: '2019-06-12' }],
  retainedUnits: {
    count: 4,
    supportingPassage: 'The existing four-unit building at the rear shall be retained (fictional).',
  },
  outcomeLabel: 'confirmed',
  evidenceId: 'evidence-1',
};

const COMPARABLE: HistoryComparableContext = {
  caseRef: 'DR-2021-117',
  description: '32-unit apartment project on a 1.1-acre site',
  sourceIndex: 4,
  supportingPassage: 'DR-2021-117 — 32 units, 2200 Oak Avenue (fictional).',
  outcome: {
    disposition: 'approved',
    statedAs: 'Approved',
    decidedOn: '2021-09-08',
    decisionBody: 'City Council',
    supportingPassage: 'Council approved DR-2021-117 on September 8, 2021 (fictional).',
  },
  conditions: ['Dedicate five units to low-income households'],
  timeline: [{ event: 'decision', date: '2021-09-08' }],
  jurisdiction: { name: 'Neighborton', level: 'city' },
  outcomeLabel: 'confirmed',
  sourceId: 'source-dr',
};

function assignment(over: Partial<PlanningHistoryAssignment> = {}): PlanningHistoryAssignment {
  return PlanningHistoryAssignment.parse({
    formatVersion: 'planning-history-research-assignment-1',
    taskId: 'phr-schema',
    role: 'planning-history-researcher',
    fieldIds: ['history.entitlement_cases'],
    objective: 'Structure the planning history',
    subject: {
      apn: '0123-456-789',
      address: null,
      jurisdiction: 'Example',
      county: null,
      state: 'CA',
      coordinates: null,
    },
    historyQuestions: ['What cases exist and what were their outcomes?'],
    comparableCriteria: null,
    tools: ['read'],
    expectedResult: 'planning-history-research-1',
    budget: {
      maxResearchRounds: 3,
      maxDelegationDepth: 1,
      maxTokens: 2000000,
      maxToolCalls: 2000,
      maxElapsedMs: 1800000,
      maxEstimatedCostUsd: 25,
    },
    jurisdictions: ['Example'],
    historyProposals: null,
    existingEvidence: [],
    retrievedOn: '2026-10-28',
    createdAt: AT,
    ...over,
  });
}

function support(
  over: Partial<PlanningHistoryResearchSupport> = {},
): PlanningHistoryResearchSupport {
  return {
    assignment: assignment(),
    cases: new Map([
      ['history.entitlement_cases', new Map([[historyCaseKey('CUP-2019-004', 1), CASE]])],
    ]),
    comparables: new Map(),
    conflicts: [],
    unresolved: new Map(),
    emptySearches: new Map(),
    contextOutcome: 'found',
    ...over,
  };
}

function researchedSummary(
  over: Record<string, unknown> = {},
): PlanningHistoryResearchResult['fieldSummaries'][number] {
  return {
    fieldId: 'history.entitlement_cases',
    outcome: 'researched' as const,
    findings: [
      {
        caseRef: 'CUP-2019-004',
        sourceIndex: 1,
        outcomeClass: 'final-decision' as const,
        outcomeEcho: { ...CASE.outcome },
        unitClaims: [
          {
            kind: 'proposed' as const,
            count: 24,
            supportingPassage:
              'CUP-2019-004 — 24-unit multifamily residential, 100 Main Street (fictional).',
          },
        ],
      },
    ],
    openQuestions: [],
    noRecordsSourceIds: [],
    limitations: [],
    ...over,
  } as PlanningHistoryResearchResult['fieldSummaries'][number];
}

function result(over: Record<string, unknown> = {}): PlanningHistoryResearchResult {
  return PlanningHistoryResearchResult.parse({
    formatVersion: 'planning-history-research-1',
    taskId: 'phr-schema',
    assignmentSha256: 'a'.repeat(64),
    completion: 'complete',
    fieldSummaries: [researchedSummary()],
    comparables: [],
    excludedComparables: [],
    conflicts: [],
    limitations: [],
    ...over,
  });
}

// ─── Deterministic identities ────────────────────────────────────────────────

describe('planning-history-research identities', () => {
  it('derives stable per-field task IDs', () => {
    const a = planningHistoryResearchTaskId('phr-schema', 'history.permits');
    const b = planningHistoryResearchTaskId('phr-schema', 'history.permits');
    expect(a).toBe(b);
    expect(a).toMatch(/^history-research-[a-f0-9]{16}$/);
    // Namespace-disjoint from the other stages' task IDs.
    expect(a).not.toBe(planningHistoryResearchTaskId('phr-schema', 'history.entitlement_cases'));
  });

  it('normalizes case references the way PB-030 does', () => {
    expect(normalizeCaseRefKey('VAR 2017-002')).toBe(normalizeCaseRefKey('VAR-2017-002'));
    expect(historyCaseKey('VAR 2017-002', 1)).toBe(historyCaseKey('VAR-2017-002', 1));
    expect(historyCaseKey('VAR-2017-002', 2)).not.toBe(historyCaseKey('VAR-2017-002', 1));
  });

  it('builds per-field assignment tasks echoing the assignment', () => {
    const task = planningHistoryResearchTask(assignment(), 'history.entitlement_cases');
    expect(task.taskId).toBe(
      planningHistoryResearchTaskId('phr-schema', 'history.entitlement_cases'),
    );
    expect(task.catalogRowId).toBe('history.entitlement_cases');
    expect(task.assignedRole).toBe('planning-history-researcher');
    expect(task.createdAt).toBe(AT);
  });
});

// ─── Assignment schema ───────────────────────────────────────────────────────

describe('PlanningHistoryAssignment', () => {
  it('rejects duplicate fields, tools, and out-of-assignment evidence', () => {
    expect(() => assignment({ fieldIds: ['history.permits', 'history.permits'] })).toThrow(
      /duplicate field ID/,
    );
    expect(() => assignment({ tools: ['read', 'read'] })).toThrow(/duplicate tool/);
    expect(() =>
      assignment({
        existingEvidence: [
          {
            evidenceId: 'ev-1',
            subjectId: 'parcel.apn',
            factId: 'fact-1',
            value: 'x',
            sourceId: 'src-1',
            confidence: 'low',
            recordedAt: AT,
          },
        ],
      }),
    ).toThrow(/outside the assignment/);
  });

  it('rejects an inverted comparable decision window', () => {
    expect(() =>
      ComparableCriteria.parse({
        maxCount: 5,
        decidedOnFrom: '2021-01-01',
        decidedOnTo: '2015-01-01',
      }),
    ).toThrow(/decidedOnFrom must not be after decidedOnTo/);
    expect(() => ComparableCriteria.parse({ maxCount: 0 })).toThrow();
    expect(() => ComparableCriteria.parse({ maxCount: 51 })).toThrow();
  });
});

// ─── Result cross-checks ─────────────────────────────────────────────────────

describe('validatePlanningHistoryResearchResult', () => {
  it('accepts an honest result', () => {
    expect(() => validatePlanningHistoryResearchResult(result(), support())).not.toThrow();
  });

  it('rejects task mismatches and uncovered or unknown fields', () => {
    expect(() =>
      validatePlanningHistoryResearchResult(result({ taskId: 'other' }), support()),
    ).toThrow(/not phr-schema/);
    expect(() =>
      PlanningHistoryResearchResult.parse({ ...result(), fieldSummaries: [] }),
    ).toThrow();
    expect(() =>
      validatePlanningHistoryResearchResult(
        result(),
        support({
          assignment: assignment({ fieldIds: ['history.permits', 'history.entitlement_cases'] }),
        }),
      ),
    ).toThrow(/no summary for assigned field history.permits/);
  });

  it('rejects findings that name no case the context carries', () => {
    const bad = result({
      fieldSummaries: [
        researchedSummary({
          findings: [
            {
              caseRef: 'ZZ-0000-000',
              sourceIndex: 1,
              outcomeClass: 'no-outcome-stated',
              unitClaims: [],
            },
          ],
        }),
      ],
    });
    expect(() => validatePlanningHistoryResearchResult(bad, support())).toThrow(
      /does not match any case record/,
    );
  });

  it('rejects outcome claims that the record does not state', () => {
    const claimed = result({
      fieldSummaries: [
        researchedSummary({
          findings: [
            {
              caseRef: 'CUP-2019-004',
              sourceIndex: 1,
              outcomeClass: 'final-decision',
              outcomeEcho: {
                disposition: 'denied',
                statedAs: 'Denied',
                supportingPassage: 'CUP-2019-004 — 24-unit multifamily residential (fictional).',
              },
              unitClaims: [],
            },
          ],
        }),
      ],
    });
    expect(() => validatePlanningHistoryResearchResult(claimed, support())).toThrow(
      /restate the record's stated outcome/,
    );
  });

  it('rejects unit claims that promote a proposed count into an approved one', () => {
    const bad = result({
      fieldSummaries: [
        researchedSummary({
          findings: [
            {
              caseRef: 'CUP-2019-004',
              sourceIndex: 1,
              outcomeClass: 'final-decision',
              outcomeEcho: { ...CASE.outcome },
              unitClaims: [
                {
                  kind: 'approved',
                  count: 24,
                  supportingPassage:
                    'CUP-2019-004 — 24-unit multifamily residential, 100 Main Street (fictional).',
                },
              ],
            },
          ],
        }),
      ],
    });
    expect(() => validatePlanningHistoryResearchResult(bad, support())).toThrow(
      /outcome passage, not the/,
    );
  });

  it('rejects a no-records summary without a citation and an unavailable one carrying findings', () => {
    const noCitation = result({
      fieldSummaries: [
        researchedSummary({
          outcome: 'no-records',
          findings: [],
          noRecordsSourceIds: [],
          limitations: ['nothing found'],
        }),
      ],
    });
    expect(() => validatePlanningHistoryResearchResult(noCitation, support())).toThrow(
      /requires an empty search in the PB-030 context to cite/,
    );
    const withFindings = result({
      fieldSummaries: [
        researchedSummary({ outcome: 'unavailable', limitations: ['context missing'] }),
      ],
    });
    expect(() => validatePlanningHistoryResearchResult(withFindings, support())).toThrow(
      /unavailable summary must not carry findings/,
    );
  });

  it('rejects completions that say less than they did', () => {
    expect(() =>
      validatePlanningHistoryResearchResult(result({ completion: 'limited' }), support()),
    ).toThrow(/must say what stopped the run/);
    expect(() =>
      validatePlanningHistoryResearchResult(result({ completion: 'unresolved' }), support()),
    ).toThrow(/hand at least one open question back/);
  });

  it('rejects comparable selections outside the criteria or the context', () => {
    const selection = {
      caseRef: 'DR-2021-117',
      sourceIndex: 4,
      jurisdiction: { name: 'Neighborton' as const, level: 'city' as const },
      relevanceBasis: [
        {
          criterion: 'proposed-use' as const,
          statement: 'Same use.',
          supportingPassage: 'DR-2021-117 — 32 units, 2200 Oak Avenue (fictional).',
        },
      ],
      selectionReason: 'Same use and scale.',
      confirmedFacts: [
        {
          statement: 'Approved by the council.',
          supportingPassage: 'Council approved DR-2021-117 on September 8, 2021 (fictional).',
        },
      ],
      observedOutcomes: [
        {
          disposition: 'approved' as const,
          statedAs: 'Approved',
          decidedOn: '2021-09-08',
          decisionBody: 'City Council',
          supportingPassage: 'Council approved DR-2021-117 on September 8, 2021 (fictional).',
        },
      ],
      unresolvedQuestions: [],
    };
    const withSelection = result({
      comparables: [selection],
      excludedComparables: [],
    });
    // Unselected artifact projects must be excluded with reasons: here a
    // second project sits in the context without being selected or excluded.
    const withSecondProject = support({
      comparables: new Map([
        [historyCaseKey('DR-2021-117', 4), COMPARABLE],
        [
          historyCaseKey('SP-2024-002', 4),
          {
            ...COMPARABLE,
            caseRef: 'SP-2024-002',
            outcome: undefined,
            outcomeLabel: 'not-stated' as const,
          },
        ],
      ]),
      assignment: assignment({
        comparableCriteria: {
          maxCount: 5,
          jurisdictions: ['Neighborton'],
          requireConfirmedOutcome: true,
        },
      }),
    });
    expect(() => validatePlanningHistoryResearchResult(withSelection, withSecondProject)).toThrow(
      /neither selected nor explicitly excluded/,
    );

    // Outside the criteria jurisdictions.
    const faraway = result({
      comparables: [{ ...selection, jurisdiction: { name: 'Faraway', level: 'city' } }],
      excludedComparables: [],
    });
    expect(() =>
      validatePlanningHistoryResearchResult(
        faraway,
        support({
          comparables: new Map([[historyCaseKey('DR-2021-117', 4), COMPARABLE]]),
          assignment: assignment({
            comparableCriteria: { maxCount: 5, jurisdictions: ['Neighborton'] },
          }),
        }),
      ),
    ).toThrow();

    // Code review fix: a criteria spelling of the same city is not "outside";
    // a county of the same name is.
    const spelled = (jurisdictions: string[]) => () =>
      validatePlanningHistoryResearchResult(
        withSelection,
        support({
          comparables: new Map([[historyCaseKey('DR-2021-117', 4), COMPARABLE]]),
          assignment: assignment({ comparableCriteria: { maxCount: 5, jurisdictions } }),
        }),
      );
    expect(spelled(['neighborton, ca'])).not.toThrow();
    expect(spelled(['City of Neighborton'])).not.toThrow();
    expect(spelled(['Neighborton County'])).toThrow(/outside the assignment/);

    // No criteria at all: no comparables.
    expect(() => validatePlanningHistoryResearchResult(withSelection, support())).toThrow(
      /comparableCriteria is null/,
    );

    // Fabricated projects are rejected outright.
    const invented = result({
      comparables: [{ ...selection, caseRef: 'XX-0000-000' }],
    });
    expect(() =>
      validatePlanningHistoryResearchResult(
        invented,
        support({
          comparables: new Map([[historyCaseKey('DR-2021-117', 4), COMPARABLE]]),
          assignment: assignment({
            comparableCriteria: { maxCount: 5 },
          }),
        }),
      ),
    ).toThrow(/no such project/);
  });

  it('rejects a relevance basis that quotes nothing the record carries', () => {
    const fabricated = result({
      comparables: [
        {
          caseRef: 'DR-2021-117',
          sourceIndex: 4,
          jurisdiction: { name: 'Neighborton', level: 'city' },
          relevanceBasis: [
            {
              criterion: 'project-scale',
              statement: 'Same scale.',
              supportingPassage: 'A 32-unit project on a similar 1.0-acre site (fictional).',
            },
          ],
          selectionReason: 'Same scale.',
          confirmedFacts: [
            {
              statement: 'A record exists.',
              supportingPassage: 'DR-2021-117 — 32 units, 2200 Oak Avenue (fictional).',
            },
          ],
          observedOutcomes: [],
          unresolvedQuestions: [],
        },
      ],
      excludedComparables: [],
    });
    expect(() =>
      validatePlanningHistoryResearchResult(
        fabricated,
        support({
          comparables: new Map([[historyCaseKey('DR-2021-117', 4), COMPARABLE]]),
          assignment: assignment({ comparableCriteria: { maxCount: 5 } }),
        }),
      ),
    ).toThrow(/does not quote the project's own\s+record text/);
  });

  it('rejects observed outcomes for a project without a confirmed result', () => {
    const pendingLike: HistoryComparableContext = {
      ...COMPARABLE,
      outcome: undefined,
      outcomeLabel: 'not-stated',
    };
    const claimed = result({
      comparables: [
        {
          caseRef: 'DR-2021-117',
          sourceIndex: 4,
          jurisdiction: { name: 'Neighborton', level: 'city' },
          relevanceBasis: [
            {
              criterion: 'proposed-use',
              statement: 'Same use.',
              supportingPassage: 'DR-2021-117 — 32 units, 2200 Oak Avenue (fictional).',
            },
          ],
          selectionReason: 'Same use.',
          confirmedFacts: [
            {
              statement: 'A record exists.',
              supportingPassage: 'DR-2021-117 — 32 units, 2200 Oak Avenue (fictional).',
            },
          ],
          observedOutcomes: [
            {
              disposition: 'approved',
              statedAs: 'Approved',
              supportingPassage: 'DR-2021-117 — 32 units, 2200 Oak Avenue (fictional).',
            },
          ],
          unresolvedQuestions: [],
        },
      ],
      excludedComparables: [],
    });
    expect(() =>
      validatePlanningHistoryResearchResult(
        claimed,
        support({
          comparables: new Map([[historyCaseKey('DR-2021-117', 4), pendingLike]]),
          assignment: assignment({
            comparableCriteria: { maxCount: 5, jurisdictions: ['Neighborton'] },
          }),
        }),
      ),
    ).toThrow(/never an observed outcome/);
  });

  it('rejects invented conflicts and requires recorded conflicts to be preserved', () => {
    const invented = result({
      conflicts: [
        {
          fieldId: 'history.entitlement_cases',
          caseRef: 'CUP-2019-004',
          evidenceIds: ['evidence-1', 'evidence-invented'],
          description: 'Sources disagree',
        },
      ],
    });
    expect(() => validatePlanningHistoryResearchResult(invented, support())).toThrow(
      /no recorded PB-030 conflict/,
    );
    const conflictingCase: HistoryCaseContext = {
      ...CASE,
      sourceIndex: 0,
      outcome: {
        disposition: 'denied',
        statedAs: 'Denied',
        supportingPassage: 'CUP-2019-004 — status: denied (fictional).',
      },
      outcomeLabel: 'confirmed',
      evidenceId: 'evidence-2',
    };
    const ctx = support({
      cases: new Map([
        [
          'history.entitlement_cases',
          new Map([
            [historyCaseKey('CUP-2019-004', 1), CASE],
            [historyCaseKey('CUP-2019-004', 0), conflictingCase],
          ]),
        ],
      ]),
      conflicts: [
        {
          fieldId: 'history.entitlement_cases',
          caseRef: 'CUP-2019-004',
          evidenceIds: ['evidence-1', 'evidence-2'],
          authorities: ['primary-document', 'agency-database'],
          description: 'Two sources disagree on case CUP-2019-004',
          sides: [
            { evidenceId: 'evidence-1', sourceIndex: 1 },
            { evidenceId: 'evidence-2', sourceIndex: 0 },
          ],
        },
      ],
    });
    const bothSides = result({
      fieldSummaries: [
        researchedSummary({
          findings: [
            {
              caseRef: 'CUP-2019-004',
              sourceIndex: 1,
              outcomeClass: 'final-decision',
              outcomeEcho: { ...CASE.outcome },
              unitClaims: [],
            },
            {
              caseRef: 'CUP-2019-004',
              sourceIndex: 0,
              outcomeClass: 'final-decision',
              outcomeEcho: { ...conflictingCase.outcome },
              unitClaims: [],
            },
          ],
        }),
      ],
      conflicts: [
        {
          fieldId: 'history.entitlement_cases',
          caseRef: 'CUP-2019-004',
          evidenceIds: ['evidence-1', 'evidence-2'],
          description: 'Two sources disagree on case CUP-2019-004',
        },
      ],
    });
    expect(() => validatePlanningHistoryResearchResult(bothSides, ctx)).not.toThrow();

    // Dropping one side is rejected even when the conflict is preserved.
    const oneSide = result({
      fieldSummaries: [
        researchedSummary({
          findings: [
            {
              caseRef: 'CUP-2019-004',
              sourceIndex: 1,
              outcomeClass: 'final-decision',
              outcomeEcho: { ...CASE.outcome },
              unitClaims: [],
            },
          ],
        }),
      ],
      conflicts: [
        {
          fieldId: 'history.entitlement_cases',
          caseRef: 'CUP-2019-004',
          evidenceIds: ['evidence-1', 'evidence-2'],
          description: 'Two sources disagree on case CUP-2019-004',
        },
      ],
    });
    expect(() => validatePlanningHistoryResearchResult(oneSide, ctx)).toThrow(
      /side \(source 0\) has no finding/,
    );
  });

  it('parse reports provenance issues as the typed validation error', () => {
    expect(() =>
      parsePlanningHistoryResearchResult({ ...result({ taskId: 'other' }) }, support()),
    ).toThrow(PlanningHistoryResearchValidationError);
  });
});
