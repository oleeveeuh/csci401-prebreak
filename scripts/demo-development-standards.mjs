/**
 * PB-033 Development Standards Agent: synthetic workflow demonstration.
 * Execute only inside a sandbox.
 *
 *   pnpm build && node scripts/demo-development-standards.mjs
 *
 * Runs PB-029 code-and-statute search with the standards fixture resolver,
 * adopts the proposals into the PB-021 store (the caller's responsibility),
 * and then runs runStandardsSynthesis on a credential-free scripted runtime:
 * no model, no network, no key.
 *
 * The demo shows four scenarios in sequence:
 *   1. Dry run — fields planned but nothing launched or written
 *   2. Waiver-only — guidance-only field stays in remainingFieldIds
 *   3. Precondition order — stage refuses if proposals are not yet in the store
 *   4. Happy path — binding evidence → unavailable (quoted provisions, no reading)
 *
 * All ordinances, citations, and passages are fictional.
 *
 * Cost note: the stage issues one model call per standards.* field.
 * 20 fields = 20 calls. No estimates are provided here.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import console from 'node:console';
import process from 'node:process';
import { buildDocumentManifestFromDocuments } from '../dist/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../dist/orchestration/stakeholder-workspace.js';
import { normalizeSubjectLocation } from '../dist/orchestration/subject-location.js';
import { searchCodesAndStatutes } from '../dist/orchestration/code-statute-search.js';
import { appendEvidence, readEvidenceStore } from '../dist/evidence/store.js';
import { runStandardsSynthesis } from '../dist/orchestration/standards-stage.js';
import { fixtureJurisdictionResolver } from './fixture-jurisdictions.mjs';
import { fixtureStandardsResolver } from './fixture-standards.mjs';

const TASK_ID = 'standards-demo';
const RETRIEVED_ON = '2026-11-01';
const PRODUCED_AT = '2026-11-01';
const RECORDED_AT = '2026-11-01T06:00:00.000Z';
const now = () => new Date(`${RETRIEVED_ON}T00:00:00.000Z`);

const STANDARDS_FIELDS = ['standards.max_height', 'standards.min_lot_area'];

mkdirSync(resolve('tmp'), { recursive: true });
const bundleDir = mkdtempSync(join(resolve('tmp'), 'stds-bundle-'));
let exitCode = 0;
try {
  // ─── Workspace setup ───────────────────────────────────────────────────────
  const request = {
    version: 1,
    taskId: TASK_ID,
    objective: 'Synthetic development standards demonstration (fictional)',
    subject: {
      apn: '0123-456-789',
      address: '100 Main Street, Example, CA 90000',
      jurisdiction: 'City of Example',
      county: 'Example County',
      state: 'CA',
    },
    projectContext: { developmentIntent: 'Four single-family homes' },
    requestedFieldIds: STANDARDS_FIELDS,
    existingFindings: [],
    documents: [],
  };
  const built = buildDocumentManifestFromDocuments({ taskId: TASK_ID, documents: [] }, bundleDir);
  if (!built.ok) throw new Error(JSON.stringify(built));
  const init = initializeStakeholderWorkspace(request, built.manifest, bundleDir);
  if (!init.ok) throw new Error(JSON.stringify(init));
  const ws = init.workspacePath;

  const location = await normalizeSubjectLocation(ws, TASK_ID, {
    resolver: fixtureJurisdictionResolver({ mode: 'resolved' }),
    retrievedOn: RETRIEVED_ON,
    now,
  });
  const common = { locationPath: location.relativePath, retrievedOn: RETRIEVED_ON, now };

  // ─── Shared scripted runtime ───────────────────────────────────────────────
  // Standards provisions are always direct-source-quotation (quoted passages,
  // not value candidates). The valid result is 'unavailable' with an open
  // question asking which value follows from the quoted provisions.
  let launches = 0;
  function makeScriptedRuntime() {
    return {
      async launchSubagent(launch) {
        launches += 1;
        const task = JSON.parse(launch.task);
        const a = task.assignment;
        const fieldId = a.task.catalogRowId;
        const sources = [
          ...new Map(a.evidence.map((item) => [item.source.sourceId, item.source])).values(),
        ];
        const result = {
          assignmentSha256: task.assignmentSha256,
          assessments: a.evidence.map((item) => item.assessment),
          requiresLegalCounsel: false,
          packet: {
            packetVersion: 1,
            packetId: a.packetId,
            task: a.task,
            catalogRowId: fieldId,
            resolutionStatus: 'unavailable',
            proposedFacts: a.evidence.map((item) => item.fact),
            sources,
            supportingPassages: a.evidence.map(({ fact }) => ({
              factId: fact.factId,
              sourceId: fact.sourceId,
              passage: fact.supportingPassage,
              locator: fact.supportingLocator,
            })),
            conflicts: [],
            openQuestions: [
              {
                questionId: `q-${fieldId}`,
                subjectId: fieldId,
                question: `Which value does the quoted provision establish for ${fieldId}?`,
                blocker: 'Only quoted passages supplied; reading requires a specialist.',
                requestedDocuments: [],
                raisedAt: a.producedAt,
              },
            ],
            limitations: {
              toolLimitations: a.lookupLimitations,
              inputLimitations: ['Scripted runtime; no model reading drawn.'],
            },
            usage: { toolCalls: 0, elapsedMs: 0 },
            producedAt: a.producedAt,
          },
        };
        const structured = launch.outputSchema.parse(result);
        return {
          finalText: JSON.stringify(result),
          structured,
          sessionId: `scripted-stds-${launches}`,
          childSessionIds: [],
          usage: { toolCalls: 0, elapsedMs: 0, inputTokens: 0, outputTokens: 0 },
        };
      },
    };
  }

  const baseOptions = {
    requestedFieldIds: STANDARDS_FIELDS,
    producedAt: PRODUCED_AT,
    recordedAt: RECORDED_AT,
    limits: { maxElapsedMs: 30_000, maxOutputTokens: 2048 },
  };

  // ─── Scenario 1: Dry run ───────────────────────────────────────────────────
  console.log('\n── Scenario 1: dry run (nothing launched, nothing written) ──');
  const lawFound = await searchCodesAndStatutes(ws, TASK_ID, {
    ...common,
    resolver: fixtureStandardsResolver({ mode: 'found' }),
  });
  console.log(
    'PB-029 outcome:',
    lawFound.result.kind,
    `(${lawFound.proposals.evidence.length} evidence items)`,
  );
  // Adopt proposals first (caller's responsibility before running the stage)
  appendEvidence(ws, lawFound.proposals);
  const dry = await runStandardsSynthesis(
    ws,
    TASK_ID,
    { handoffs: { law: lawFound } },
    { ...baseOptions, dryRun: true },
  );
  for (const o of dry.outcomes) {
    console.log(
      `  ${o.fieldId.padEnd(36)} ${o.kind.padEnd(8)}`,
      o.kind === 'planned'
        ? `${o.evidenceCount} evidence item(s), ${o.requestBytes} request bytes`
        : '',
    );
  }

  // ─── Scenario 2: Waiver-only — field stays in remainingFieldIds ────────────
  console.log('\n── Scenario 2: waiver-only field stays in remainingFieldIds ──');
  const waiverRequest = {
    ...request,
    taskId: `${TASK_ID}-waiver`,
    requestedFieldIds: ['standards.max_height'],
  };
  const builtW = buildDocumentManifestFromDocuments(
    { taskId: waiverRequest.taskId, documents: [] },
    bundleDir,
  );
  if (!builtW.ok) throw new Error(JSON.stringify(builtW));
  const initW = initializeStakeholderWorkspace(waiverRequest, builtW.manifest, bundleDir);
  if (!initW.ok) throw new Error(JSON.stringify(initW));
  const wsW = initW.workspacePath;
  await normalizeSubjectLocation(wsW, waiverRequest.taskId, {
    resolver: fixtureJurisdictionResolver({ mode: 'resolved' }),
    retrievedOn: RETRIEVED_ON,
    now,
  });
  const lawWaiver = await searchCodesAndStatutes(wsW, waiverRequest.taskId, {
    ...common,
    resolver: fixtureStandardsResolver({ mode: 'waiver-only' }),
  });
  // For waiver-only: no appendEvidence needed — detection fires before precondition check
  const waiverResult = await runStandardsSynthesis(
    wsW,
    waiverRequest.taskId,
    { handoffs: { law: lawWaiver }, runtime: makeScriptedRuntime() },
    {
      requestedFieldIds: ['standards.max_height'],
      producedAt: PRODUCED_AT,
      recordedAt: RECORDED_AT,
      limits: { maxElapsedMs: 30_000 },
    },
  );
  for (const o of waiverResult.outcomes) {
    console.log(`  ${o.fieldId.padEnd(36)} ${o.kind}`);
    if (o.kind === 'waiver-only') console.log(`    ${o.reason}`);
  }
  console.log(
    `  remainingFieldIds: [${waiverResult.remainingFieldIds.join(', ')}]`,
    `  attemptedFieldIds: [${waiverResult.attemptedFieldIds.join(', ')}]`,
  );

  // ─── Scenario 3: Precondition — refuses when proposals not in store ────────
  console.log('\n── Scenario 3: precondition-failed when PB-029 proposals not yet adopted ──');
  const precondRequest = {
    ...request,
    taskId: `${TASK_ID}-precond`,
    requestedFieldIds: STANDARDS_FIELDS,
  };
  const builtP = buildDocumentManifestFromDocuments(
    { taskId: precondRequest.taskId, documents: [] },
    bundleDir,
  );
  if (!builtP.ok) throw new Error(JSON.stringify(builtP));
  const initP = initializeStakeholderWorkspace(precondRequest, builtP.manifest, bundleDir);
  if (!initP.ok) throw new Error(JSON.stringify(initP));
  const wsP = initP.workspacePath;
  await normalizeSubjectLocation(wsP, precondRequest.taskId, {
    resolver: fixtureJurisdictionResolver({ mode: 'resolved' }),
    retrievedOn: RETRIEVED_ON,
    now,
  });
  const lawPrecond = await searchCodesAndStatutes(wsP, precondRequest.taskId, {
    ...common,
    resolver: fixtureStandardsResolver({ mode: 'found' }),
  });
  // Intentionally skip appendEvidence — stage should refuse
  const precondResult = await runStandardsSynthesis(
    wsP,
    precondRequest.taskId,
    { handoffs: { law: lawPrecond }, runtime: makeScriptedRuntime() },
    { ...baseOptions, requestedFieldIds: STANDARDS_FIELDS },
  );
  for (const o of precondResult.outcomes) {
    console.log(`  ${o.fieldId.padEnd(36)} ${o.kind}`);
    if (o.kind === 'precondition-failed')
      console.log(
        `    missing: ${o.missingIds.slice(0, 2).join(', ')} … (${o.missingIds.length} total)`,
      );
  }

  // ─── Scenario 4: Happy path — binding evidence → adopted ──────────────────
  console.log('\n── Scenario 4: happy path — binding evidence → adoption ──');
  launches = 0;
  const synthesis = await runStandardsSynthesis(
    ws,
    TASK_ID,
    { handoffs: { law: lawFound }, runtime: makeScriptedRuntime() },
    baseOptions,
  );
  const store = readEvidenceStore(ws, TASK_ID);
  for (const o of synthesis.outcomes) {
    if (o.kind === 'adopted') {
      console.log(
        `  ${o.fieldId.padEnd(36)} adopted   ${o.resolutionStatus.padEnd(11)}` +
          `${o.requiresLegalCounsel ? '  [legal counsel]' : ''}` +
          `  evidence reused: ${o.adoption.reusedEvidenceIds.length}/${o.adoption.evidenceIds.length}`,
      );
    } else {
      console.log(
        `  ${o.fieldId.padEnd(36)} ${o.kind.padEnd(8)}`,
        'reason' in o ? (o.reason ?? '') : '',
      );
    }
  }
  console.log(
    `\nStore: ${store.packets.length} packet(s), ${store.evidence.length} evidence item(s).`,
  );
  console.log(
    `Scripted launches this scenario: ${launches}. No model was called and no key was used.`,
  );
  console.log(
    `\nNote: the real stage issues one model call per standards.* field (20 fields = 20 calls).`,
  );

  const adopted = synthesis.outcomes.filter((o) => o.kind === 'adopted').length;
  if (adopted === 0) {
    throw new Error(`expected at least one adopted outcome, got ${adopted}`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  exitCode = 1;
} finally {
  rmSync(bundleDir, { recursive: true, force: true });
}
process.exit(exitCode);
