/** Credential-free synthetic demonstration. Run in a sandbox after building. */
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { URL } from 'node:url';
import console from 'node:console';
import { initializeStakeholderWorkspace } from '../dist/orchestration/stakeholder-workspace.js';
import { appendEvidence, readEvidenceStore } from '../dist/evidence/store.js';
import { prepareEvidenceOutput } from '../dist/evidence/prepare-output.js';
mkdirSync(resolve('tmp'), { recursive: true });
const root = mkdtempSync(join(resolve('tmp'), 'evidence-demo-'));
const batch = JSON.parse(
  readFileSync(new URL('../tests/fixtures/pb-021/evidence.json', import.meta.url), 'utf8'),
);
const request = {
  version: 1,
  taskId: batch.taskId,
  objective: 'Synthetic evidence demonstration',
  subject: { address: 'Fictional site' },
  projectContext: {},
  requestedFieldIds: ['land_use.base_zoning_code'],
  existingFindings: [],
  documents: [],
};
const ws = initializeStakeholderWorkspace(
  request,
  { taskId: batch.taskId, pathBase: 'caller-input-bundle', entries: [], createdAt: '2026-10-14' },
  root,
);
if (!ws.ok) throw new Error(JSON.stringify(ws));
const saved = appendEvidence(ws.workspacePath, batch);
const retry = appendEvidence(ws.workspacePath, batch);
const loaded = readEvidenceStore(ws.workspacePath, batch.taskId);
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
      rationale: 'Explicit text mapping for synthetic fixture only; not independent verification.',
    },
  ],
});
console.log(
  JSON.stringify(
    {
      workspacePath: ws.workspacePath,
      transaction: saved.relativePath,
      repeated: retry.repeated,
      evidenceCount: loaded.evidence.length,
      conflictCount: loaded.conflicts.length,
      prepared,
    },
    null,
    2,
  ),
);
