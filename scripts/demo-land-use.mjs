/**
 * PB-032 Land Use and Legal Controls Agent: synthetic workflow demonstration.
 * Execute only inside a sandbox.
 *
 *   pnpm build && pnpm land-use:example
 *
 * Runs the dependency chain over a synthetic stakeholder task on the
 * fictional fixture resolvers (PB-024 subject location, PB-028 zoning and
 * planning, PB-029 code and statute search), adopts their proposals into the
 * PB-021 store as a driver would, and then runs the land-use synthesis step
 * (runLandUseSynthesis) on a credential-free SCRIPTED runtime: no model, no
 * network, no key. The scripted specialist answers exactly as the contract
 * allows and no further:
 *
 *   - a field with a PB-028 value candidate is evidenced with that value;
 *   - a field with only quoted provisions gets a scripted reading (a verbatim
 *     span of a binding passage, chosen from a small table below), stated
 *     through the provisional conclusion contract;
 *   - a field with guidance only stays unavailable and asks for legal counsel;
 *   - a field with no usable provision is refused before any launch.
 *
 * Everything here is fictional fixture data; nothing is a real-world record,
 * and the readings are scripted, not model output.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import console from 'node:console';
import process from 'node:process';
import { buildDocumentManifestFromDocuments } from '../dist/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../dist/orchestration/stakeholder-workspace.js';
import { normalizeSubjectLocation } from '../dist/orchestration/subject-location.js';
import { lookupZoningPlanning } from '../dist/orchestration/zoning-planning.js';
import { searchCodesAndStatutes } from '../dist/orchestration/code-statute-search.js';
import { appendEvidence, readEvidenceStore } from '../dist/evidence/store.js';
import { isValueCandidate, normalizeValue } from '../dist/orchestration/land-use.js';
import { runLandUseSynthesis } from '../dist/orchestration/land-use-run.js';
import { listLandUseAssessments } from '../dist/orchestration/land-use-adopt.js';
import { fixtureJurisdictionResolver } from './fixture-jurisdictions.mjs';
import { fixtureZoningResolver } from './fixture-zoning.mjs';
import { fixtureCodeStatuteResolver } from './fixture-code-statute.mjs';

const TASK_ID = 'land-use-demo';
const RETRIEVED_ON = '2026-11-01';
const PRODUCED_AT = '2026-11-01';
const RECORDED_AT = '2026-11-01T06:00:00.000Z';
const now = () => new Date(`${RETRIEVED_ON}T00:00:00.000Z`);

/** One field from each group the agent covers, plus the two it must refuse or escalate. */
const FIELDS = [
  'land_use.base_zoning_code', // PB-028 value candidate
  'land_use.general_plan_designation', // PB-028 value candidate
  'land_use.overlay_zones', // PB-028 value candidate (list)
  'land_use.existing_entitlements', // PB-029 statute passage: scripted reading
  'standards.max_height', // PB-029 code passage: scripted reading
  'standards.min_lot_area', // two complementary binding passages; summary excluded
  'standards.design_review', // guidance only: unavailable + legal counsel
  'standards.parking', // not-yet-effective provision only: refused
];

/** Scripted readings: a verbatim span the fixture's binding passages contain. */
const READINGS = {
  'land_use.existing_entitlements': 'ministerially approve a parcel map for an urban lot split',
  'standards.max_height': 'thirty-five (35) feet',
  'standards.min_lot_area': 'six thousand (6,000) square feet',
};

