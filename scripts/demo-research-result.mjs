/** Synthetic fixture demonstration. Run only in a sandbox after building. */
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { URL } from 'node:url';
import console from 'node:console';
import { initializeStakeholderWorkspace } from '../dist/orchestration/stakeholder-workspace.js';
import {
  initializeFieldCoverage,
  saveFieldCoverage,
} from '../dist/orchestration/field-coverage.js';
import { saveResearchResult, readResearchResult } from '../dist/output/research-result.js';
const fixture = (name) =>
  JSON.parse(
    readFileSync(new URL(`../tests/fixtures/pb-006/${name}.json`, import.meta.url), 'utf8'),
  );
const request = fixture('request-valid-no-documents');
const result = fixture('result-valid-sponsor-partial');
request.requestedFieldIds = [...result.attemptedFieldIds, ...result.remainingFieldIds];
mkdirSync(resolve('tmp'), { recursive: true });
const root = mkdtempSync(join(resolve('tmp'), 'result-demo-'));
const workspace = initializeStakeholderWorkspace(
  request,
  {
    taskId: request.taskId,
    pathBase: 'caller-input-bundle',
    entries: [],
    createdAt: '2026-10-14T00:00:00Z',
  },
  root,
);
if (!workspace.ok) throw new Error(JSON.stringify(workspace));
const coverage = initializeFieldCoverage(workspace.workspacePath);
if (!coverage.ok) throw new Error(JSON.stringify(coverage));
for (const record of coverage.coverage.records) {
  const fact = result.dossierPatches
    .flatMap((p) => p.facts)
    .find((f) => f.fieldId === record.fieldId);
  if (fact) {
    record.state = 'completed';
    record.findingStatus = fact.status;
  }
}
saveFieldCoverage(workspace.workspacePath, coverage.coverage);
const saved = saveResearchResult(workspace.workspacePath, {
  taskId: request.taskId,
  summary: result.summary,
  dossierPatches: result.dossierPatches,
  supportingPaths: [],
});
const loaded = readResearchResult(workspace.workspacePath, request.taskId, saved.relativePath);
console.log(
  JSON.stringify(
    {
      path: saved.path,
      attempted: loaded.attemptedFieldIds,
      remaining: loaded.remainingFieldIds,
      conflict: loaded.dossierPatches[0].facts[1],
    },
    null,
    2,
  ),
);
