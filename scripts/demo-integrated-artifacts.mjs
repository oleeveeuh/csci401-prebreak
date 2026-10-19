/** End-to-end synthetic artifact handoff. Execute only inside a sandbox. */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { URL } from 'node:url';
import console from 'node:console';
import { initializeStakeholderWorkspace } from '../dist/orchestration/stakeholder-workspace.js';
import { buildDocumentManifestFromRequest } from '../dist/orchestration/document-manifest.js';
import {
  initializeFieldCoverage,
  saveFieldCoverage,
  transitionField,
} from '../dist/orchestration/field-coverage.js';
import { extractWorkspaceDocuments } from '../dist/documents/extraction.js';
import { appendEvidence, readEvidenceStore } from '../dist/evidence/store.js';
import { prepareEvidenceOutput } from '../dist/evidence/prepare-output.js';
import { saveResearchResult, readResearchResult } from '../dist/output/research-result.js';

mkdirSync(resolve('tmp'), { recursive: true });
const root = mkdtempSync(join(resolve('tmp'), 'integrated-demo-'));
const bundle = join(root, 'synthetic-inputs');
mkdirSync(bundle);
const batch = JSON.parse(
  readFileSync(new URL('../tests/fixtures/pb-021/evidence.json', import.meta.url), 'utf8'),
);
const text = batch.evidence.map((e) => e.fact.supportingPassage).join('\n');
writeFileSync(join(bundle, 'synthetic-claims.txt'), text);
const request = {
  version: 1,
  taskId: batch.taskId,
  objective: 'Synthetic artifact integration',
  subject: { address: 'Fictional site' },
  projectContext: {},
  requestedFieldIds: ['land_use.base_zoning_code'],
  existingFindings: [],
  documents: [{ id: 'synthetic-text', name: 'Synthetic claims', path: 'synthetic-claims.txt' }],
};
const manifest = buildDocumentManifestFromRequest(request, bundle);
assert.equal(manifest.ok, true);
const ws = initializeStakeholderWorkspace(request, manifest.manifest, root);
assert.equal(ws.ok, true);
const before = readFileSync(join(ws.workspacePath, 'inputs/document-manifest.json'));
const extraction = await extractWorkspaceDocuments(ws.workspacePath, batch.taskId, bundle);
assert.equal(extraction.results[0].status, 'success');
const extracted = extraction.results[0];
for (const [i, evidence] of batch.evidence.entries()) {
  const segment = extracted.segments[i];
  assert.equal(segment.text, evidence.fact.supportingPassage);
  const locator = `document:synthetic-text;sha256:${extracted.observedSha256};line:${segment.line}`;
  evidence.fact.supportingLocator = locator;
  const source = batch.sources.find((s) => s.sourceId === evidence.fact.sourceId);
  delete source.url;
  source.citation = locator;
  source.publisher = 'Synthetic fixture author';
  source.authority = 'primary-document';
  const metadata = batch.exportSources.find((s) => s.sourceId === source.sourceId);
  delete metadata.authorityLevel;
  metadata.output.publisher = source.publisher;
  metadata.output.sourceType = 'provided-document';
  metadata.output.locator = locator;
  metadata.output.primary = false;
}
appendEvidence(ws.workspacePath, batch);
assert.equal(appendEvidence(ws.workspacePath, batch).repeated, true);
const prepared = prepareEvidenceOutput(ws.workspacePath, batch.taskId, {
  patchId: 'synthetic-zoning',
  decisions: [
    {
      finding: {
        fieldId: 'land_use.base_zoning_code',
        status: 'conflicting',
        sourceIds: batch.sources.map((s) => s.sourceId),
        inputFactIds: [],
        documentTypes: [],
        candidates: batch.evidence.map((e) => ({
          value: { kind: 'text', value: e.fact.value },
          sourceIds: [e.fact.sourceId],
        })),
      },
      evidenceIds: batch.evidence.map((e) => e.evidenceId),
      packetIds: [],
      valueMappings: batch.evidence.map((e) => ({
        evidenceId: e.evidenceId,
        value: { kind: 'text', value: e.fact.value },
      })),
      rationale:
        'Explicit synthetic text interpretation; values have not been independently verified.',
    },
  ],
});
const initialized = initializeFieldCoverage(ws.workspacePath);
assert.equal(initialized.ok, true);
let coverage = initialized.coverage;
for (const state of ['assigned', 'attempted'])
  coverage = transitionField(coverage, 'land_use.base_zoning_code', state);
coverage = transitionField(coverage, 'land_use.base_zoning_code', 'completed', 'conflicting');
saveFieldCoverage(ws.workspacePath, coverage);
const saved = saveResearchResult(ws.workspacePath, {
  ...prepared,
  summary: 'Two synthetic statements disagree; both retained.',
  supportingPaths: [...prepared.supportingPaths, extraction.relativePath],
});
const loaded = readResearchResult(ws.workspacePath, batch.taskId, saved.relativePath);
assert.deepEqual(loaded.attemptedFieldIds, ['land_use.base_zoning_code']);
assert.deepEqual(loaded.remainingFieldIds, []);
assert.deepEqual(
  loaded.dossierPatches[0].facts[0].candidates.map((c) => c.value.value),
  ['R-4', 'MU-2'],
);
assert.equal(readEvidenceStore(ws.workspacePath, batch.taskId).conflicts.length, 1);
assert.deepEqual(readFileSync(join(ws.workspacePath, 'inputs/document-manifest.json')), before);
assert.equal(readFileSync(join(bundle, 'synthetic-claims.txt'), 'utf8'), text);
console.log(
  JSON.stringify(
    {
      workspacePath: ws.workspacePath,
      resultPath: saved.path,
      checks:
        'PASS: extraction -> evidence -> explicit preparation -> coverage -> export -> reload',
      candidates: loaded.dossierPatches[0].facts[0].candidates,
    },
    null,
    2,
  ),
);
