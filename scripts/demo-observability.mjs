/**
 * PB-048 demonstration: structured diagnostics, checkpoints, and recovery.
 *
 * Run with `pnpm observability:example` (builds nothing itself — run
 * `pnpm build` first, exactly like the other demo-*.mjs scripts).
 * Credential-free: the specialists' replies are scripted functions standing
 * in for live models. Everything is written under a throwaway
 * tmp/observability-demo directory, and printed output shows trace
 * summaries and artifact LOCATIONS — never document contents, prompts, or
 * model replies.
 *
 * Flow:
 *   1. A successful Workspace Lead delegation (packet published, checkpoint
 *      taken), followed by an adapter failure on the next field.
 *   2. The preserved checkpoints of the interrupted run.
 *   3. A resumed run that recovers, skips the completed field, and finishes
 *      the failed one — without rerunning completed work.
 *   4. Two parallel case scouts where one fails and one succeeds, with
 *      isolated per-scout events and deterministic result ordering.
 *   5. A structured parent summary: what ran, what failed, where, and the
 *      recommended next action.
 *   6. Redacted diagnostics: a hostile error message (absolute paths, ANSI
 *      escapes, control characters) lands bounded and clean on the wire.
 *   7. An honest terminal limitation: a scout whose budget is already
 *      exhausted is never launched, and nothing pretends otherwise.
 */
import assert from 'node:assert/strict';
import console from 'node:console';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildDocumentManifestFromDocuments } from '../dist/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../dist/orchestration/stakeholder-workspace.js';
import { runLeadStep } from '../dist/orchestration/lead-step.js';
import { runCaseScouts, runCaseScout } from '../dist/orchestration/case-scout.js';
import {
  InMemoryDiagnosticRecorder,
  JsonlFileDiagnosticRecorder,
  readDiagnosticEvents,
  summarizeTrace,
} from '../dist/orchestration/diagnostics.js';
import { readTaskCheckpoints } from '../dist/orchestration/checkpoints.js';
import { LEAD_PLAN_FILE } from '../dist/orchestration/lead-plan.js';
import { LangfuseDiagnosticRecorder } from '../dist/orchestration/diagnostics-langfuse.js';

mkdirSync(resolve('tmp'), { recursive: true });
const root = mkdtempSync(join(resolve('tmp'), 'observability-demo-'));

const AT = '2026-10-25T00:00:00.000Z';
const RETRIEVED_ON = '2026-10-25';
const TASK_ID = 'demo-observability';
const RUN_ID = 'run-obs-demo';
const FIELD_1 = 'parcel.apn';
const FIELD_2 = 'land_use.base_zoning_code';
const SCOUT_FIELD = 'title.easements';

