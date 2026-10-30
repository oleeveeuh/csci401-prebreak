/**
 * Create an example Prebreak project workspace under tmp/example-workspaces/
 * (gitignored) using the labeled development catalog fixture, then run the
 * Workspace Lead skeleton against it.
 *
 * Usage: pnpm workspace:example [--project-id <id>] [--live]
 *                               [--provider <name>] [--model <id>]
 *
 *  - default: the demonstration subagent is the credential-free mock
 *    runtime — no API key, no model call.
 *  - --live: launch the DeepSeek Harness runtime and make ONE small real
 *    model call for the demonstration subagent. Costs a few cents at most.
 *    The model route selects the credential:
 *      - default (deepseek-official / deepseek-v4-flash): DEEPSEEK_API_KEY
 *      - --provider anthropic --model <id>: ANTHROPIC_API_KEY — the adapter
 *        configures the harness's multi-provider route for this (see
 *        src/harness/anthropic-route-patch.ts); any Anthropic catalog model
 *        id works, e.g. claude-haiku-4-5-20251001.
 *
 * The generated workspace is disposable test scaffolding, not committed.
 */
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  assertInsideRoot,
  initializeWorkspace,
  inspectWorkspace,
  sanitizeProjectDirName,
} from '../src/orchestration/workspace-initializer.js';
import { MockHarnessRuntime } from '../src/harness/mock-runtime.js';
import { DeepSeekHarnessRuntime } from '../src/harness/deepseek-adapter.js';
import type { HarnessRuntime } from '../src/harness/types.js';
import { runWorkspaceLeadSkeleton } from '../src/orchestration/workspace-lead.js';
import type { ProjectInput } from '../src/schemas/index.js';

// Load `.env` when present so a live run can pick up DEEPSEEK_API_KEY
// without extra tooling (Node >= 21.7 built-in).
if (existsSync('.env')) {
  process.loadEnvFile('.env');
}

const args = process.argv.slice(2);
const live = args.includes('--live');
const flagValue = (name: string): string | undefined => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] !== undefined ? (args[index + 1] as string) : undefined;
};
const projectId = flagValue('--project-id') ?? 'example-project';
const provider = flagValue('--provider') ?? 'deepseek-official';
const model =
  flagValue('--model') ?? (provider === 'deepseek-official' ? 'deepseek-v4-flash' : undefined);

const exampleInput: ProjectInput = {
  projectId,
  name: 'Example Project (generated)',
  // Synthetic locator for a credential-free demo, not a verified parcel.
  county: 'San Bernardino',
  parcelNumber: '0000-000-00-0000',
  targetUnits: 12,
  projectType: 'multifamily',
  description: 'Synthetic example: propose 12 rental homes while preserving street trees.',
  tenure: 'rental',
  suppliedOn: new Date().toISOString().slice(0, 10),
};

const examplesRoot = resolve('tmp/example-workspaces');
mkdirSync(examplesRoot, { recursive: true });
// The raw --project-id value is caller input: derive the same sanitized
// directory name initializeWorkspace will create before deleting anything,
// so the removal can never reach outside the examples root (and matches
// when the id needs sanitizing, e.g. "My Project" -> "my-project").
const target = join(examplesRoot, sanitizeProjectDirName(projectId));
assertInsideRoot(examplesRoot, target);
rmSync(target, { recursive: true, force: true });

const result = initializeWorkspace(exampleInput, examplesRoot, {
  allowDevelopmentCatalog: true,
});
console.log(`created workspace: ${result.workspacePath}`);
console.log(`format version:    ${result.formatVersion}`);
console.log(`catalog source:    ${result.catalogSource}`);
console.log('files:');
for (const file of result.files) {
  console.log(`  ${file}`);
}

const inspection = inspectWorkspace(result.workspacePath);
console.log(`inspection valid:  ${inspection.valid}`);

// Choose the runtime: real harness (needs a model credential) or the mock.
let runtime: HarnessRuntime;
if (live) {
  const fail = (message: string): never => {
    console.error(`ERROR: ${message}`);
    process.exit(1);
  };
  // Only the two routes this repository configures are supported; anything
  // else would boot and then fail the harness's own route validation.
  if (provider !== 'deepseek-official' && provider !== 'anthropic') {
    fail(
      `provider "${provider}" has no configured route. Supported: deepseek-official ` +
        '(default) and anthropic (the adapter configures it; see src/harness/anthropic-route-patch.ts).',
    );
  }
  if (provider !== 'deepseek-official' && model === undefined) {
    fail(`--provider ${provider} needs an explicit --model <id> (e.g. claude-haiku-4-5-20251001).`);
  }
  const apiKeyEnv = provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'DEEPSEEK_API_KEY';
  const apiKey = process.env[apiKeyEnv];
  if (apiKey === undefined || apiKey.length === 0) {
    fail(
      `--live with provider ${provider} needs ${apiKeyEnv}. Add it to your environment or a ` +
        'local .env file (see .env.example), or drop --live to use the mock runtime.',
    );
  }
  console.log(`runtime:           DeepSeek Harness (live — one small model call)`);
  console.log(`model route:       ${provider} / ${model}`);
  runtime = new DeepSeekHarnessRuntime({
    workspaceRoot: result.workspacePath,
    provider,
    ...(model !== undefined ? { model } : {}),
    apiKey: provider === 'deepseek-official' ? apiKey : undefined,
    permissionMode: 'workspace-write',
  });
} else {
  console.log('runtime:           mock (credential-free; pass --live for a real model call)');
  if (flagValue('--provider') !== undefined || flagValue('--model') !== undefined) {
    console.log(
      'note:              --provider/--model apply to --live runs only and were ignored.',
    );
  }
  runtime = new MockHarnessRuntime(result.workspacePath);
}

const lead = await runWorkspaceLeadSkeleton(exampleInput, result.workspacePath, runtime);
await runtime.close();
console.log(`skeleton run:      ${lead.status} (${lead.runId})`);
console.log(`packet status:     ${lead.packet?.resolutionStatus ?? 'none'}`);
console.log(`run record:        ${join(result.workspacePath, 'audit', 'audit-draft.json')}`);
console.log('\nThis workspace is disposable test scaffolding under tmp/ (gitignored).');
