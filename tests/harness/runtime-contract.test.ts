/**
 * HarnessRuntime contract tests.
 *
 * The same five assertions run against both MockHarnessRuntime and
 * DeepSeekHarnessRuntime (via a fake client) to prove a test adapter can
 * replace the live implementation.
 *
 * Note: `structured` output is intentionally not asserted here. MockHarnessRuntime
 * populates it with a typed echo payload; DeepSeekHarnessRuntime currently always
 * returns undefined (known gap, being raised with teammates).
 */
import { describe, expect, it } from 'vitest';
import {
  DeepSeekHarnessRuntime,
  ONE_LEVEL_DELEGATION_DEPTH,
} from '../../src/harness/deepseek-adapter.js';
import { MockHarnessRuntime } from '../../src/harness/mock-runtime.js';
import {
  DelegationError,
  type HarnessRuntime,
  type SubagentRequest,
} from '../../src/harness/types.js';
import { HARNESS_PINNED_VERSION } from '../../src/harness/profile-config.js';
import type { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client';

/** Same shape as adapter.test.ts lines 90-105 — duplicated to leave that file untouched. */
function fakeClient(sessionId: string, finalResponse: string, events: unknown[]): DeepSeekHarness {
  const client = {
    start: async () => undefined,
    close: async () => undefined,
    session: () => ({
      id: sessionId,
      run: async () => ({
        sessionId,
        finalResponse,
        events,
        notifications: [],
      }),
    }),
  };
  return client as unknown as DeepSeekHarness;
}

/** Same fields as adapter.test.ts lines 107-111. */
const validConfig = {
  workspaceRoot: '/tmp/nonexistent-workspace',
  permissionMode: 'workspace-write' as const,
  initializeTimeoutMs: 1000,
};

const depthOneRequest: SubagentRequest = {
  role: 'zoning-scout',
  systemPrompt: 'sp',
  task: 'task text',
  delegationDepth: ONE_LEVEL_DELEGATION_DEPTH,
  toolAllowlist: ['read'],
  limits: { maxElapsedMs: 1_000 },
};

function contractTests(label: string, makeRuntime: () => HarnessRuntime): void {
  describe(`HarnessRuntime contract – ${label}`, () => {
    it('refuses run() before start()', async () => {
      const rt = makeRuntime();
      await expect(
        rt.run({ role: 'r', systemPrompt: 'sp', task: 't', limits: { maxElapsedMs: 1_000 } }),
      ).rejects.toThrow();
      await rt.close();
    });

    it('refuses delegation at depth 2 and depth 0', async () => {
      const rt = makeRuntime();
      await rt.start();
      await expect(rt.launchSubagent({ ...depthOneRequest, delegationDepth: 2 })).rejects.toThrow(
        DelegationError,
      );
      await expect(rt.launchSubagent({ ...depthOneRequest, delegationDepth: 0 })).rejects.toThrow(
        DelegationError,
      );
      await rt.close();
    });

    it('launchSubagent returns a non-empty sessionId and a string finalText', async () => {
      const rt = makeRuntime();
      await rt.start();
      const result = await rt.launchSubagent(depthOneRequest);
      expect(result.sessionId).toBeTruthy();
      expect(typeof result.finalText).toBe('string');
      await rt.close();
    });

    it('close() is idempotent', async () => {
      const rt = makeRuntime();
      await rt.start();
      await rt.close();
      await expect(rt.close()).resolves.toBeUndefined();
    });

    it('info.packageVersion is the pinned version', () => {
      const rt = makeRuntime();
      expect(rt.info.packageVersion).toBe(HARNESS_PINNED_VERSION);
    });
  });
}

contractTests('MockHarnessRuntime', () => new MockHarnessRuntime('/tmp/contract-test'));

contractTests(
  'DeepSeekHarnessRuntime (fake client)',
  () =>
    new DeepSeekHarnessRuntime(validConfig, () =>
      fakeClient('contract-session', 'ok response', []),
    ),
);
