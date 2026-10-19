import { describe, expect, it } from 'vitest';
import {
  DeepSeekHarnessRuntime,
  ONE_LEVEL_DELEGATION_DEPTH,
} from '../../src/harness/deepseek-adapter.js';
import { HarnessRuntimeError } from '../../src/harness/types.js';
import type { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client';

const validConfig = {
  workspaceRoot: '/tmp/nonexistent-workspace',
  permissionMode: 'workspace-write' as const,
  initializeTimeoutMs: 1000,
};

/** Fake client whose start() always throws the given message. */
function clientStartThrows(message: string): DeepSeekHarness {
  return {
    start: async () => {
      throw new Error(message);
    },
    close: async () => undefined,
    session: () => ({
      id: 'unreachable',
      run: async () => ({
        sessionId: 'unreachable',
        finalResponse: '',
        events: [],
        notifications: [],
      }),
    }),
  } as unknown as DeepSeekHarness;
}

/** Fake client that starts cleanly but whose session run() always throws. */
function clientSessionThrows(sessionId: string, message: string): DeepSeekHarness {
  return {
    start: async () => undefined,
    close: async () => undefined,
    session: () => ({
      id: sessionId,
      run: async () => {
        throw new Error(message);
      },
    }),
  } as unknown as DeepSeekHarness;
}

describe('DeepSeekHarnessRuntime — error path mappings', () => {
  it('maps a credential error from start() to credential-missing', async () => {
    const runtime = new DeepSeekHarnessRuntime(validConfig, () =>
      clientStartThrows('Unauthorized: invalid api_key'),
    );
    let err: unknown;
    try {
      await runtime.start();
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(HarnessRuntimeError);
    expect((err as HarnessRuntimeError).kind).toBe('credential-missing');
  });

  it('maps a non-credential error from start() to harness-unavailable', async () => {
    const runtime = new DeepSeekHarnessRuntime(validConfig, () =>
      clientStartThrows('ECONNREFUSED'),
    );
    let err: unknown;
    try {
      await runtime.start();
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(HarnessRuntimeError);
    expect((err as HarnessRuntimeError).kind).toBe('harness-unavailable');
  });

  it('maps a session run() error in run() to harness-unavailable', async () => {
    const runtime = new DeepSeekHarnessRuntime(validConfig, () =>
      clientSessionThrows('sess-run-err', 'transport closed'),
    );
    await runtime.start();
    let err: unknown;
    try {
      await runtime.run({
        role: 'analyst',
        systemPrompt: 'sp',
        task: 't',
        limits: { maxElapsedMs: 1_000 },
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(HarnessRuntimeError);
    expect((err as HarnessRuntimeError).kind).toBe('harness-unavailable');
    await runtime.close();
  });

  it('maps a session run() error in launchSubagent() to subagent-failed with sessionId set', async () => {
    const runtime = new DeepSeekHarnessRuntime(validConfig, () =>
      clientSessionThrows('scout-sess-1', 'transport closed'),
    );
    await runtime.start();
    let err: unknown;
    try {
      await runtime.launchSubagent({
        role: 'zoning-scout',
        systemPrompt: 'sp',
        task: 't',
        delegationDepth: ONE_LEVEL_DELEGATION_DEPTH,
        toolAllowlist: ['read'],
        limits: { maxElapsedMs: 1_000 },
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(HarnessRuntimeError);
    expect((err as HarnessRuntimeError).kind).toBe('subagent-failed');
    expect((err as HarnessRuntimeError).sessionId).toBe('scout-sess-1');
    await runtime.close();
  });
});
