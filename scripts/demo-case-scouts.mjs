/**
 * PB-037 demonstration: Configurable Case Scout Agents end to end.
 *
 * Run with `pnpm case-scouts:example` (builds nothing itself — run
 * `pnpm build` first, exactly like the other demo-*.mjs scripts).
 * Credential-free: the scouts' replies are scripted functions standing in
 * for live models, and the mock runtime shows the fail-closed denial and
 * rejection paths. Execute only inside a sandbox; everything is written
 * under a throwaway tmp/case-scouts-demo directory.
 *
 * Flow, reusing every completed stage:
 *   PB-010 workspace -> the Workspace Lead's delegation guard launches two
 *   narrowly scoped scouts at depth 1 (different roles, questions, field
 *   sets, tool allowlists, and budgets) -> validated ScoutFindings artifacts
 *   -> explicit PB-021 appendEvidence -> store read-back.
 *
 * Scenario 1  zoning-scout  (read + web_search, 3-call budget):
 *             completes with one eligible source candidate and one
 *             ineligible one — the successful evidence proposal.
 * Scenario 2  document-scout (read + web_fetch only): honestly UNRESOLVED,
 *             handing the question back with a failure record; plus a live
 *             denied call at the tool boundary (write_research_packet).
 * Scenario 3  a scout whose budget is already exhausted: BUDGET-LIMITED,
 *             never launched.
 * Scenario 4  the mock echo runtime: rejected whole by parent-side
 *             validation.
 *
 * Every stored record stays a PROPOSAL: nothing here is verified, no
 * coverage advances, and no research result is exported.
 */
import assert from 'node:assert/strict';
import console from 'node:console';
import { mkdtempSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildDocumentManifestFromDocuments } from '../dist/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../dist/orchestration/stakeholder-workspace.js';
import { runCaseScout, runCaseScouts } from '../dist/orchestration/case-scout.js';
import { appendEvidence, readEvidenceStore } from '../dist/evidence/store.js';
import { defaultBudgetLimits } from '../dist/orchestration/budget-controller.js';
import { MockHarnessRuntime } from '../dist/harness/mock-runtime.js';
import { PermissionDeniedError } from '../dist/harness/types.js';
import { makeResearchPacketWriter } from '../dist/tools/research-packet-writer.js';
import { makeScoutFindingsWriter } from '../dist/tools/scout-findings-writer.js';

mkdirSync(resolve('tmp'), { recursive: true });
const root = mkdtempSync(join(resolve('tmp'), 'case-scouts-demo-'));

const AT = '2026-10-25T00:00:00.000Z';
const RETRIEVED_ON = '2026-10-25';
const TASK_ID = 'demo-case-scouts';
const ZONING_FIELD = 'land_use.base_zoning_code';
const TITLE_FIELD = 'title.easements';

// -- The PB-010 workspace (scouts need no documents; discovery uses tools) ---
const request = {
  version: 1,
  taskId: TASK_ID,
  objective: 'PB-037 demonstration: discovery scouts for zoning and title questions',
  subject: {
    apn: '0123-456-789',
    address: '100 North Main Street, Example, CA 90000',
    jurisdiction: 'City of Example',
    county: 'Example County',
    state: 'CA',
  },
  projectContext: {},
  requestedFieldIds: [ZONING_FIELD, TITLE_FIELD],
  existingFindings: [],
  documents: [],
};
const bundle = join(root, 'inputs');
mkdirSync(bundle);
const built = buildDocumentManifestFromDocuments(
  { taskId: TASK_ID, documents: request.documents },
  bundle,
);
assert.equal(built.ok, true, JSON.stringify(built));
const wsInit = initializeStakeholderWorkspace(request, built.manifest, root);
assert.equal(wsInit.ok, true, JSON.stringify(wsInit));
const workspacePath = wsInit.workspacePath;

