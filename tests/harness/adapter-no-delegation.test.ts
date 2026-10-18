/**
 * PB-017: the DeepSeek adapter launches its runtime with the no-delegation
 * patch and removes the patch file on close. The SDK client is replaced so
 * no harness process or model is started.
 */
import { describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

const constructed: Array<{ patches?: string[] }> = [];

vi.mock('@deepseek-ai/dsh-sdk-client', () => ({
  DeepSeekHarness: class {
    constructor(options: { patches?: string[] }) {
      constructed.push(options);
    }
    async start(): Promise<void> {}
    async close(): Promise<void> {}
  },
}));

const { DeepSeekHarnessRuntime } = await import('../../src/harness/deepseek-adapter.js');
const { noDelegationPatchYaml } = await import('../../src/harness/no-delegation-patch.js');

describe('DeepSeekHarnessRuntime and the no-delegation patch', () => {
  it('launches with the patch and removes it on close', async () => {
    const runtime = new DeepSeekHarnessRuntime({
      workspaceRoot: '/tmp/prebreak-adapter-no-delegation',
      permissionMode: 'workspace-write',
      initializeTimeoutMs: 1000,
    });
    await runtime.start();

    expect(constructed).toHaveLength(1);
    const patches = constructed[0]!.patches ?? [];
    expect(patches).toHaveLength(1);
    expect(readFileSync(patches[0]!, 'utf8')).toBe(noDelegationPatchYaml());

    await runtime.close();
    expect(existsSync(dirname(patches[0]!))).toBe(false);
  });
});
