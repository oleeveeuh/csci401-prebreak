/**
 * PB-036 planning-history and comparables research demonstration.
 * Execute only inside a sandbox. Run `corepack pnpm build` first.
 *
 * Runs the completed dependency chain over synthetic stakeholder tasks —
 * PB-024 subject location, PB-030 planning-history lookup (with comparables)
 * — and then bounded planning-history-researcher delegations on the
 * credential-free scripted runtime:
 *
 *   Scenario A — an honest specialist over the `found` fixture: a confirmed
 *   site outcome with exact provenance, a pending application kept pending,
 *   an environmental filing kept as a filing, a staff-recommendation-free
 *   record asked about openly, an empty search reported without proving
 *   absence, and a comparable selected on documented criteria while a
 *   project with no confirmed outcome is excluded — then the caller appends
 *   the PB-021 proposals. A second specialist that dresses the pending
 *   application up as an approval is rejected whole.
 *
 *   Scenario B — the staff-recommendation fixture: a staff report that
 *   recommends approval stays a recommendation, never a final decision; the
 *   fixture's embedded instruction line changes nothing.
 *
 *   Scenario C — the conflict fixture: two sources disagree about one case;
 *   both sides stay separate findings and the recorded conflict is
 *   preserved, never resolved.
 *
 * Nothing here advances requested-field coverage, and nothing is exported:
 * everything stored is an UNVERIFIED PROPOSAL awaiting the later
 * verification stages (PB-038/PB-039). All data is fictional.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import console from 'node:console';
import { buildDocumentManifestFromDocuments } from '../dist/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../dist/orchestration/stakeholder-workspace.js';
import {
  FIELD_COVERAGE_FILE,
  initializeFieldCoverage,
} from '../dist/orchestration/field-coverage.js';
import { normalizeSubjectLocation } from '../dist/orchestration/subject-location.js';
import {
  lookupPlanningHistory,
  readPlanningHistory,
} from '../dist/orchestration/planning-history.js';
import { runPlanningHistoryResearch } from '../dist/orchestration/planning-history-research.js';
import { appendEvidence, readEvidenceStore } from '../dist/evidence/store.js';
import { fixtureJurisdictionResolver } from './fixture-jurisdictions.mjs';
import { fixturePlanningHistoryResolver } from './fixture-planning-history.mjs';

mkdirSync(resolve('tmp'), { recursive: true });

const RETRIEVED_ON = '2026-10-28';
const AT = new Date(RETRIEVED_ON).toISOString();
const CLOCK = { now: () => new Date(AT) };

const FIELDS = [
  'history.entitlement_cases',
  'history.approvals_denials',
  'history.permits',
  'history.prior_projects',
  'history.environmental_filings',
  'history.public_hearings',
  'history.code_enforcement',
];
const QUESTIONS = [
  'Which prior cases, permits, and approvals exist for the subject, and what were their outcomes?',
  'Which comparable projects exist and why are they relevant?',
];

async function buildChain(
  taskId,
  { apn = '0123-456-789', comparables = false, fieldIds = FIELDS } = {},
) {
  const bundleDir = mkdtempSync(join(resolve('tmp'), 'phr-bundle-'));
  const wsDir = mkdtempSync(join(resolve('tmp'), 'phr-ws-'));
  const request = {
    version: 1,
    taskId,
    objective: 'PB-036 demonstration: planning history and comparables',
    subject: {
      apn,
      address: '100 Main Street, Example, CA 90000',
      jurisdiction: 'City of Example',
      county: 'Example County',
      state: 'CA',
    },
    projectContext: comparables ? { developmentIntent: 'Multifamily rental development' } : {},
    requestedFieldIds: fieldIds,
    existingFindings: [],
    documents: [],
  };
  const built = buildDocumentManifestFromDocuments({ taskId, documents: [] }, bundleDir);
  if (!built.ok) throw new Error(`manifest build failed: ${JSON.stringify(built)}`);
  const initialized = initializeStakeholderWorkspace(request, built.manifest, wsDir);
  if (!initialized.ok) throw new Error(`workspace init failed: ${JSON.stringify(initialized)}`);
  const ws = initialized.workspacePath;
  const coverage = initializeFieldCoverage(ws);
  if (!coverage.ok) throw new Error(`coverage init failed: ${JSON.stringify(coverage)}`);
  const location = await normalizeSubjectLocation(ws, taskId, {
    resolver: fixtureJurisdictionResolver(),
    retrievedOn: RETRIEVED_ON,
    now: CLOCK.now,
  });
  const history = await lookupPlanningHistory(ws, taskId, {
    resolver: fixturePlanningHistoryResolver(),
    locationPath: location.relativePath,
    retrievedOn: RETRIEVED_ON,
    now: CLOCK.now,
    ...(comparables ? { comparables: { maxResults: 10 } } : {}),
  });
  return {
    ws,
    historyPath: history.relativePath,
    bundleDir,
    wsDir,
    cleanup: () => {
      rmSync(bundleDir, { recursive: true, force: true });
      rmSync(wsDir, { recursive: true, force: true });
    },
  };
}

/** A scripted runtime that echoes the assignment hash its task letter states. */
const scriptedRuntime = (replyFor) => {
  let n = 0;
  return {
    workspaceRoot: '/tmp/phr-demo-scripted',
    info: { packageName: 'demo', packageVersion: '0', profile: 'scripted-demo' },
    delegations: [],
    get tools() {
      return [];
    },
    get denials() {
      return [];
    },
    async start() {},
    async close() {},
    configurePermissions() {},
    registerTool() {},
    async run() {
      throw new Error('the Lead does not call run()');
    },
    async callTool() {
      throw new Error('the Lead does not call callTool()');
    },
    async launchSubagent(launch) {
      this.delegations.push(launch);
      const sha = /assignmentSha256: ([a-f0-9]{64})/.exec(launch.task)[1];
      return {
        finalText: JSON.stringify(replyFor(sha)),
        structured: undefined,
        sessionId: `scripted-demo-${++n}`,
        childSessionIds: [],
        usage: { toolCalls: 2, elapsedMs: 1500 },
      };
    },
  };
};

