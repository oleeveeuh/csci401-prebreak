/** Synthetic-only fixture demo. Run in a sandbox after building. */
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import console from 'node:console';
import { syntheticPdf } from './synthetic-pdf.mjs';
import { sponsorContractPath } from '../dist/schemas/field-catalog.js';
import { buildDocumentManifestFromRequest } from '../dist/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../dist/orchestration/stakeholder-workspace.js';
import {
  extractWorkspaceDocuments,
  readDocumentExtractions,
} from '../dist/documents/extraction.js';
mkdirSync(resolve('tmp'), { recursive: true });
const root = mkdtempSync(join(resolve('tmp'), 'extraction-demo-'));
const bundle = join(root, 'synthetic-inputs');
mkdirSync(bundle);
writeFileSync(join(bundle, 'synthetic.pdf'), syntheticPdf());
writeFileSync(
  join(bundle, 'notes.md'),
  '# Synthetic fixture\nNot evidence about any real property.',
);
const request = JSON.parse(readFileSync(sponsorContractPath('input.example.json'), 'utf8'));
request.documents = ['synthetic.pdf', 'notes.md'].map((name, i) => ({
  id: `synthetic-${i + 1}`,
  name,
  path: name,
}));
const manifest = buildDocumentManifestFromRequest(request, bundle);
if (!manifest.ok) throw new Error(JSON.stringify(manifest));
const ws = initializeStakeholderWorkspace(request, manifest.manifest, root);
if (!ws.ok) throw new Error(JSON.stringify(ws));
const saved = await extractWorkspaceDocuments(ws.workspacePath, request.taskId, bundle);
const loaded = readDocumentExtractions(ws.workspacePath, request.taskId, saved.relativePath);
console.log(
  JSON.stringify(
    {
      path: saved.path,
      documents: loaded.map((r) => ({
        id: r.baseline.documentId,
        status: r.status,
        hash: r.observedSha256,
        segments: r.segments,
      })),
    },
    null,
    2,
  ),
);
