/**
 * Tests for the Anthropic llm-pi-ai route: the patch file itself (config
 * only, never a secret), the composed sdk profile, the child-env credential
 * passthrough, and real adapter boots that select the route — all
 * credential-free. The route is only exercised with a prompt when a real
 * ANTHROPIC_API_KEY is present; nothing here needs one.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  ANTHROPIC_API_KEY_ENV,
  anthropicRoutePatchYaml,
  dumpHasAnthropicRoute,
  LLM_PI_AI_ROW_ID,
  writeAnthropicRoutePatch,
} from '../../src/harness/anthropic-route-patch.js';
import { dumpRowBlocks } from '../../src/harness/no-delegation-patch.js';
import { resolveDshBin } from '../../src/harness/verify-installation.js';
import { DeepSeekHarnessRuntime } from '../../src/harness/deepseek-adapter.js';
import { buildChildEnv, parseProfileConfig } from '../../src/harness/profile-config.js';

const homes: string[] = [];
const newHome = () => {
  const home = mkdtempSync(join(tmpdir(), 'prebreak-anthropic-route-test-'));
  homes.push(home);
  return home;
};
afterAll(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

describe('the anthropic route patch file', () => {
  it('configures exactly the llm-pi-ai anthropic route by env-var name', () => {
    expect(anthropicRoutePatchYaml()).toBe(
      [
        '- id: llm-pi-ai',
        '  config:',
        '    providers:',
        '      anthropic:',
        '        apiKeyEnv: ANTHROPIC_API_KEY',
        '',
      ].join('\n'),
    );
  });

  it('never contains a secret — only the credential reference name', () => {
    const yaml = anthropicRoutePatchYaml();
    expect(yaml).toContain(`apiKeyEnv: ${ANTHROPIC_API_KEY_ENV}`);
    expect(yaml).not.toMatch(/sk-[A-Za-z0-9]/);
    expect(yaml).not.toContain('apiKey:');
  });

  it('is written to its own temporary directory and removed with it', () => {
    const patch = writeAnthropicRoutePatch();
    expect(readFileSync(patch.path, 'utf8')).toBe(anthropicRoutePatchYaml());
    patch.remove();
    expect(existsSync(dirname(patch.path))).toBe(false);
  });
});

describe('reading the route out of a dumped config', () => {
  it('recognizes the route in the llm-pi-ai row and nowhere else', () => {
    const withRoute = [
      '- id: llm-pi-ai',
      "  name: '@deepseek-ai/dsh-llm-pi-ai'",
      '  config:',
      '    providers:',
      '      anthropic:',
      '        apiKeyEnv: ANTHROPIC_API_KEY',
      '- id: web-search-deepseek',
      '  config:',
      '    apiKeyEnv: DEEPSEEK_API_KEY',
    ].join('\n');
    expect(dumpHasAnthropicRoute(withRoute)).toBe(true);
    // A different row naming the same env var does not satisfy the check.
    expect(dumpHasAnthropicRoute(withRoute.split('\n').slice(6).join('\n'))).toBe(false);
    expect(dumpHasAnthropicRoute('')).toBe(false);
  });
});

describe('the pinned sdk profile with and without the route patch', () => {
  const bin = resolveDshBin();
  if (!bin.ok) throw new Error(bin.detail);

  function dumpSdk(extraArgs: string[]): string {
    const result = spawnSync(
      process.execPath,
      [bin.ok ? bin.bin : '', '--profile', 'sdk', ...extraArgs, '--dump-config'],
      { encoding: 'utf8', env: { DSH_HOME: newHome() }, timeout: 120_000 },
    );
    if (result.status !== 0) throw new Error(`dump failed: ${result.stderr}`);
    return result.stdout;
  }

  it('has no anthropic route without the patch', () => {
    expect(dumpHasAnthropicRoute(dumpSdk([]))).toBe(false);
  }, 240_000);

  it('composes the route with the patch, changing no other row', () => {
    // The route patch alone: the delegation patch's effect on its own rows is
    // covered by no-delegation-patch.test.ts.
    const patch = writeAnthropicRoutePatch();
    try {
      const before = dumpRowBlocks(dumpSdk([]));
      const after = dumpRowBlocks(dumpSdk(['--patch', patch.path]));
      expect(dumpHasAnthropicRoute([...after.values()].join('\n'))).toBe(true);
      expect([...after.keys()]).toEqual([...before.keys()]);
      const strip = (text: string) => text.replace(/^# == .*$/gm, '').trim();
      for (const [id, block] of before) {
        if (id === LLM_PI_AI_ROW_ID) continue;
        expect(strip(after.get(id)!), id).toBe(strip(block));
      }
      expect(after.get(LLM_PI_AI_ROW_ID)).toContain('anthropic:');
    } finally {
      patch.remove();
    }
  }, 240_000);
});

describe('the child environment carries the anthropic credential only for the route', () => {
  const env = { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'sk-ant-test' };

  it('passes ANTHROPIC_API_KEY through only for anthropic-route runs', () => {
    const anthropic = parseProfileConfig({
      workspaceRoot: '/tmp/nonexistent-workspace',
      provider: 'anthropic',
      model: 'claude-haiku-4-5-20251001',
    });
    expect(buildChildEnv(anthropic, env)['ANTHROPIC_API_KEY']).toBe('sk-ant-test');
    // A default DeepSeek-route run never sees the Anthropic credential.
    const deepseek = parseProfileConfig({ workspaceRoot: '/tmp/nonexistent-workspace' });
    expect(buildChildEnv(deepseek, env)['ANTHROPIC_API_KEY']).toBeUndefined();
  });

  it('routes a programmatic credential to the selected provider slot', () => {
    const anthropic = parseProfileConfig({
      workspaceRoot: '/tmp/nonexistent-workspace',
      provider: 'anthropic',
      model: 'claude-haiku-4-5-20251001',
      apiKey: 'sk-ant-programmatic',
    });
    const child = buildChildEnv(anthropic, {});
    expect(child['ANTHROPIC_API_KEY']).toBe('sk-ant-programmatic');
    // The DeepSeek slot is untouched, so web search keeps its own key when
    // the ambient environment has one.
    expect(child['DEEPSEEK_API_KEY']).toBeUndefined();
  });

  it('keeps DeepSeek-route semantics unchanged', () => {
    const deepseek = parseProfileConfig({
      workspaceRoot: '/tmp/nonexistent-workspace',
      apiKey: 'sk-deepseek',
    });
    const child = buildChildEnv(deepseek, { DEEPSEEK_API_KEY: 'ambient' });
    expect(child['DEEPSEEK_API_KEY']).toBe('sk-deepseek');
    const keyless = buildChildEnv(parseProfileConfig({ workspaceRoot: '/tmp/x' }), {});
    expect(keyless['DEEPSEEK_API_KEY']).toBeUndefined();
    expect(JSON.stringify(child)).not.toContain('sk-ant-test');
  });
});

describe('the adapter boots through its own factory with each route', () => {
  const root = mkdtempSync(join(tmpdir(), 'prebreak-anthropic-adapter-'));
  const liveConfig = {
    workspaceRoot: root,
    permissionMode: 'workspace-write' as const,
    initializeTimeoutMs: 20_000,
  };

  it('initializes the default DeepSeek route without the route patch', async () => {
    const runtime = new DeepSeekHarnessRuntime(liveConfig);
    await runtime.start();
    expect(runtime.info.profile).toBe('sdk');
    await runtime.close();
  }, 120_000);

  it('initializes an anthropic route selection without any credential', async () => {
    // The route is validated at the initialize handshake; the credential is
    // only demanded when a prompt is sent, so this boot proves the adapter
    // composes the route patch and the harness accepts the selection.
    const runtime = new DeepSeekHarnessRuntime({
      ...liveConfig,
      provider: 'anthropic',
      model: 'claude-haiku-4-5-20251001',
    });
    await runtime.start();
    expect(runtime.info.profile).toBe('sdk');
    await runtime.close();
  }, 120_000);
});
