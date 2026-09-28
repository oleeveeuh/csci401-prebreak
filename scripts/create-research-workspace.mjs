/** Credential-free PB-003 intake demo; run `pnpm build` first. Never deletes workspaces. */
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import console from 'node:console';
import process from 'node:process';
import { createRequestedFieldLookup } from '../dist/schemas/research-request.js';
import {
  initializeResearchWorkspace,
  inspectResearchWorkspace,
} from '../dist/orchestration/research-workspace.js';

const { values } = parseArgs({
  options: { request: { type: 'string' }, catalog: { type: 'string' }, root: { type: 'string' } },
});
const request = JSON.parse(
  readFileSync(resolve(values.request ?? 'examples/sponsor/input.example.json'), 'utf8'),
);
const catalog = createRequestedFieldLookup(
  JSON.parse(
    readFileSync(
      resolve(values.catalog ?? 'examples/sponsor/site-dossier-catalog.v1.json'),
      'utf8',
    ),
  ),
);
let root;
if (values.root) {
  root = resolve(values.root);
} else {
  mkdirSync(resolve('tmp'), { recursive: true });
  root = mkdtempSync(join(resolve('tmp'), 'research-intake-'));
}
const result = initializeResearchWorkspace(request, root, catalog);
const inspection = inspectResearchWorkspace(result.workspacePath);
console.log(JSON.stringify({ ...result, inspection }, null, 2));
console.log(
  'Intake only: all requested fields remain unattempted. Document references have not been opened.',
);
if (!inspection.valid) process.exitCode = 1;
