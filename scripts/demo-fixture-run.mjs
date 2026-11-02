/**
 * Fixture end-to-end run: request JSON in, contract-valid ResearchOutput out.
 * Execute only inside a sandbox.
 *
 *   pnpm build && pnpm fixture-run:example [request.json]
 *
 * Runs every completed lookup stage on the fictional fixture resolvers —
 * PB-024 subject location, PB-025 assessor, PB-026 GIS, PB-027 services,
 * PB-028 zoning, PB-029 code and statute search, PB-030 planning history —
 * stores each stage's proposals in the PB-021 evidence store, applies the
 * fixed finding rules (src/evidence/finding-rules.ts), and saves a PB-019
 * research result.
 *
 * With no argument the request is the sponsor example's subject and project
 * context, asking for every catalog field. Supplied documents are dropped:
 * this run reads no files. No model is called and no credential is needed.
 * Everything here is fictional; the run shows the stages connect, not that
 * the engine can find real records.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import console from 'node:console';
import process from 'node:process';
import { fieldCatalog } from '../dist/schemas/field-catalog.js';
import { buildDocumentManifestFromDocuments } from '../dist/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../dist/orchestration/stakeholder-workspace.js';
import { normalizeSubjectLocation } from '../dist/orchestration/subject-location.js';
import { lookupParcelAssessor } from '../dist/orchestration/parcel-assessor.js';
import { lookupSiteGis } from '../dist/orchestration/site-gis.js';
import { lookupSiteServices } from '../dist/orchestration/site-services.js';
import { lookupZoningPlanning } from '../dist/orchestration/zoning-planning.js';
import { searchCodesAndStatutes } from '../dist/orchestration/code-statute-search.js';
import { lookupPlanningHistory } from '../dist/orchestration/planning-history.js';
import { appendEvidence, readEvidenceStore } from '../dist/evidence/store.js';
import { decideFindings, limitToRequested } from '../dist/evidence/finding-rules.js';
import { prepareEvidenceOutput } from '../dist/evidence/prepare-output.js';
import {
  initializeFieldCoverage,
  markUnfinishedRemaining,
  saveFieldCoverage,
  transitionField,
} from '../dist/orchestration/field-coverage.js';
import { readResearchResult, saveResearchResult } from '../dist/output/research-result.js';
import { fixtureJurisdictionResolver } from './fixture-jurisdictions.mjs';
import { fixtureAssessorResolver } from './fixture-assessor.mjs';
import { fixtureGisResolver } from './fixture-gis.mjs';
import { fixtureServicesResolver } from './fixture-services.mjs';
import { fixtureZoningResolver } from './fixture-zoning.mjs';
import { fixtureCodeStatuteResolver } from './fixture-code-statute.mjs';
import { fixturePlanningHistoryResolver } from './fixture-planning-history.mjs';

const RETRIEVED_ON = '2026-11-01';
const now = () => new Date(`${RETRIEVED_ON}T00:00:00.000Z`);

// ─── Request ─────────────────────────────────────────────────────────────────
const inputPath = process.argv[2] ?? 'examples/sponsor/input.example.json';
const input = JSON.parse(readFileSync(resolve(inputPath), 'utf8'));
const request = {
  ...input,
  requestedFieldIds: process.argv[2]
    ? input.requestedFieldIds
    : fieldCatalog.fields.map((field) => field.id),
  documents: [],
};
const taskId = request.taskId;
if (input.documents?.length)
  console.log(`note: ${input.documents.length} supplied document(s) dropped; this run reads none`);

mkdirSync(resolve('tmp'), { recursive: true });
const runDir = mkdtempSync(join(resolve('tmp'), 'fixture-run-'));
const bundleDir = join(runDir, 'bundle');
mkdirSync(bundleDir);
const built = buildDocumentManifestFromDocuments({ taskId, documents: [] }, bundleDir);
if (!built.ok) throw new Error(`manifest build failed: ${JSON.stringify(built)}`);
const initialized = initializeStakeholderWorkspace(request, built.manifest, join(runDir, 'ws'));
if (!initialized.ok) throw new Error(`workspace init failed: ${JSON.stringify(initialized)}`);
const ws = initialized.workspacePath;

// ─── Lookup stages ───────────────────────────────────────────────────────────
const location = await normalizeSubjectLocation(ws, taskId, {
  resolver: fixtureJurisdictionResolver(),
  retrievedOn: RETRIEVED_ON,
});
const common = { locationPath: location.relativePath, retrievedOn: RETRIEVED_ON };
const stages = [{ card: 'PB-024', name: 'subject location', outcome: location }];
const run = async (card, name, lookup) => {
  const outcome = await lookup();
  stages.push({ card, name, outcome });
  return outcome;
};

await run('PB-025', 'parcel assessor', () =>
  lookupParcelAssessor(ws, taskId, { ...common, resolver: fixtureAssessorResolver(), now }),
);
await run('PB-026', 'site GIS', () =>
  lookupSiteGis(ws, taskId, { ...common, resolver: fixtureGisResolver() }),
);
await run('PB-027', 'site services', () =>
  lookupSiteServices(ws, taskId, { ...common, resolver: fixtureServicesResolver(), now }),
);
const zoning = await run('PB-028', 'zoning and planning', () =>
  lookupZoningPlanning(ws, taskId, { ...common, resolver: fixtureZoningResolver(), now }),
);
const zoningDistricts = [
  ...new Set(
    zoning.proposals.evidence
      .filter((item) => item.subjectId === 'land_use.base_zoning_code')
      .map((item) => item.fact.value),
  ),
];
const law = await run('PB-029', 'code and statute search', () =>
  searchCodesAndStatutes(ws, taskId, {
    ...common,
    resolver: fixtureCodeStatuteResolver(),
    now,
    zoningDistricts,
  }),
);
await run('PB-030', 'planning history', () =>
  lookupPlanningHistory(ws, taskId, {
    ...common,
    resolver: fixturePlanningHistoryResolver(),
    now,
    comparables: { maxResults: 10 },
  }),
);

for (const stage of stages) {
  const { batch, droppedFieldIds } = limitToRequested(
    stage.outcome.proposals,
    request.requestedFieldIds,
  );
  stage.stored = batch.evidence.length;
  stage.dropped = droppedFieldIds.length;
  if (batch.sources.length || batch.facts.length) appendEvidence(ws, batch);
}

// ─── Findings, coverage, result ──────────────────────────────────────────────
const state = readEvidenceStore(ws, taskId);
const { decisions, skipped } = decideFindings(state, request.requestedFieldIds, {
  exclude: {
    evidenceIds: new Set(law.proposals.evidence.map((item) => item.evidenceId)),
    reason: 'only PB-029 quotations; interpreting them is PB-032/PB-033 work',
  },
});
if (decisions.length === 0) throw new Error('no field had value evidence; nothing to export');
const prepared = prepareEvidenceOutput(ws, taskId, { patchId: 'fixture-run', decisions });

const coverageInit = initializeFieldCoverage(ws);
if (!coverageInit.ok) throw new Error(`coverage init failed: ${JSON.stringify(coverageInit)}`);
let coverage = coverageInit.coverage;
for (const { finding } of decisions) {
  for (const step of ['assigned', 'attempted'])
    coverage = transitionField(coverage, finding.fieldId, step);
  coverage = transitionField(coverage, finding.fieldId, 'completed', finding.status);
}
saveFieldCoverage(ws, markUnfinishedRemaining(coverage));

const count = (status) => decisions.filter((d) => d.finding.status === status).length;
const summary =
  `Fixture run on fictional data: ${request.requestedFieldIds.length} field(s) requested, ` +
  `${count('evidenced')} evidenced, ${count('conflicting')} conflicting, ` +
  `${skipped.length} remaining. Values come from offline fixture resolvers and are not real records.`;
const saved = saveResearchResult(ws, {
  ...prepared,
  summary,
  supportingPaths: [
    ...prepared.supportingPaths,
    ...stages.map(({ outcome }) => outcome.relativePath),
  ],
});
const output = readResearchResult(ws, taskId, saved.relativePath);
const outputCopy = join(runDir, 'research-output.json');
writeFileSync(outputCopy, `${JSON.stringify(output, null, 2)}\n`);

// ─── Report ──────────────────────────────────────────────────────────────────
console.log('\nStages (fictional fixture resolvers):');
for (const { card, name, outcome, stored, dropped } of stages) {
  const kind = outcome.result.kind ?? outcome.result.status ?? 'done';
  const note = dropped ? ` (dropped evidence for ${dropped} unrequested fields)` : '';
  console.log(`  ${card} ${name.padEnd(24)} ${String(kind).padEnd(12)} ${stored} evidence${note}`);
}
console.log(
  `\nEvidence store: ${state.sources.length} sources, ${state.evidence.length} evidence, ${state.conflicts.length} conflicts`,
);
console.log('\nFindings:');
for (const { finding } of decisions) {
  const shown =
    finding.status === 'conflicting'
      ? finding.candidates.map((c) => JSON.stringify(c.value.value)).join(' vs ')
      : JSON.stringify(finding.value.value);
  console.log(`  ${finding.status.padEnd(11)} ${finding.fieldId.padEnd(40)} ${shown.slice(0, 70)}`);
}
const reasons = new Map();
for (const { reason } of skipped) reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
console.log('\nRemaining fields, by reason:');
for (const [reason, n] of [...reasons].sort((a, b) => b[1] - a[1]))
  console.log(`  ${String(n).padStart(3)}  ${reason}`);
console.log(`\n${summary}`);
console.log(`Result artifact: ${saved.path}`);
console.log(`Readable copy  : ${outputCopy}`);