// ── The PB-010 workspace ────────────────────────────────────────────────────
const request = {
  version: 1,
  taskId: TASK_ID,
  objective: 'PB-048 demonstration: diagnostics, checkpoints, and recovery',
  subject: {
    apn: '0123-456-789',
    address: '100 North Main Street, Example, CA 90000',
    jurisdiction: 'City of Example',
    county: 'Example County',
    state: 'CA',
  },
  projectContext: {},
  requestedFieldIds: [FIELD_1, FIELD_2, SCOUT_FIELD],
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
const workspace = wsInit.workspacePath;

// A durable events file with the workspace root redacted from every string.
const eventsFile = join(workspace, 'diagnostics/events.jsonl');
const recorder = new JsonlFileDiagnosticRecorder(eventsFile, { redactRoots: [workspace] });

// ── A scripted specialist runtime (stand-in for the live model) ────────────
const evidencedPacket = (fieldId) => ({
  packetVersion: 1,
  packetId: `packet-${fieldId}`,
  task: {
    taskId: `task-${fieldId}`,
    catalogRowId: fieldId,
    question: `Research ${fieldId}`,
    jurisdictions: ['City of Example'],
    assignedRole: 'document-scout',
    createdAt: AT,
  },
  catalogRowId: fieldId,
  resolutionStatus: 'evidenced',
  value: 'example value',
  proposedFacts: [
    {
      factId: 'fact-1',
      value: 'example value',
      supportingPassage: 'example value appears in the record',
      sourceId: 'src-1',
      claimType: 'document-extract',
      derivation: 'direct-source-quotation',
    },
  ],
  sources: [
    {
      sourceId: 'src-1',
      citation: 'Example County records',
      publisher: 'Example County',
      authority: 'agency-database',
      retrievedOn: AT,
    },
  ],
  supportingPassages: [],
  conflicts: [],
  authoritiesSearched: [],
  openQuestions: [],
  limitations: { toolLimitations: ['demo packet'], inputLimitations: [] },
  usage: { toolCalls: 0, elapsedMs: 0 },
  producedAt: AT,
});

class ScriptedLead {
  info = { packageName: 'demo', packageVersion: '0', profile: 'scripted-demo' };
  delegations = [];
  #started = false;
  #failField;
  constructor(workspaceRoot, failField) {
    this.workspaceRoot = workspaceRoot;
    this.#failField = failField;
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
  async callTool() {
    throw new Error('the Lead does not call callTool()');
  }
  async close() {}
  async launchSubagent(req) {
    if (!this.#started) throw new Error('scripted runtime is not started');
    this.delegations.push(req);
    const field = /catalogRowId is "([^"]+)"/.exec(req.task)?.[1] ?? '';
    if (field === this.#failField) {
      throw new Error('scripted adapter outage: the child session died before replying');
    }
    return {
      finalText: JSON.stringify(evidencedPacket(field)),
      structured: undefined,
      sessionId: `scripted-${this.delegations.length}`,
      childSessionIds: [],
      usage: { toolCalls: 1, elapsedMs: 10 },
    };
  }
}

// ── 1. A successful delegation, then an adapter failure ─────────────────────
console.log('1. successful delegation, then an adapter failure');
const lead1 = new ScriptedLead(workspace, FIELD_2);
await lead1.start();
const first = await runLeadStep(workspace, lead1, { diagnostics: recorder, runId: RUN_ID });
assert.equal(first.ok, true, JSON.stringify(first));
assert.equal(first.summary.outcome, 'accepted');
console.log(`   field ${FIELD_1}: accepted (packet published, checkpoint taken)`);
const second = await runLeadStep(workspace, lead1, { diagnostics: recorder, runId: RUN_ID });
assert.equal(second.ok, true, JSON.stringify(second));
assert.equal(second.summary.outcome, 'delegation-failed');
const firstRunEvents = readDiagnosticEvents(workspace, 'diagnostics/events.jsonl');
const adapterFailure = firstRunEvents.find((e) => e.code === 'lead.step.delegation-failed');
assert.notEqual(adapterFailure, undefined);
console.log(`   field ${FIELD_2}: delegation failed —`);
console.log(`     stable code:      ${adapterFailure.error.code}`);
console.log(`     retryable:        ${adapterFailure.error.retryable}`);
console.log(`     work preserved:   ${adapterFailure.error.partialWorkPreserved}`);
console.log(`     message (redacted): ${adapterFailure.error.message.slice(0, 72)}`);

// ── 2. The preserved checkpoints ────────────────────────────────────────────
console.log('2. preserved checkpoints');
const checkpointsDir = join(workspace, 'checkpoints');
const checkpoints = readTaskCheckpoints(workspace, TASK_ID);
console.log(`   directory: ${checkpointsDir}`);
for (const checkpoint of checkpoints.slice(-3)) {
  console.log(
    `   ${checkpoint.stage} (#${checkpoint.sequence}, ${checkpoint.status}, ${checkpoint.checkpointId.slice(0, 18)}…)`,
  );
}

// ── 3. The resumed run: skip completed work, finish the failed field ────────
console.log('3. resumed run skips completed work');
const lead2 = new ScriptedLead(workspace, '');
await lead2.start();
const resumed = await runLeadStep(workspace, lead2, { diagnostics: recorder, runId: RUN_ID });
assert.equal(resumed.ok, true, JSON.stringify(resumed));
// The resumed call delegated exactly once — for the FAILED field, never the
// completed one (its packet and coverage were already final).
assert.equal(lead2.delegations.length, 1);
const resumedField = /catalogRowId is "([^"]+)"/.exec(lead2.delegations[0].task)?.[1];
assert.notEqual(resumedField, FIELD_1, 'completed work must never rerun');
assert.equal(resumed.summary.outcome, 'accepted');
const resumedEvents = readDiagnosticEvents(workspace, 'diagnostics/events.jsonl');
assert.notEqual(
  resumedEvents.find((e) => e.code === 'lead.step.resumed'),
  undefined,
  'a resumed call is recorded as a resumed execution',
);
console.log(`   resumed: delegated ${resumedField}`);
console.log(`   completed field ${FIELD_1}: not re-delegated; packet untouched`);
console.log(`   outcome: ${resumed.summary.outcome}`);

