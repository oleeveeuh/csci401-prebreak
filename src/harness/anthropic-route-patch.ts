/**
 * A harness profile patch that configures the pinned sdk profile's
 * multi-provider LLM adapter (`@deepseek-ai/dsh-llm-pi-ai`, mounted but
 * route-less by default) with an Anthropic route, so a run may select
 * `provider: 'anthropic'` and a catalog model id instead of the default
 * DeepSeek route.
 *
 * The patch is pure configuration and carries NO secret: it names the
 * environment variable the route's `apiKeyEnv` credential reference resolves
 * per request, and the variable itself reaches the harness child only
 * through the profile-config child-environment allowlist. The route is
 * inert unless selected — the default DeepSeek route is untouched. Model
 * ids, endpoints, and wire protocols come from the installed pi-ai catalog,
 * so catalog models work without changes here.
 *
 * Verified against the pinned harness (0.1.5-rc.2): a patched sdk profile
 * accepts the initialize handshake for `anthropic` routes; the credential
 * is only demanded when a prompt is actually sent (`MISSING_CREDENTIAL`).
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dumpRowBlocks } from './no-delegation-patch.js';

/** The provider route name a request selects with `provider: 'anthropic'`. */
export const ANTHROPIC_ROUTE_PROVIDER = 'anthropic' as const;

/** The env var the route's credential reference names — never the secret itself. */
export const ANTHROPIC_API_KEY_ENV = 'ANTHROPIC_API_KEY' as const;

/** The sdk profile's mounted multi-provider adapter row the patch configures. */
export const LLM_PI_AI_ROW_ID = 'llm-pi-ai' as const;

/** The patch file's YAML: one config merge into the mounted adapter row. */
export function anthropicRoutePatchYaml(): string {
  return [
    `- id: ${LLM_PI_AI_ROW_ID}`,
    '  config:',
    '    providers:',
    `      ${ANTHROPIC_ROUTE_PROVIDER}:`,
    `        apiKeyEnv: ${ANTHROPIC_API_KEY_ENV}`,
    '',
  ].join('\n');
}

/** A patch file written to its own temporary directory; `remove()` deletes both. */
export interface AnthropicRoutePatchFile {
  path: string;
  remove(): void;
}

/** Write the patch to a fresh temporary directory for one runtime launch. */
export function writeAnthropicRoutePatch(): AnthropicRoutePatchFile {
  const dir = mkdtempSync(join(tmpdir(), 'prebreak-dsh-route-'));
  const path = join(dir, 'anthropic-route.patch.yml');
  writeFileSync(path, anthropicRoutePatchYaml(), { flag: 'wx' });
  return { path, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

/** True when a `--dump-config` dump's llm-pi-ai row carries the Anthropic route. */
export function dumpHasAnthropicRoute(dump: string): boolean {
  const block = dumpRowBlocks(dump).get(LLM_PI_AI_ROW_ID);
  return (
    block !== undefined &&
    block.includes(`      ${ANTHROPIC_ROUTE_PROVIDER}:`) &&
    block.includes(`apiKeyEnv: ${ANTHROPIC_API_KEY_ENV}`)
  );
}