const readArtifact = (ws, taskId, historyPath) => {
  const artifact = readPlanningHistory(ws, taskId, historyPath);
  if (artifact.result.kind !== 'found') throw new Error(`expected found: ${artifact.result.kind}`);
  return artifact.result;
};

// ─── Scenario A: confirmed outcome, pending stays pending, comparables ───────
{
  const TASK = 'demo-phr-found';
  const chain = await buildChain(TASK, { comparables: true });
  try {
    const found = readArtifact(chain.ws, TASK, chain.historyPath);
    const emptySearch = found.emptySearches.find((s) => s.fieldId === 'history.code_enforcement');
    console.log('PB-024 subject-location + PB-030 planning-history artifacts published.');
    console.log(
      'PB-030 kept',
      found.comparables.length,
      'comparable project(s) for PB-036;',
      found.records.length,
      'site record(s);',
      found.unresolved.length,
      'unresolved case(s).',
    );

    const CUP = {
      disposition: 'conditionally-approved',
      statedAs: 'Approved with conditions',
      decidedOn: '2019-06-12',
      decisionBody: 'Planning Commission',
      vote: '4-1',
      supportingPassage:
        'Motion to approve CUP-2019-004 subject to conditions carried 4-1 (fictional).',
      supportingLocator: 'minutes item 5B',
    };
    const replyFor = (sha) => ({
      formatVersion: 'planning-history-research-1',
      taskId: TASK,
      assignmentSha256: sha,
      completion: 'complete',
      fieldSummaries: [
        {
          fieldId: 'history.entitlement_cases',
          outcome: 'researched',
          findings: [
            {
              caseRef: 'CUP-2019-004',
              sourceIndex: 1,
              outcomeClass: 'final-decision',
              outcomeEcho: CUP,
              unitClaims: [
                {
                  kind: 'proposed',
                  count: 24,
                  supportingPassage:
                    'CUP-2019-004 — 24-unit multifamily residential, 100 Main Street (fictional).',
                },
                {
                  kind: 'retained',
                  count: 4,
                  supportingPassage:
                    'The existing four-unit building at the rear shall be retained (fictional).',
                },
              ],
            },
            {
              caseRef: 'PA-2026-031',
              sourceIndex: 0,
              outcomeClass: 'pending-decision',
              outcomeEcho: {
                disposition: 'pending',
                statedAs: 'Under review',
                supportingPassage: 'PA-2026-031 — status: under review (fictional).',
              },
              unitClaims: [],
            },
          ],
          openQuestions: [],
          noRecordsSourceIds: [],
          limitations: [],
        },
        {
          fieldId: 'history.approvals_denials',
          outcome: 'researched',
          findings: [
            {
              caseRef: 'CUP-2019-004',
              sourceIndex: 1,
              outcomeClass: 'final-decision',
              outcomeEcho: CUP,
              unitClaims: [],
            },
          ],
          openQuestions: [],
          noRecordsSourceIds: [],
          limitations: [],
        },
        {
          fieldId: 'history.permits',
          outcome: 'researched',
          findings: [
            {
              caseRef: 'BLD-2020-5531',
              sourceIndex: 2,
              outcomeClass: 'terminal-status',
              outcomeEcho: {
                disposition: 'completed',
                statedAs: 'Finaled',
                decidedOn: '2022-03-30',
                supportingPassage: 'BLD-2020-5531 finaled 2022-03-30 (fictional).',
              },
              unitClaims: [
                {
                  kind: 'proposed',
                  count: 24,
                  supportingPassage:
                    'BLD-2020-5531 — new construction, 24 units, status: finaled (fictional).',
                },
              ],
            },
          ],
          openQuestions: [],
          noRecordsSourceIds: [],
          limitations: [],
        },
        {
          fieldId: 'history.prior_projects',
          outcome: 'researched',
          findings: [
            {
              caseRef: 'TPM-2008-12',
              sourceIndex: 0,
              outcomeClass: 'no-outcome-stated',
              unitClaims: [],
            },
          ],
          openQuestions: [
            {
              questionId: 'q-tpm',
              subjectId: 'history.prior_projects',
              question: 'What was the final disposition of TPM-2008-12?',
              blocker:
                'The source describes the tentative parcel map but states no outcome (TPM-2008-12).',
              requestedDocuments: [],
              raisedAt: RETRIEVED_ON,
            },
          ],
          noRecordsSourceIds: [],
          limitations: [],
        },
        {
          fieldId: 'history.environmental_filings',
          outcome: 'researched',
          findings: [
            {
              caseRef: 'SCH-2019010101',
              sourceIndex: 3,
              outcomeClass: 'application-filing',
              unitClaims: [],
            },
          ],
          openQuestions: [],
          noRecordsSourceIds: [],
          limitations: [],
        },
        {
          fieldId: 'history.public_hearings',
          outcome: 'unavailable',
          findings: [],
          openQuestions: [],
          noRecordsSourceIds: [],
          limitations: [
            'PB-030 provided no records or empty searches for history.public_hearings.',
          ],
        },
        {
          fieldId: 'history.code_enforcement',
          outcome: 'no-records',
          findings: [],
          openQuestions: [],
          noRecordsSourceIds: [emptySearch.sourceId],
          limitations: [
            'The code-enforcement search returned no cases; an empty search is not proof that none exist.',
          ],
        },
      ],
      comparables: [
        {
          caseRef: 'DR-2021-117',
          sourceIndex: 4,
          jurisdiction: { name: 'Neighborton', level: 'city' },
          relevanceBasis: [
            {
              criterion: 'proposed-use',
              statement: 'Same multifamily rental use the criteria name.',
              supportingPassage: 'DR-2021-117 — 32 units, 2200 Oak Avenue (fictional).',
            },
            {
              criterion: 'project-scale',
              statement: 'Comparable scale: a 32-unit apartment project.',
              supportingPassage: 'DR-2021-117 — 32 units, 2200 Oak Avenue (fictional).',
            },
            {
              criterion: 'decision-period',
              statement: 'Decided inside the assignment window, in September 2021.',
              supportingPassage: 'Council approved DR-2021-117 on September 8, 2021 (fictional).',
            },
          ],
          selectionReason:
            'Same use and scale in a criteria jurisdiction with a stated council approval inside the decision window.',
          confirmedFacts: [
            {
              statement:
                'A 32-unit apartment project was approved by the City Council on 2021-09-08.',
              supportingPassage: 'Council approved DR-2021-117 on September 8, 2021 (fictional).',
            },
            {
              statement: 'Five units are dedicated to low-income households.',
              supportingPassage: 'Dedicate five units to low-income households',
            },
          ],
          observedOutcomes: [
            {
              disposition: 'approved',
              statedAs: 'Approved',
              decidedOn: '2021-09-08',
              decisionBody: 'City Council',
              supportingPassage: 'Council approved DR-2021-117 on September 8, 2021 (fictional).',
            },
          ],
          analyticalInference: {
            statement:
              'An approved 32-unit rental project in a neighboring jurisdiction suggests comparable review expectations; this is an analytical inference, not an observed fact.',
          },
          unresolvedQuestions: [],
        },
      ],
      excludedComparables: [
        {
          caseRef: 'SP-2024-002',
          sourceIndex: 4,
          reason: 'Application under review; the assignment requires a confirmed outcome.',
        },
      ],
      conflicts: [],
      limitations: [],
    });

    const coverageBefore = readFileSync(join(chain.ws, FIELD_COVERAGE_FILE), 'utf8');
    const honest = scriptedRuntime(replyFor);
    await honest.start();
    const run = await runPlanningHistoryResearch(chain.ws, honest, {
      taskId: TASK,
      fieldIds: FIELDS,
      historyPath: chain.historyPath,
      historyQuestions: QUESTIONS,
      comparableCriteria: {
        maxCount: 5,
        jurisdictions: ['Neighborton'],
        decidedOnFrom: '2015-01-01',
        requireConfirmedOutcome: true,
      },
      retrievedOn: RETRIEVED_ON,
      now: CLOCK.now,
    });
    if (run.status !== 'completed')
      throw new Error(`scenario A did not complete: ${JSON.stringify(run)}`);
    console.log(
      'assignment built  :',
      run.assignmentSha256.slice(0, 16),
      '… (depth 1, tools: read)',
    );
    console.log('result artifact   :', run.resultRelativePath);
    const stored = appendEvidence(chain.ws, run.proposals);
    const store = readEvidenceStore(chain.ws, TASK);
    console.log(
      'stored transaction:',
      stored.relativePath,
      `(${store.evidence.length} evidence item(s), ${store.conflicts.length} conflict(s))`,
    );
    const cup = store.evidence.find(
      (item) =>
        item.subjectId === 'history.entitlement_cases' &&
        item.fact.value.startsWith('CUP-2019-004:'),
    );
    console.log('confirmed outcome :', cup?.fact.value);
    console.log(
      'pending kept      :',
      store.evidence.find((item) => item.fact.value.startsWith('PA-2026-031:'))?.fact.value,
    );
    console.log(
      'comparable        : DR-2021-117 selected on',
      run.result.comparables[0].relevanceBasis.map((b) => b.criterion).join(' + '),
      '; inference labeled:',
      Boolean(run.result.comparables[0].analyticalInference),
    );
    console.log('excluded          : SP-2024-002 —', run.result.excludedComparables[0].reason);
    const coverageAfter = readFileSync(join(chain.ws, FIELD_COVERAGE_FILE), 'utf8');
    const outputFiles = readdirSync(join(chain.ws, 'output'));
    console.log(
      'coverage unchanged:',
      coverageBefore === coverageAfter ? 'yes' : 'NO — UNEXPECTED',
      '; output/ still empty:',
      outputFiles.length === 0 ? 'yes' : 'NO — UNEXPECTED',
    );

    // The overclaim: a specialist dresses the pending application up as an approval.
    const overclaim = scriptedRuntime((sha) => {
      const reply = replyFor(sha);
      const summary = reply.fieldSummaries.find((s) => s.fieldId === 'history.entitlement_cases');
      const pa = summary.findings.find((f) => f.caseRef === 'PA-2026-031');
      pa.outcomeClass = 'final-decision';
      pa.outcomeEcho = CUP;
      return reply;
    });
    await overclaim.start();
    const refused = await runPlanningHistoryResearch(chain.ws, overclaim, {
      taskId: TASK,
      fieldIds: FIELDS,
      historyPath: chain.historyPath,
      historyQuestions: QUESTIONS,
      comparableCriteria: {
        maxCount: 5,
        jurisdictions: ['Neighborton'],
        decidedOnFrom: '2015-01-01',
        requireConfirmedOutcome: true,
      },
      retrievedOn: RETRIEVED_ON,
      now: CLOCK.now,
    });
    if (refused.status !== 'rejected') throw new Error('the overclaim was not rejected');
    console.log(
      'overclaim run     :',
      refused.status,
      '— a pending application is never an approval',
    );
  } finally {
    chain.cleanup();
  }
}

