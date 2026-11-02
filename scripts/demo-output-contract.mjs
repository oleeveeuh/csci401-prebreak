/** PB-042 finalized output contract demonstration. Execute only inside a sandbox. */
import assert from 'node:assert/strict';
import console from 'node:console';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { initializeStakeholderWorkspace } from '../dist/orchestration/stakeholder-workspace.js';
import {
  initializeFieldCoverage,
  saveFieldCoverage,
  transitionField,
} from '../dist/orchestration/field-coverage.js';
import { appendEvidence } from '../dist/evidence/store.js';
import { prepareEvidenceOutput } from '../dist/evidence/prepare-output.js';
import { saveResearchResult, readResearchResult } from '../dist/output/research-result.js';
import { artifactHash, canonicalJson } from '../dist/orchestration/task-artifacts.js';

mkdirSync(resolve('tmp'), { recursive: true });
const root = mkdtempSync(join(resolve('tmp'), 'output-contract-demo-'));
const TASK = 'output-contract-demo-task';
const RETRIEVED_ON = '2026-11-01';

// One requested field per supported value kind, per the sponsor catalog v1.
const VALUES = {
  'parcel.apn': { kind: 'text', value: '0123-456-789' },
  'parcel.gross_acres': { kind: 'number', value: 0.25 },
  'land_use.housing_element_site': { kind: 'boolean', value: false },
  'transfer.last_date': { kind: 'date', value: '2019-08-14' },
  'land_use.pending_applications': {
    kind: 'list',
    value: ['Vesting Tentative Map 12345', 'Conditional Use Permit 67890'],
  },
  'physical.slope': { kind: 'range', value: { min: 2, max: 9 } },
  'parcel.location': { kind: 'location', value: { lat: 34.0556, lon: -117.1825 } },
};
const FIELD_IDS = Object.keys(VALUES);
// The verbatim source-string each evidence item stores, one per value kind.
const VERBATIM = {
  'parcel.apn': '0123-456-789',
  'parcel.gross_acres': '0.25',
  'land_use.housing_element_site': 'false',
  'transfer.last_date': '2019-08-14',
  'land_use.pending_applications': '["Vesting Tentative Map 12345","Conditional Use Permit 67890"]',
  'physical.slope': '2-9',
  'parcel.location': '34.0556,-117.1825',
};

const request = {
  version: 1,
  taskId: TASK,
  objective: 'Demonstrate the finalized PB-042 output contract on synthetic evidence',
  subject: { apn: '0123-456-789', address: '100 Main Street, Example, CA 90000' },
  projectContext: {},
  requestedFieldIds: FIELD_IDS,
  existingFindings: [],
  documents: [],
};
const ws = initializeStakeholderWorkspace(
  request,
  { taskId: TASK, pathBase: 'caller-input-bundle', entries: [], createdAt: RETRIEVED_ON },
  root,
);
assert.equal(ws.ok, true);

const assignments = FIELD_IDS.map((fieldId) => ({
  taskId: `assignment-${fieldId}`,
  catalogRowId: fieldId,
  question: `What is the ${fieldId} value for the synthetic parcel?`,
  jurisdictions: ['US-CA'],
  assignedRole: 'site-parcel-researcher',
  createdAt: RETRIEVED_ON,
}));
const evidence = FIELD_IDS.map((fieldId) => ({
  evidenceId: `evidence-${fieldId}`,
  subjectId: fieldId,
  fact: {
    factId: `fact-${fieldId}`,
    value: VERBATIM[fieldId],
    supportingPassage: `The record states the value verbatim: ${VERBATIM[fieldId]}`,
    supportingLocator: 'record line 1',
    sourceId: `source-${fieldId}`,
    claimType: 'document-extract',
    derivation: 'source-extracted-value',
  },
  confidence: 'high',
  confidenceRationale: 'The fixture record states the value directly.',
  recordedAt: RETRIEVED_ON,
}));
const sources = FIELD_IDS.map((fieldId) => ({
  sourceId: `source-${fieldId}`,
  citation: 'Synthetic county record (fictional fixture, never fetched)',
  publisher: 'Example County',
  authority: 'agency-database',
  retrievedOn: RETRIEVED_ON,
}));
const exportSources = FIELD_IDS.map((fieldId) => ({
  sourceId: `source-${fieldId}`,
  authorityLevel: 'county',
  output: {
    id: `source-${fieldId}`,
    sourceType: 'assessor',
    publisher: 'Example County',
    title: 'Synthetic parcel record',
    locator: `https://example.test/records/${fieldId}`,
    primary: true,
  },
}));
const packets = FIELD_IDS.map((fieldId) => ({
  packetVersion: 1,
  packetId: `packet-${fieldId}`,
  task: assignments.find((a) => a.catalogRowId === fieldId),
  catalogRowId: fieldId,
  value: VERBATIM[fieldId],
  resolutionStatus: 'evidenced',
  proposedFacts: [evidence.find((e) => e.subjectId === fieldId).fact],
  sources: sources.filter((s) => s.sourceId === `source-${fieldId}`),
  supportingPassages: [
    {
      factId: `fact-${fieldId}`,
      sourceId: `source-${fieldId}`,
      passage: evidence.find((e) => e.subjectId === fieldId).fact.supportingPassage,
      locator: 'record line 1',
    },
  ],
  conflicts: [],
  // Representative authority searches on two packets; others record none.
  authoritiesSearched:
    fieldId === 'parcel.apn'
      ? [
          {
            name: 'Example County Assessor',
            authority: 'agency-database',
            jurisdiction: 'US-CA',
            query: 'parcel detail by APN 0123-456-789',
            found: true,
          },
          {
            name: 'Example City Planning Portal',
            authority: 'agency-database',
            query: 'pending applications by address',
            found: false,
          },
        ]
      : [],
  openQuestions: [],
  limitations: { toolLimitations: [], inputLimitations: [] },
  usage: { toolCalls: 1, elapsedMs: 5 },
  producedAt: RETRIEVED_ON,
}));
appendEvidence(ws.workspacePath, {
  taskId: TASK,
  assignments,
  evidence,
  sources,
  exportSources,
  packets,
});

