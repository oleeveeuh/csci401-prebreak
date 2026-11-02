/**
 * PB-034 Physical Conditions and Services Agent: synthetic workflow
 * demonstration. Execute only inside a sandbox.
 *
 *   pnpm build && pnpm physical-services:example
 *
 * Runs PB-024 (subject location) and PB-027 (physical conditions and
 * services) over the fictional fixture resolvers in a throwaway workspace,
 * adopts PB-027's proposals into the PB-021 store as a driver would, and
 * then runs the physical-services synthesis step
 * (runPhysicalServicesSynthesis) on a credential-free SCRIPTED runtime: no
 * model, no network, no key. The scripted specialist answers exactly as the
 * contract allows and no further, one field per outcome kind:
 *
 *   - a supported field with one value is evidenced with that exact value;
 *   - a supported field whose two maps disagree stays conflicting;
 *   - a capacity field a map tried to answer is requires-document, naming
 *     the will-serve letter, with the map's claim never quoted;
 *   - a field the search came back empty for is not-found, citing the
 *     search, never "no condition";
 *   - a field whose portal was offline is unavailable, citing the holding
 *     source;
 *   - a field no source answered is refused before any launch.
 *
 * Everything here is fictional fixture data; nothing is a real-world record.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import console from 'node:console';
import process from 'node:process';
import { buildDocumentManifestFromDocuments } from '../dist/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../dist/orchestration/stakeholder-workspace.js';
import { normalizeSubjectLocation } from '../dist/orchestration/subject-location.js';
import { lookupSiteServices } from '../dist/orchestration/site-services.js';
import { appendEvidence, readEvidenceStore } from '../dist/evidence/store.js';
import { getField } from '../dist/schemas/field-catalog.js';
import {
  distinctServicesValues,
  physicalServicesSources,
} from '../dist/orchestration/physical-services.js';
import { runPhysicalServicesSynthesis } from '../dist/orchestration/physical-services-run.js';
import { fixtureJurisdictionResolver } from './fixture-jurisdictions.mjs';
import { fixtureServicesResolver } from './fixture-services.mjs';

const TASK_ID = 'physical-services-demo';
const RETRIEVED_ON = '2026-11-02';
const PRODUCED_AT = '2026-11-02';
const RECORDED_AT = '2026-11-02T06:00:00.000Z';

/** One field per outcome kind the agent can reach. */
const FIELDS = [
  'services.water_service', // supported, one value: evidenced
  'services.water_provider', // supported, two maps disagree: conflicting
  'services.water_capacity', // a map claimed capacity: requires-document
  'services.gas', // the search came back empty: not-found
  'physical.geotechnical', // the portal was offline: unavailable
  'physical.drainage', // no source answered: refused
];