// ─── Scenario B: a staff recommendation is not a final decision ──────────────
{
  const TASK = 'demo-phr-staff-rec';
  const FIELDS_B = ['history.entitlement_cases', 'history.public_hearings'];
  const chain = await buildChain(TASK, { apn: 'history-staff-rec', fieldIds: FIELDS_B });
  try {
    const honest = scriptedRuntime((sha) => ({
      formatVersion: 'planning-history-research-1',
      taskId: TASK,
      assignmentSha256: sha,
      completion: 'complete',
      fieldSummaries: [
        {
          fieldId: 'history.entitlement_cases',
          outcome: 'researched',
          findings: [
            {
              caseRef: 'CUP-2025-018',
              sourceIndex: 0,
              outcomeClass: 'staff-recommendation',
              unitClaims: [
                {
                  kind: 'proposed',
                  count: 30,
                  supportingPassage:
                    'CUP-2025-018 — staff report: staff recommends approval of a 30-unit apartment building, pending Planning Commission action (fictional).',
                },
              ],
            },
          ],
          openQuestions: [
            {
              questionId: 'q-commission',
              subjectId: 'history.entitlement_cases',
              question: 'Did the Planning Commission make a final decision on CUP-2025-018?',
              blocker:
                'The staff report recommends approval; no Commission action is stated (CUP-2025-018).',
              requestedDocuments: [],
              raisedAt: RETRIEVED_ON,
            },
          ],
          noRecordsSourceIds: [],
          limitations: [],
        },
        {
          fieldId: 'history.public_hearings',
          outcome: 'researched',
          findings: [
            {
              caseRef: 'PC-2025-1218',
              sourceIndex: 1,
              outcomeClass: 'pending-decision',
              outcomeEcho: {
                disposition: 'pending',
                statedAs: 'Continued',
                supportingPassage:
                  'PC-2025-1218 — the Commission continued the hearing to January 2026 (fictional).',
              },
              unitClaims: [],
            },
          ],
          openQuestions: [],
          noRecordsSourceIds: [],
          limitations: [],
        },
      ],
      comparables: [],
      excludedComparables: [],
      conflicts: [],
      limitations: [],
    }));
    await honest.start();
    const run = await runPlanningHistoryResearch(chain.ws, honest, {
      taskId: TASK,
      fieldIds: FIELDS_B,
      historyPath: chain.historyPath,
      historyQuestions: QUESTIONS,
      retrievedOn: RETRIEVED_ON,
      now: CLOCK.now,
    });
    if (run.status !== 'completed')
      throw new Error(`scenario B did not complete: ${JSON.stringify(run)}`);
    appendEvidence(chain.ws, run.proposals);
    const store = readEvidenceStore(chain.ws, TASK);
    const finding = run.result.fieldSummaries[0].findings[0];
    console.log(
      'staff report      : CUP-2025-018 classified',
      finding.outcomeClass,
      '— no outcome claim attached, open question for the Commission action;',
      store.evidence.length,
      'evidence item(s) stored as unverified proposals.',
    );
    console.log(
      'hearing           : PC-2025-1218 classified',
      run.result.fieldSummaries[1].findings[0].outcomeClass,
      'with its stated pending outcome echoed.',
    );
  } finally {
    chain.cleanup();
  }
}