// -- The scripted scouts (stand-ins for live models; no API key) -------------
const identities = (task) => {
  const grab = (re) => {
    const match = re.exec(task);
    assert.notEqual(match, null, `task letter missing identities: ${task}`);
    return match[1];
  };
  return {
    assignmentSha256: grab(/assignmentSha256: ([0-9a-f]{64})/),
    findingsId: grab(/^findingsId: (.+)$/m),
    createdAt: grab(/^createdAt: (\S+) \(echo exactly\)$/m),
    question: grab(/restate it EXACTLY[^\n]*\n([^\n]+)\n/),
  };
};

/**
 * A HarnessRuntime whose scout children reply from `replyFor(role)`. It
 * records every delegation so the demonstration can show the exact bounded
 * launch the permission system allowed.
 */
class ScriptedScouts {
  info = { packageName: 'demo', packageVersion: '0', profile: 'scripted-demo' };
  delegations = [];
  #started = false;
  constructor(workspaceRoot, replyFor) {
    this.workspaceRoot = workspaceRoot;
    this.replyFor = replyFor;
  }
  get tools() {
    return [];
  }
  get denials() {
    return [];
  }
  async start() {
    this.#started = true;
  }
  registerTool() {}
  configurePermissions() {}
  async run() {
    throw new Error('the Lead does not call run()');
  }
  async launchSubagent(request) {
    if (!this.#started) throw new Error('scripted runtime is not started');
    if (request.delegationDepth !== 1) throw new Error('delegation depth must be 1');
    this.delegations.push(request);
    const text = this.replyFor(request.role)(request);
    return {
      finalText: text,
      structured: undefined,
      sessionId: `scripted-${this.delegations.length}`,
      childSessionIds: [],
      usage: { toolCalls: 2, elapsedMs: 30 },
    };
  }
  async callTool() {
    throw new Error('scouts have no application-callable tools here');
  }
  async close() {}
}

const baseFindings = (request, role, fieldIds, extra = {}) => {
  const id = identities(request.task);
  return JSON.stringify({
    recordVersion: 1,
    findingsId: id.findingsId,
    taskId: TASK_ID,
    question: id.question,
    scoutedBy: role,
    sourceCandidates: [],
    openQuestions: [],
    createdAt: id.createdAt,
    assignmentSha256: id.assignmentSha256,
    fieldIds,
    completion: 'complete',
    limitations: [],
    failures: [],
    ...extra,
  });
};

const baseOptions = (over) => ({
  taskId: TASK_ID,
  retrievedOn: RETRIEVED_ON,
  now: () => new Date(AT),
  ...over,
});

// -- Scenario 1: a successful evidence proposal ------------------------------
// zoning-scout: read + web_search, a 3-tool-call budget. It proposes two
// candidates; one lacks provenance, so only one is eligible for the store.
const zoningOptions = baseOptions({
  role: 'zoning-scout',
  question: 'What base zoning district applies to the parcel under the current ordinance?',
  fieldIds: [ZONING_FIELD],
  tools: ['read', 'web_search'],
  limits: { ...defaultBudgetLimits(), maxToolCalls: 3 },
});
const titleOptions = baseOptions({
  role: 'document-scout',
  question: 'Which recorded easements affect the parcel?',
  fieldIds: [TITLE_FIELD],
  tools: ['read', 'web_fetch'],
  limits: { ...defaultBudgetLimits(), maxToolCalls: 5 },
});

// One shared scripted runtime plays both scouts; `runCaseScouts` launches the
// two assignments concurrently with per-scout isolation.
const pairScouts = new ScriptedScouts(
  workspacePath,
  (role) => (request) =>
    role === 'zoning-scout'
      ? baseFindings(request, 'zoning-scout', [ZONING_FIELD], {
          sourceCandidates: [
            {
              candidateId: 'cand-1',
              citation: 'Example Municipal Code 18.20.030 (2024)',
              publisher: 'City of Example',
              authority: 'municipal-code',
              url: 'https://example.gov/code/18.20.030',
              jurisdiction: 'City of Example',
              relevance: 'Sets the base zoning district for the parcel.',
              retrievedOn: RETRIEVED_ON,
            },
            {
              candidateId: 'cand-2',
              citation: 'A zoning blog mentioning the parcel',
              relevance: 'Mentions the parcel but names no authority.',
            },
          ],
        })
      : baseFindings(request, 'document-scout', [TITLE_FIELD], {
          completion: 'unresolved',
          openQuestions: [
            {
              questionId: 'q-easements',
              question: 'Which recorded instrument establishes the parcel’s easements?',
              blocker: 'The county recorder index is not reachable with the allowed tools.',
            },
          ],
          limitations: ['no authoritative source was reachable with the allowed tools'],
          failures: [
            { attempted: 'fetch the county recorder index', reason: 'the host was unreachable' },
          ],
        }),
);
await pairScouts.start();
const [zoningRun, titleRun] = await runCaseScouts(workspacePath, pairScouts, [
  zoningOptions,
  titleOptions,
]);
assert.equal(zoningRun.status, 'completed', JSON.stringify(zoningRun));
assert.equal(zoningRun.completion, 'complete');
assert.deepEqual(pairScouts.delegations[0].toolAllowlist, ['read', 'web_search']);
assert.equal(zoningRun.handoff.proposals.sources.length, 1);
assert.deepEqual(zoningRun.handoff.ineligibleProposals, [
  {
    candidateId: 'cand-2',
    reason: 'candidate lacks required provenance: publisher, authority, retrievedOn',
  },
]);
assert.equal(zoningRun.budget.exhaustedBy, null);
assert.equal(titleRun.status, 'completed', JSON.stringify(titleRun));
assert.equal(titleRun.completion, 'unresolved');
assert.equal(titleRun.handoff.proposals.sources.length, 0);
assert.deepEqual(pairScouts.delegations[1].toolAllowlist, ['read', 'web_fetch']);

// A real denial at the tool boundary: the specialist writer is not on the
// scout's allowlist, the handler never runs, and the denial is recorded
// without any tool arguments or contents.
const denialRuntime = new MockHarnessRuntime(workspacePath, { taskId: TASK_ID });
denialRuntime.registerTool(makeResearchPacketWriter(workspacePath));
denialRuntime.registerTool(makeScoutFindingsWriter(workspacePath));
await denialRuntime.start({ taskId: TASK_ID });
let denied;
try {
  await denialRuntime.callTool({
    role: 'document-scout',
    tool: 'write_research_packet',
    input: { fileName: 'sneaky.json', packet: {} },
  });
  assert.fail('the denied call should have thrown');
} catch (cause) {
  denied = cause;
}
assert.ok(denied instanceof PermissionDeniedError, 'expected PermissionDeniedError');
assert.equal(denied.reason, 'tool-not-allowlisted');
const denialRecord = denialRuntime.denials.at(-1);
assert.equal(denialRecord.role, 'document-scout');
assert.equal(denialRecord.tool, 'write_research_packet');
assert.equal(denialRecord.outcome, 'denied');
assert.deepEqual(Object.keys(denialRecord).sort(), [
  'category',
  'outcome',
  'reason',
  'recordedAt',
  'role',
  'sessionId',
  'taskId',
  'tool',
]);

// -- Scenario 3: budget-limited before launch --------------------------------
const totals = {
  researchRounds: 1,
  inputTokens: 10,
  outputTokens: 10,
  toolCalls: 2001,
  elapsedMs: 100,
  estimatedCostUsd: 0.5,
};
const limitedRun = await runCaseScout(
  workspacePath,
  pairScouts,
  baseOptions({
    role: 'zoning-scout',
    question: 'What overlays apply to the parcel?',
    fieldIds: [ZONING_FIELD],
    tools: ['read'],
    resumeFrom: {
      totals,
      exhaustion: {
        kind: 'budget-limit-reached',
        limit: 'maxToolCalls',
        limitValue: 2000,
        observed: 2001,
        totals,
        message: 'budget limit "maxToolCalls" exceeded',
        occurredAt: AT,
      },
    },
  }),
);
assert.equal(limitedRun.status, 'budget-limited', JSON.stringify(limitedRun));
assert.equal(pairScouts.delegations.length, 2); // nothing new was launched

// -- Explicit PB-021 storage of the two honest results -----------------------
const storedZoning = appendEvidence(workspacePath, zoningRun.handoff.proposals);
const storedTitle = appendEvidence(workspacePath, titleRun.handoff.proposals);
assert.equal(storedZoning.repeated, false);
const state = readEvidenceStore(workspacePath, TASK_ID);
assert.equal(state.sources.length, 1);
assert.equal(state.assignments.length, 2);
assert.equal(state.evidence.length, 0);

// Repeat safety: the same assignment and reply collapse onto prior records.
const repeatScouts = new ScriptedScouts(
  workspacePath,
  () => (request) =>
    baseFindings(request, 'zoning-scout', [ZONING_FIELD], {
      sourceCandidates: zoningRun.findings.sourceCandidates,
    }),
);
await repeatScouts.start();
const repeatRun = await runCaseScout(workspacePath, repeatScouts, zoningOptions);
assert.equal(repeatRun.status, 'completed', JSON.stringify(repeatRun));
assert.equal(repeatRun.repeated, true);
assert.equal(repeatRun.resultRelativePath, zoningRun.resultRelativePath);
const storedRepeat = appendEvidence(workspacePath, repeatRun.handoff.proposals);
assert.equal(storedRepeat.repeated, true);
assert.equal(storedRepeat.batchId, storedZoning.batchId);

// -- Scenario 4: parent-side validation rejects a dishonest reply ------------
const echoRuntime = new MockHarnessRuntime(workspacePath);
await echoRuntime.start({ taskId: TASK_ID });
const echoRun = await runCaseScout(workspacePath, echoRuntime, zoningOptions);
assert.equal(echoRun.status, 'rejected', JSON.stringify(echoRun));

// Nothing advanced: proposals are proposals.
assert.equal(existsSync(join(workspacePath, 'coverage/field-coverage.json')), false);
assert.deepEqual(readdirSync(join(workspacePath, 'output')), []);

console.log(
  JSON.stringify(
    {
      workspacePath: root,
      artifacts: {
        zoningFindings: zoningRun.resultRelativePath,
        titleFindings: titleRun.resultRelativePath,
        zoningTransaction: storedZoning.relativePath,
        titleTransaction: storedTitle.relativePath,
        denialRecord: {
          role: denialRecord.role,
          tool: denialRecord.tool,
          reason: denialRecord.reason,
        },
      },
      scouts: {
        zoning: {
          tools: pairScouts.delegations[0].toolAllowlist,
          budgetLimit: zoningOptions.limits.maxToolCalls,
          completion: zoningRun.completion,
          eligibleSources: zoningRun.handoff.proposals.sources.length,
          ineligible: zoningRun.handoff.ineligibleProposals.length,
        },
        title: {
          tools: pairScouts.delegations[1].toolAllowlist,
          completion: titleRun.completion,
          openQuestions: titleRun.findings.openQuestions.length,
          failures: titleRun.findings.failures.length,
        },
        budgetLimited: limitedRun.status,
        echoReply: echoRun.status,
      },
      storedRecords: {
        sources: state.sources.length,
        assignments: state.assignments.length,
        evidence: state.evidence.length,
        repeatCollapsed: storedRepeat.repeated,
      },
      checks:
        'PASS: two Lead-launched depth-1 scouts with disjoint fields, tool allowlists, and budgets; ' +
        'one completed evidence proposal (1 eligible, 1 ineligible candidate reported), one honest ' +
        'unresolved result with failures, one budget-limited launch refused, one denied tool call whose ' +
        'handler never ran, and one echo reply rejected whole. Stored records are UNVERIFIED PROPOSALS ' +
        'in the PB-021 store: no coverage advanced, nothing was exported, and the repeat collapsed.',
    },
    null,
    2,
  ),
);