mkdirSync(resolve('tmp'), { recursive: true });
const bundleDir = mkdtempSync(join(resolve('tmp'), 'ps-bundle-'));
let exitCode = 0;
try {
  // ─── Workspace and the lookup stages ───────────────────────────────────────
  const request = {
    version: 1,
    taskId: TASK_ID,
    objective: 'Synthetic physical-conditions and services demonstration (fictional)',
    subject: {
      apn: '0123-456-789',
      address: '100 Main Street, Example, CA 90000',
      jurisdiction: 'City of Example',
      county: 'Example County',
      state: 'CA',
      coordinates: { lat: 34.0556, lon: -117.1825 },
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
  });
  const services = await lookupSiteServices(ws, TASK_ID, {
    resolver: fixtureServicesResolver({ mode: 'conflict' }),
    locationPath: location.relativePath,
    retrievedOn: RETRIEVED_ON,
  });
  console.log('PB-024 subject-location artifact :', location.relativePath);
  console.log(
    'PB-027 services outcome          :',
    services.result.kind,
    `(${services.proposals.evidence.length} evidence items; artifact ${services.relativePath})`,
  );
  console.log('PB-027 field outcomes:');
  for (const field of services.result.fields) {
    console.log(`  ${field.fieldId.padEnd(28)} ${field.outcome.padEnd(18)} ${field.reason}`);
  }

  // A driver adopts the stage's proposals BEFORE the agent step, so the step
  // reuses the stage's own evidence items.
  appendEvidence(ws, services.proposals);

  // ─── The scripted specialist ───────────────────────────────────────────────
  let launches = 0;
  const scriptedRuntime = {
    async launchSubagent(launch) {
      launches += 1;
      const task = JSON.parse(launch.task);
      const a = task.assignment;
      const fieldId = a.task.catalogRowId;
      const question = (text, blocker, requestedDocuments = []) => ({
        questionId: `q-${fieldId}`,
        subjectId: fieldId,
        question: text,
        blocker,
        requestedDocuments,
        raisedAt: a.producedAt,
      });
      const packet = {
        packetVersion: 1,
        packetId: a.packetId,
        task: a.task,
        catalogRowId: fieldId,
        proposedFacts: a.evidence.map((item) => item.fact),
        sources: physicalServicesSources(a),
        supportingPassages: a.evidence.map(({ fact }) => ({
          factId: fact.factId,
          sourceId: fact.sourceId,
          passage: fact.supportingPassage,
          ...(fact.supportingLocator !== undefined ? { locator: fact.supportingLocator } : {}),
        })),
        authoritiesSearched: a.lookup.searched,
        conflicts: [],
        openQuestions: [],
        limitations: { toolLimitations: a.lookupLimitations, inputLimitations: [] },
        usage: { toolCalls: 0, elapsedMs: 0 },
        producedAt: a.producedAt,
      };
      switch (a.lookup.outcome) {
        case 'supported': {
          const kind = getField(fieldId).valueKind;
          const distinct = distinctServicesValues(
            kind,
            a.evidence.map((item) => item.fact.value),
          );
          if (distinct.length > 1) {
            packet.resolutionStatus = 'conflicting';
            packet.conflicts = [
              {
                conflictId: `conflict-${fieldId}`,
                subjectId: fieldId,
                evidenceIds: a.evidence.map((item) => item.evidenceId),
                description: `${a.evidence.length} PB-027 sources disagree: ${distinct.join(' vs ')}`,
                recordedAt: a.producedAt,
              },
            ];
          } else {
            packet.resolutionStatus = 'evidenced';
            packet.value = a.evidence[0].fact.value;
          }
          break;
        }
        case 'not-found':
          packet.resolutionStatus = 'not-found';
          packet.limitations.inputLimitations = [
            'The cited search returned no record; this is not a finding of absence.',
          ];
          break;
        case 'unavailable':
          packet.resolutionStatus = 'unavailable';
          packet.openQuestions = [
            question('What would make the holding source readable?', a.lookup.reason),
          ];
          packet.limitations.inputLimitations = [
            `Holding source could not be read: ${a.lookup.reason}`,
          ];
          break;
        case 'requires-document':
          packet.resolutionStatus = 'requires-document';
          packet.openQuestions = [
            question(
              `Which customer document answers ${fieldId}?`,
              a.lookup.reason,
              a.lookup.requestedDocuments,
            ),
          ];
          break;
      }
      const result = { assignmentSha256: task.assignmentSha256, packet };
      // The real adapter parses the reply against the request's output schema; do the same.
      const structured = launch.outputSchema.parse(result);
      return {
        finalText: JSON.stringify(result),
        structured,
        sessionId: `scripted-physical-services-${launches}`,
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
    limits: { maxElapsedMs: 30_000, maxOutputTokens: 2048 },
  };
  const plan = await runPhysicalServicesSynthesis(
    ws,
    TASK_ID,
    { handoff: services },
    { ...options, dryRun: true },
  );
  console.log('\nDry run (nothing launched, nothing written):');
  for (const o of plan.outcomes) {
    console.log(
      `  ${o.fieldId.padEnd(28)} ${o.kind.padEnd(8)}`,
      o.kind === 'planned'
        ? `${o.lookupOutcome.padEnd(18)} ${o.evidenceCount} evidence item(s), ${o.requestBytes} request bytes`
        : o.reason,
    );
  }

  const synthesis = await runPhysicalServicesSynthesis(
    ws,
    TASK_ID,
    { handoff: services, runtime: scriptedRuntime },
    options,
  );
  console.log('\nSynthesis on the scripted runtime:');
  const store = readEvidenceStore(ws, TASK_ID);
  for (const o of synthesis.outcomes) {
    if (o.kind === 'adopted') {
      const packet = store.packets.find((p) => p.catalogRowId === o.fieldId);
      const value = packet?.value !== undefined ? JSON.stringify(packet.value) : '(no value)';
      const extra =
        packet?.resolutionStatus === 'requires-document'
          ? `asks for: ${packet.openQuestions.flatMap((q) => q.requestedDocuments).join('; ')}`
          : packet?.resolutionStatus === 'not-found'
            ? `searched: ${packet.authoritiesSearched.map((s) => s.name).join('; ')}`
            : packet?.resolutionStatus === 'unavailable'
              ? `holding source: ${packet.sources.map((s) => s.citation).join('; ')}`
              : `${packet?.sources.length ?? 0} source(s), ${o.adoption.reusedEvidenceIds.length}/${o.adoption.evidenceIds.length} evidence reused`;
      console.log(
        `  ${o.fieldId.padEnd(28)} adopted  ${o.resolutionStatus.padEnd(18)} ${value}\n` +
          `  ${''.padEnd(28)}          ${extra}`,
      );
    } else if (o.kind === 'refused') {
      console.log(`  ${o.fieldId.padEnd(28)} refused  ${o.reason}`);
    } else {
      console.log(`  ${o.fieldId.padEnd(28)} ${o.kind.padEnd(8)} ${o.reason ?? ''}`);
    }
  }
  console.log(
    `\nStore: ${store.packets.length} physical-services packet(s) on ${store.evidence.length} evidence item(s) ` +
      `from ${store.sources.length} source(s); ${store.conflicts.length} conflict record(s).`,
  );
  console.log(`Launches: ${synthesis.usage.requests}; no model was called and no key was used.`);

  const statuses = synthesis.outcomes.map((o) =>
    o.kind === 'adopted' ? o.resolutionStatus : o.kind,
  );
  const expected = [
    'evidenced',
    'conflicting',
    'requires-document',
    'not-found',
    'unavailable',
    'refused',
  ];
  if (JSON.stringify(statuses) !== JSON.stringify(expected)) {
    throw new Error(`expected ${expected.join(', ')}; got ${statuses.join(', ')}`);
  }
  if (JSON.stringify(store.packets).includes('Adequate capacity')) {
    throw new Error("the map's capacity claim must never reach a packet");
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  exitCode = 1;
} finally {
  rmSync(bundleDir, { recursive: true, force: true });
}
process.exit(exitCode);