// ── 3b. Recovery: an interrupted delegation is recovered, not rerun blind ───
console.log('3b. recovery after an interrupted delegation');
// Simulate the crash the write-ahead design recovers from: the plan says the
// remaining field was delegated, but no reply ever came (the caller died).
const interruptedPlan = JSON.parse(readFileSync(join(workspace, LEAD_PLAN_FILE), 'utf8'));
const interruptedStep = interruptedPlan.steps.find((step) => step.status === 'planned');
assert.notEqual(interruptedStep, undefined, 'a planned field must remain for this scenario');
const interruptedField = interruptedStep.fieldId;
interruptedStep.status = 'delegated';
writeFileSync(join(workspace, LEAD_PLAN_FILE), `${JSON.stringify(interruptedPlan, null, 2)}\n`);
const lead3 = new ScriptedLead(workspace, '');
await lead3.start();
const recovered = await runLeadStep(workspace, lead3, { diagnostics: recorder, runId: RUN_ID });
assert.equal(recovered.ok, true, JSON.stringify(recovered));
const recoveredEvents = readDiagnosticEvents(workspace, 'diagnostics/events.jsonl');
const recoveryEvent = recoveredEvents.find((e) => e.code === 'lead.recovery.applied');
assert.notEqual(recoveryEvent, undefined, 'the recovery must be recorded');
assert.ok(
  JSON.stringify(recoveryEvent.detail).includes(interruptedField),
  'the recovery names the interrupted field',
);
console.log(`   recorded: ${recoveryEvent.code} (${interruptedField})`);
console.log(`   then delegated ${interruptedField} again — the interrupted attempt still counted`);