mkdirSync(resolve('tmp'), { recursive: true });
const bundleDir = mkdtempSync(join(resolve('tmp'), 'lu-bundle-'));
let exitCode = 0;
try {
  // ─── Workspace and the lookup stages ───────────────────────────────────────
  const request = {
    version: 1,
    taskId: TASK_ID,
    objective: 'Synthetic land-use demonstration (fictional)',
    subject: {
      apn: '0123-456-789',
      address: '100 Main Street, Example, CA 90000',
      jurisdiction: 'City of Example',
      county: 'Example County',
      state: 'CA',
    },
    projectContext: { developmentIntent: 'Four single-family homes' },
    requestedFieldIds: FIELDS,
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
  const zoning = await lookupZoningPlanning(ws, TASK_ID, {
    ...common,
    resolver: fixtureZoningResolver(),
  });
  const law = await searchCodesAndStatutes(ws, TASK_ID, {
    ...common,
    resolver: fixtureCodeStatuteResolver(),
    zoningDistricts: ['R-1'],
  });
  console.log('PB-024 subject-location artifact :', location.relativePath);
  console.log(
    'PB-028 zoning outcome            :',
    zoning.result.kind,
    `(${zoning.proposals.evidence.length} evidence items)`,
  );
  console.log(
    'PB-029 code/statute outcome      :',
    law.result.kind,
    `(${law.proposals.evidence.length} evidence items)`,
  );

  // A driver adopts the stages' proposals BEFORE the land-use step, so the
  // step reuses the stages' own evidence items.
  appendEvidence(ws, zoning.proposals);
  appendEvidence(ws, law.proposals);

  // ─── The scripted specialist ───────────────────────────────────────────────
  let launches = 0;
  const scriptedRuntime = {
    async launchSubagent(launch) {
      launches += 1;
      const task = JSON.parse(launch.task);
      const a = task.assignment;
      const fieldId = a.task.catalogRowId;
      const sources = [
        ...new Map(a.evidence.map((item) => [item.source.sourceId, item.source])).values(),
      ];
      const base = {
        packetVersion: 1,
        packetId: a.packetId,
        task: a.task,
        catalogRowId: fieldId,
        proposedFacts: a.evidence.map((item) => item.fact),
        sources,
        supportingPassages: a.evidence.map(({ fact }) => ({
          factId: fact.factId,
          sourceId: fact.sourceId,
          passage: fact.supportingPassage,
          locator: fact.supportingLocator,
        })),
        limitations: { toolLimitations: a.lookupLimitations, inputLimitations: [] },
        usage: { toolCalls: 0, elapsedMs: 0 },
        producedAt: a.producedAt,
      };
      const question = (text, blocker) => ({
        questionId: `q-${fieldId}`,
        subjectId: fieldId,
        question: text,
        blocker,
        requestedDocuments: [],
        raisedAt: a.producedAt,
      });
      const candidate = a.evidence.find((item) => isValueCandidate(item.fact));
      const binding = a.evidence.filter(
        (item) =>
          !isValueCandidate(item.fact) && item.assessment.treatment === 'binding-requirement',
      );
      const span = READINGS[fieldId];
      const basis = span
        ? binding.filter((item) =>
            normalizeValue(item.fact.supportingPassage).includes(normalizeValue(span)),
          )
        : [];
      let reply;
      if (candidate) {
        reply = {
          packet: { ...base, value: candidate.fact.value, resolutionStatus: 'evidenced' },
          requiresLegalCounsel: false,
        };
      } else if (basis.length > 0) {
        reply = {
          packet: { ...base, value: span, resolutionStatus: 'evidenced' },
          requiresLegalCounsel: false,
          conclusion: {
            reading: {
              value: span,
              basisEvidenceIds: basis.map((item) => item.assessment.evidenceId),
            },
            competing: [],
          },
        };
      } else {
        const counsel = binding.length === 0;
        reply = {
          packet: {
            ...base,
            resolutionStatus: 'unavailable',
            limitations: {
              toolLimitations: a.lookupLimitations,
              inputLimitations: [
                counsel
                  ? 'Only agency guidance was supplied; no binding provision.'
                  : 'Quoted provisions were supplied; no scripted reading applies.',
              ],
            },
            openQuestions: [
              counsel
                ? question(
                    'Ask legal counsel whether the guidance binds this parcel.',
                    'No binding provision supplied',
                  )
                : question('Which value follows from the quoted provisions?', 'No reading drawn'),
            ],
          },
          requiresLegalCounsel: counsel,
        };
      }
      const result = {
        assignmentSha256: task.assignmentSha256,
        assessments: a.evidence.map((item) => item.assessment),
        ...reply,
      };
      // The real adapter parses the reply against the request's output schema; do the same.
      const structured = launch.outputSchema.parse(result);
      return {
        finalText: JSON.stringify(result),
        structured,
        sessionId: `scripted-land-use-${launches}`,
        childSessionIds: [],
        usage: { toolCalls: 0, elapsedMs: 0, inputTokens: 0, outputTokens: 0 },
      };
    },
  };

  // ─── Dry run, then the real synthesis step ─────────────────────────────────
  const options = {
    fieldIds: FIELDS,
    producedAt: PRODUCED_AT,
    recordedAt: RECORDED_AT,
    jurisdictions: ['US-CA'],
    limits: { maxElapsedMs: 30_000, maxOutputTokens: 2048 },
  };
  const plan = await runLandUseSynthesis(
    ws,
    TASK_ID,
    { handoffs: { zoning, law } },
    { ...options, dryRun: true },
  );
  console.log('\nDry run (nothing launched, nothing written):');
  for (const o of plan.outcomes) {
    console.log(
      `  ${o.fieldId.padEnd(36)} ${o.kind.padEnd(8)}`,
      o.kind === 'planned'
        ? `${o.evidenceCount} evidence item(s), ${o.requestBytes} request bytes`
        : o.reason,
    );
  }

  const synthesis = await runLandUseSynthesis(
    ws,
    TASK_ID,
    { handoffs: { zoning, law }, runtime: scriptedRuntime },
    options,
  );
  console.log('\nSynthesis on the scripted runtime:');
  const store = readEvidenceStore(ws, TASK_ID);
  for (const o of synthesis.outcomes) {
    if (o.kind === 'adopted') {
      const packet = store.packets.find((p) => p.catalogRowId === o.fieldId);
      const value = packet?.value !== undefined ? JSON.stringify(packet.value) : '(no value)';
      console.log(
        `  ${o.fieldId.padEnd(36)} adopted  ${o.resolutionStatus.padEnd(11)} ${value}` +
          `${o.requiresLegalCounsel ? '  [legal counsel]' : ''}  ${packet?.supportingPassages.length ?? 0} passage(s), ` +
          `${o.adoption.reusedEvidenceIds.length}/${o.adoption.evidenceIds.length} evidence reused`,
      );
    } else if (o.kind === 'refused') {
      console.log(`  ${o.fieldId.padEnd(36)} refused  ${o.reason}`);
    } else {
      console.log(`  ${o.fieldId.padEnd(36)} ${o.kind.padEnd(8)} ${o.reason ?? ''}`);
    }
  }
  const assessments = listLandUseAssessments(ws, TASK_ID);
  console.log(
    `\nStore: ${store.packets.length} land-use packet(s) on ${store.evidence.length} evidence item(s); ` +
      `${assessments.artifacts.length} assessments sidecar(s) covering ${assessments.byEvidenceId.size} evidence ID(s).`,
  );
  console.log(`Launches: ${synthesis.usage.requests}; no model was called and no key was used.`);

  const adopted = synthesis.outcomes.filter((o) => o.kind === 'adopted').length;
  const refused = synthesis.outcomes.filter((o) => o.kind === 'refused').length;
  if (adopted !== 7 || refused !== 1) {
    throw new Error(
      `expected 7 adopted and 1 refused, got ${adopted} adopted and ${refused} refused`,
    );
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  exitCode = 1;
} finally {
  rmSync(bundleDir, { recursive: true, force: true });
}
process.exit(exitCode);