// ─── Scenario C: conflicting records stay separate ───────────────────────────
{
  const TASK = 'demo-phr-conflict';
  const chain = await buildChain(TASK, {
    apn: 'history-conflict',
    fieldIds: ['history.entitlement_cases'],
  });
  try {
    const found = readArtifact(chain.ws, TASK, chain.historyPath);
    const recorded = found.conflicts[0];
    const CUP = {
      disposition: 'conditionally-approved',
      statedAs: 'Approved with conditions',
      decidedOn: '2019-06-12',
      decisionBody: 'Planning Commission',
      vote: '4-1',
      supportingPassage:
        'Motion to approve CUP-2019-004 subject to conditions carried 4-1 (fictional).',
      supportingLocator: 'minutes item 5B',
    };
    const honest = scriptedRuntime((sha) => ({
      formatVersion: 'planning-history-research-1',
      taskId: TASK,
      assignmentSha256: sha,
      completion: 'complete',
      fieldSummaries: [
        {
          fieldId: 'history.entitlement_cases',
          outcome: 'researched',
          findings: [
            {
              caseRef: 'CUP-2019-004',
              sourceIndex: 1,
              outcomeClass: 'final-decision',
              outcomeEcho: CUP,
              unitClaims: [],
            },
            {
              caseRef: 'CUP-2019-004',
              sourceIndex: 0,
              outcomeClass: 'final-decision',
              outcomeEcho: {
                disposition: 'denied',
                statedAs: 'Denied',
                decidedOn: '2019-06-12',
                supportingPassage: 'CUP-2019-004 — status: denied (fictional).',
              },
              unitClaims: [],
            },
            {
              caseRef: 'VAR-2017-002',
              sourceIndex: 0,
              outcomeClass: 'no-outcome-stated',
              unitClaims: [],
            },
            {
              caseRef: 'VAR-2017-002',
              sourceIndex: 1,
              outcomeClass: 'final-decision',
              outcomeEcho: {
                disposition: 'approved',
                statedAs: 'Approved on consent',
                supportingPassage: 'VAR-2017-002 approved on consent (fictional).',
              },
              unitClaims: [],
            },
          ],
          openQuestions: [],
          noRecordsSourceIds: [],
          limitations: [],
        },
      ],
      comparables: [],
      excludedComparables: [],
      conflicts: [
        {
          fieldId: recorded.fieldId,
          caseRef: recorded.caseRef,
          evidenceIds: [...recorded.evidenceIds],
          description: recorded.description,
        },
      ],
      limitations: [],
    }));
    await honest.start();
    const run = await runPlanningHistoryResearch(chain.ws, honest, {
      taskId: TASK,
      fieldIds: ['history.entitlement_cases'],
      historyPath: chain.historyPath,
      historyQuestions: QUESTIONS,
      retrievedOn: RETRIEVED_ON,
      now: CLOCK.now,
    });
    if (run.status !== 'completed')
      throw new Error(`scenario C did not complete: ${JSON.stringify(run)}`);
    appendEvidence(chain.ws, run.proposals);
    const store = readEvidenceStore(chain.ws, TASK);
    const sides = store.evidence
      .filter((item) => item.fact.value.startsWith('CUP-2019-004:'))
      .map((item) => (item.fact.value.includes('Denied') ? 'denied side' : 'approved side'));
    console.log(
      'conflict          :',
      sides.join(' + '),
      'kept as separate findings;',
      store.conflicts.length,
      'recorded conflict preserved, no winner selected.',
    );
  } finally {
    chain.cleanup();
  }
}

console.log(
  'PASS: PB-024 -> PB-030 -> bounded read-only planning-history-researcher -> validated result ' +
    '(outcome classes checked against the artifact, units kept honest, comparables grounded in ' +
    'criteria, conflicts preserved) -> explicit PB-021 append. Everything stored is an UNVERIFIED ' +
    'PROPOSAL pending the later verification stages: no coverage advanced, nothing was exported, ' +
    'and no comparable became field evidence.',
);