// ── 4. Two parallel scouts: one fails, one succeeds ─────────────────────────
console.log('4. two parallel scouts (one fails, one succeeds)');
const scoutRecorder = new InMemoryDiagnosticRecorder();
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
const findingsReply = (task, completion = 'complete') => {
  const id = identities(task);
  return JSON.stringify({
    recordVersion: 1,
    findingsId: id.findingsId,
    taskId: TASK_ID,
    question: id.question,
    scoutedBy: 'document-scout',
    sourceCandidates: [
      {
        candidateId: 'cand-1',
        citation: 'Example County Recorder, Document #2024-0123',
        publisher: 'Example County',
        authority: 'primary-document',
        relevance: 'Answers the assigned question.',
        retrievedOn: RETRIEVED_ON,
      },
    ],
    openQuestions: [],
    createdAt: id.createdAt,
    assignmentSha256: id.assignmentSha256,
    fieldIds: [SCOUT_FIELD],
    completion,
    limitations: [],
    failures: [],
  });
};
class ScriptedScouts {
  info = { packageName: 'demo', packageVersion: '0', profile: 'scripted-demo' };
  delegations = [];
  #started = false;
  constructor(workspaceRoot) {
    this.workspaceRoot = workspaceRoot;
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
  async callTool() {
    throw new Error('scouts have no application-callable tools here');
  }
  async close() {}
  async launchSubagent(req) {
    if (!this.#started) throw new Error('scripted runtime is not started');
    this.delegations.push(req);
    if (req.role === 'zoning-scout') {
      // A hostile-looking provider error: absolute path + ANSI escape + a
      // raw newline — exactly what a real adapter might surface.
      throw new Error(
        `zoning source unreachable at ${this.workspaceRoot}/coverage\n` +
          '\u001b[31mconnection reset\u001b[0m',
      );
    }
    return {
      finalText: findingsReply(req.task),
      structured: undefined,
      sessionId: `scout-${this.delegations.length}`,
      childSessionIds: [],
      usage: { toolCalls: 2, elapsedMs: 15 },
    };
  }
}
const scoutRuntime = new ScriptedScouts(workspace);
await scoutRuntime.start();
const scoutRuns = await runCaseScouts(workspace, scoutRuntime, [
  {
    taskId: TASK_ID,
    role: 'zoning-scout',
    question: 'What overlay districts apply?',
    fieldIds: [FIELD_2],
    tools: ['read', 'web_search'],
    retrievedOn: RETRIEVED_ON,
    now: () => new Date(AT),
    diagnostics: scoutRecorder,
    runId: RUN_ID,
  },
  {
    taskId: TASK_ID,
    role: 'document-scout',
    question: 'What easements are recorded?',
    fieldIds: [SCOUT_FIELD],
    tools: ['read'],
    retrievedOn: RETRIEVED_ON,
    now: () => new Date(AT),
    diagnostics: scoutRecorder,
    runId: RUN_ID,
  },
]);
// Deterministic ordering: results align with launches by index.
assert.equal(scoutRuns[0].status, 'delegation-failed');
assert.equal(scoutRuns[1].status, 'completed');
const scoutExecutionIds = new Set(
  scoutRecorder.all.filter((e) => e.executionId !== undefined).map((e) => e.executionId),
);
assert.equal(scoutExecutionIds.size, 2, 'parallel scouts have isolated execution identities');
console.log(`   zoning-scout:   ${scoutRuns[0].status} (its own events, own failure)`);
console.log(`   document-scout: ${scoutRuns[1].status} → ${scoutRuns[1].resultRelativePath}`);

// ── 5. The structured parent summary ────────────────────────────────────────
console.log('5. structured parent summary');
const trace = summarizeTrace([...readDiagnosticEvents(workspace, 'diagnostics/events.jsonl')]);
const scoutTrace = summarizeTrace(scoutRecorder.all);
const failures = [...trace.failures, ...scoutTrace.failures];
console.log(`   events: ${trace.total + scoutTrace.total}`);
console.log(`   by status: ${JSON.stringify(trace.byStatus)}`);
for (const failure of failures) {
  console.log(
    `   FAILED ${failure.code} at ${failure.stage} (${failure.error?.error?.code ?? failure.error?.code ?? failure.code})`,
  );
  console.log(`     recovery: ${failure.suggestedAction}`);
}

// ── 6. Redaction: a hostile error message lands clean ───────────────────────
console.log('6. redacted diagnostic output');
const hostileRecorder = new InMemoryDiagnosticRecorder();
const hostileRuntime = new ScriptedScouts(workspace); // its zoning scout throws
await hostileRuntime.start();
const hostileRun = await runCaseScout(workspace, hostileRuntime, {
  taskId: TASK_ID,
  role: 'zoning-scout',
  question: 'What overlay districts apply?',
  fieldIds: [FIELD_2],
  tools: ['read', 'web_search'],
  retrievedOn: RETRIEVED_ON,
  now: () => new Date(AT),
  diagnostics: hostileRecorder,
});
assert.equal(hostileRun.status, 'delegation-failed');
const sanitizedFailure = hostileRecorder.all.find((e) => e.code === 'scout.run.delegation-failed');
assert.notEqual(sanitizedFailure, undefined);
// The same failure, redacted through the durable recorder's pipeline:
const redacted = new JsonlFileDiagnosticRecorder(join(root, 'redaction-events.jsonl'), {
  redactRoots: [workspace],
});
redacted.record(sanitizedFailure);
const asStored = readFileSync(join(root, 'redaction-events.jsonl'), 'utf8').trim();
assert.ok(!asStored.includes(workspace), 'absolute workspace path must be redacted');
// The demonstration asserts the sanitizer's own contract.
// eslint-disable-next-line no-control-regex
assert.ok(!/[\u0000-\u001f]/.test(asStored), 'control characters must be stripped');
assert.ok(asStored.includes('<workspace>'), 'the path is replaced with <workspace>');
const readBack = readDiagnosticEvents(root, 'redaction-events.jsonl');
assert.equal(readBack.length, 1);
console.log(`   stored failure message: ${readBack[0].error.message.slice(0, 80)}`);
console.log('   workspace root and control characters absent from the stored line: true');

// ── 7. The honest terminal limitation ───────────────────────────────────────
console.log('7. honest terminal limitation (no fallback available)');
const exhaustedBudget = {
  kind: 'budget-limit-reached',
  limit: 'maxToolCalls',
  limitValue: 2,
  observed: 3,
  totals: {
    researchRounds: 1,
    inputTokens: 0,
    outputTokens: 0,
    toolCalls: 3,
    elapsedMs: 30,
    estimatedCostUsd: 0,
  },
  message: 'budget limit maxToolCalls exceeded',
  occurredAt: AT,
};
const delegationsBefore = scoutRuntime.delegations.length;
const limitedRun = await runCaseScout(workspace, scoutRuntime, {
  taskId: TASK_ID,
  role: 'document-scout',
  question: 'What easements are recorded?',
  fieldIds: [SCOUT_FIELD],
  tools: ['read'],
  retrievedOn: RETRIEVED_ON,
  now: () => new Date(AT),
  diagnostics: scoutRecorder,
  resumeFrom: { totals: exhaustedBudget.totals, exhaustion: exhaustedBudget },
});
assert.equal(limitedRun.status, 'budget-limited');
assert.equal(
  scoutRuntime.delegations.length,
  delegationsBefore,
  'an exhausted budget must not launch',
);
const limitedEvents = scoutRecorder.all.filter((e) => e.code === 'scout.run.budget-limited');
assert.equal(limitedEvents.length, 1);
console.log(`   outcome: ${limitedRun.status} — ${limitedRun.reason}`);
console.log(
  `   stable code: ${limitedEvents[0].error.code} (retryable: ${limitedEvents[0].error.retryable})`,
);
console.log('   no model, provider, or source fallback was attempted: none is configured.');

// ── 8. Langfuse export mapping (credential-free: the wire is scripted) ──────
console.log('8. Langfuse export (mapping shown; no keys configured here)');
const wire = [];
const scriptedFetch = async (url, init) => {
  wire.push({ url: String(url), body: JSON.parse(String(init.body)) });
  // Response is a Node 18+ global; this script's ESLint env is script-scoped.
  // eslint-disable-next-line no-undef
  return new Response('', { status: 200 });
};
const langfuse = new LangfuseDiagnosticRecorder({
  publicKey: 'pk-lf-demo-not-real',
  secretKey: 'sk-lf-demo-not-real',
  baseUrl: 'https://cloud.langfuse.com',
  fetch: scriptedFetch,
  batchSize: 1000,
  redactRoots: [workspace],
});
// The same events the runs produced, fanned out to the sink.
for (const entry of readDiagnosticEvents(workspace, 'diagnostics/events.jsonl'))
  langfuse.record(entry);
for (const entry of scoutRecorder.all) langfuse.record(entry);
const sinkStats = await langfuse.flush();
const spans = wire[0].body.resourceSpans
  .flatMap((resource) => resource.scopeSpans)
  .flatMap((scope) => scope.spans);
const attrOf = (span, key) => span.attributes.find((entry) => entry.key === key)?.value.stringValue;
const byType = {};
for (const span of spans) {
  const type = attrOf(span, 'langfuse.observation.type') ?? 'span';
  byType[type] = (byType[type] ?? 0) + 1;
}
console.log(
  `   one POST to ${wire[0].url} (OTLP v4) with ${spans.length} spans: ${JSON.stringify(byType)}`,
);
const executionNames = spans
  .filter((span) => attrOf(span, 'langfuse.observation.type') === 'span' && span.parentSpanId)
  .map((span) => span.name);
console.log(
  `   spans (one per execution): ${executionNames.slice(0, 3).join(', ')}${executionNames.length > 3 ? ' …' : ''}`,
);
const sample = spans.find((span) => attrOf(span, 'langfuse.observation.type') === 'event');
console.log(
  `   example event: ${sample.name} (level ${attrOf(sample, 'langfuse.observation.level')})`,
);
const wireText = JSON.stringify(spans);
assert.ok(!wireText.includes(workspace), 'the wire payload must be redacted');
// eslint-disable-next-line no-control-regex
assert.ok(!/[\u0000-\u001f]/.test(wireText), 'control characters must be stripped');
console.log(
  '   wire payload: workspace paths and control characters absent (same redaction as the local file)',
);
console.log(
  `   sink stats: ${JSON.stringify(sinkStats)} — with real LANGFUSE_* keys this lands in your project's trace UI`,
);

// ── Final summary: artifact locations only ──────────────────────────────────
console.log('\nsummary');
console.log(`  workspace:        ${workspace}`);
console.log(`  diagnostic events: ${eventsFile} (${trace.total} lines)`);
console.log(
  `  checkpoints:      ${existsSync(join(workspace, 'checkpoints')) ? `${readTaskCheckpoints(workspace, TASK_ID).length} published` : 'none'}`,
);
const plan = JSON.parse(readFileSync(join(workspace, LEAD_PLAN_FILE), 'utf8'));
console.log(`  lead plan:        plan/lead-plan.json (revision ${plan.revision})`);
console.log('  PASS: PB-048 demonstration complete.');