const prepared = prepareEvidenceOutput(ws.workspacePath, TASK, {
  patchId: 'output-contract-demo-patch',
  decisions: FIELD_IDS.map((fieldId) => ({
    finding: {
      fieldId,
      status: 'evidenced',
      value: VALUES[fieldId],
      sourceIds: [`source-${fieldId}`],
      inputFactIds: [],
      candidates: [],
      documentTypes: [],
    },
    evidenceIds: [`evidence-${fieldId}`],
    packetIds: [`packet-${fieldId}`],
    valueMappings: [{ evidenceId: `evidence-${fieldId}`, value: VALUES[fieldId] }],
    rationale: 'Explicit typed interpretation of the fixture record; not independently verified.',
  })),
});

const initialized = initializeFieldCoverage(ws.workspacePath);
assert.equal(initialized.ok, true);
let coverage = initialized.coverage;
for (const fieldId of FIELD_IDS) {
  for (const state of ['assigned', 'attempted'])
    coverage = transitionField(coverage, fieldId, state);
  coverage = transitionField(coverage, fieldId, 'completed', 'evidenced');
}
saveFieldCoverage(ws.workspacePath, coverage);

const saved = saveResearchResult(ws.workspacePath, {
  ...prepared,
  summary: 'All seven value kinds exported from synthetic evidence; nothing verified.',
  supportingPaths: prepared.supportingPaths,
});
const output = readResearchResult(ws.workspacePath, TASK, saved.relativePath);

// Finalized contract assertions.
const envelope = JSON.parse(readFileSync(saved.path, 'utf8'));
assert.equal(envelope.formatVersion, 'research-result-2');
assert.deepEqual([...new Set(output.dossierPatches[0].facts.map((f) => f.value.kind))].sort(), [
  'boolean',
  'date',
  'list',
  'location',
  'number',
  'range',
  'text',
]);
assert.deepEqual(output.dossierPatches[0].controls, []);
assert.equal(output.dossierPatches[0].authoritySearches.length, 2);
assert.deepEqual(
  output.dossierPatches[0].authoritySearches.map((s) => s.found),
  [false, true],
);
assert.ok(
  output.dossierPatches[0].authoritySearches.every((s) => s.authorityLevel === undefined),
  'authority levels are never inferred during preparation',
);
assert.equal(
  saveResearchResult(ws.workspacePath, { ...prepared, summary: saved.output.summary }).path,
  saved.path,
  'an identical repeat export is idempotent',
);

// Legacy path: a provisional research-result-1 snapshot stays readable.
const legacyOutput = JSON.parse(JSON.stringify(output));
legacyOutput.dossierPatches[0].facts.find((f) => f.fieldId === 'parcel.apn').value = {
  kind: 'text',
  value: ' ',
};
const legacySnapshot = {
  formatVersion: 'research-result-1',
  taskId: TASK,
  requestSha256: artifactHash(canonicalJson(request)),
  coverage: JSON.parse(
    readFileSync(join(ws.workspacePath, 'coverage/field-coverage.json'), 'utf8'),
  ),
  output: legacyOutput,
};
const legacyBytes = canonicalJson(legacySnapshot);
const legacyRelativePath = `output/research-result-${artifactHash(legacyBytes)}.json`;
writeFileSync(join(ws.workspacePath, legacyRelativePath), legacyBytes);
const legacyRead = readResearchResult(ws.workspacePath, TASK, legacyRelativePath);
assert.deepEqual(legacyRead, legacyOutput);
assert.equal(readFileSync(join(ws.workspacePath, legacyRelativePath), 'utf8'), legacyBytes);
// New exports may not use the provisional encoding.
assert.throws(() =>
  saveResearchResult(ws.workspacePath, {
    taskId: TASK,
    summary: legacyOutput.summary,
    dossierPatches: legacyOutput.dossierPatches,
    supportingPaths: [],
  }),
);

// The finalized snapshot still reloads alongside the legacy one.
assert.deepEqual(readResearchResult(ws.workspacePath, TASK, saved.relativePath), output);

console.log(
  JSON.stringify(
    {
      workspacePath: ws.workspacePath,
      finalizedResult: saved.path,
      legacySnapshot: join(ws.workspacePath, legacyRelativePath),
      checks:
        'PASS: seven value kinds exported -> authority searches carried -> controls empty -> research-result-2 written -> legacy research-result-1 read unchanged -> provisional encoding refused for new exports',
      valueKinds: output.dossierPatches[0].facts.map((f) => f.value.kind),
      authoritySearches: output.dossierPatches[0].authoritySearches,
    },
    null,
    2,
  ),
);
