/** Credential-free synthetic demo. Run only in a sandbox, after building. */
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import console from 'node:console';
import { sponsorContractPath } from '../dist/schemas/field-catalog.js';
import { buildDocumentManifestFromRequest } from '../dist/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../dist/orchestration/stakeholder-workspace.js';
import { initializeFieldCoverage } from '../dist/orchestration/field-coverage.js';
import { readTaskContext } from '../dist/orchestration/task-artifacts.js';
mkdirSync(resolve('tmp'), { recursive: true });
const root = mkdtempSync(join(resolve('tmp'), 'foundation-demo-'));
const request = JSON.parse(readFileSync(sponsorContractPath('input.example.json'), 'utf8'));
const manifest = buildDocumentManifestFromRequest(request, root);
if (!manifest.ok) throw new Error(JSON.stringify(manifest));
const workspace = initializeStakeholderWorkspace(request, manifest.manifest, root);
if (!workspace.ok) throw new Error(JSON.stringify(workspace));
const coverage = initializeFieldCoverage(workspace.workspacePath);
if (!coverage.ok) throw new Error(JSON.stringify(coverage));
readTaskContext(workspace.workspacePath, request.taskId);
console.log(
  JSON.stringify(
    {
      workspacePath: workspace.workspacePath,
      requested: coverage.coverage.records.length,
      documentStatus: manifest.manifest.entries[0].status,
      states: coverage.coverage.records.map((r) => r.state),
    },
    null,
    2,
  ),
);
