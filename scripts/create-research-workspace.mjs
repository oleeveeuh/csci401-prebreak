/** Credential-free PB-003 intake demo; run `pnpm build` first. Never deletes workspaces. */
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import console from 'node:console';
import process from 'node:process';
import {
  createRequestedFieldLookup,
  loadFieldCatalog,
  requestedFieldLookup,
  sponsorContractPath,
} from '../dist/schemas/field-catalog.js';
import {
  initializeResearchWorkspace,
  inspectResearchWorkspace,
} from '../dist/orchestration/research-workspace.js';

const { values } = parseArgs({
  options: { request: { type: 'string' }, catalog: { type: 'string' }, root: { type: 'string' } },
});
const request = JSON.parse(
  readFileSync(
    values.request ? resolve(values.request) : sponsorContractPath('input.example.json'),
    'utf8',
  ),
);
const catalog = values.catalog
  ? createRequestedFieldLookup(loadFieldCatalog(resolve(values.catalog)))
  : requestedFieldLookup;
let root;
if (values.root) {
  root = resolve(values.root);
} else {
  mkdirSync(resolve('tmp'), { recursive: true });
  root = mkdtempSync(join(resolve('tmp'), 'research-intake-'));
}
const result = initializeResearchWorkspace(request, root, catalog);
const inspection = inspectResearchWorkspace(result.workspacePath, catalog);
console.log(JSON.stringify({ ...result, inspection }, null, 2));
console.log(
  'Intake only: all requested fields remain unattempted. Document references have not been opened.',
);
if (!inspection.valid) process.exitCode = 1;
