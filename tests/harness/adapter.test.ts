import { describe, expect, it } from 'vitest';
import {
  DeepSeekHarnessRuntime,
  ONE_LEVEL_DELEGATION_DEPTH,
  PrebreakToolRegistry,
  collectChildSessionIds,
  composePrompt,
  extractUsage,
} from '../../src/harness/deepseek-adapter.js';
import { MockHarnessRuntime } from '../../src/harness/mock-runtime.js';
import { DelegationError, type SubagentRequest } from '../../src/harness/types.js';
import { z } from 'zod';
import type { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client';

describe('PrebreakToolRegistry', () => {
  const tool = {
    name: 'example_tool',
    description: 'An example tool.',
    mutability: 'read-only' as const,
    inputSchema: z.object({ a: z.number() }),
    outputSchema: z.object({ b: z.number() }),
  };

  it('registers and lists tools', () => {
    const registry = new PrebreakToolRegistry();
    registry.register(tool);
    expect(registry.get('example_tool')?.description).toBe('An example tool.');
    expect(registry.list()).toHaveLength(1);
  });

  it('rejects duplicate names', () => {
    const registry = new PrebreakToolRegistry();
    registry.register(tool);
    expect(() => registry.register(tool)).toThrow(/already registered/);
  });

  it('rejects a tool without a mutability classification', () => {
    const registry = new PrebreakToolRegistry();
    const unclassified = { ...tool, mutability: 'sometimes' } as unknown as typeof tool;
    expect(() => registry.register(unclassified)).toThrow(/mutability classification/);
  });
});

describe('extractUsage', () => {
  it('counts tool events and takes the latest token totals', () => {
    const started = Date.now() - 50;
    const usage = extractUsage(
      [
        { type: 'message', usage: { input_tokens: 10, output_tokens: 5 } },
        { type: 'tool_call_started', name: 'read' },
        { type: 'tool_call_finished', name: 'read' },
        { type: 'message', usage: { input_tokens: 40, output_tokens: 25 } },
        { type: 'other', usage: 'garbage' },
      ],
      started,
    );
    expect(usage.toolCalls).toBe(2);
    expect(usage.inputTokens).toBe(40);
    expect(usage.outputTokens).toBe(25);
    expect(usage.elapsedMs).toBeGreaterThanOrEqual(50);
  });

  it('reports zero tool calls and no token fields for empty events', () => {
    const usage = extractUsage([], Date.now());
    expect(usage.toolCalls).toBe(0);
    expect(usage.inputTokens).toBeUndefined();
    expect(usage.outputTokens).toBeUndefined();
  });
});

describe('collectChildSessionIds', () => {
  it('collects children of the given session only', () => {
    const notifications = [
      {
        method: 'subagent.started',
        params: { parentSessionId: 'root', childSessionId: 'child-1' },
      },
      {
        method: 'subagent.started',
        params: { parentSessionId: 'other', childSessionId: 'child-2' },
      },
      { method: 'session.status', params: { sessionId: 'root', status: 'idle' } },
    ];
    expect(collectChildSessionIds(notifications, 'root')).toEqual(['child-1']);
  });
});

describe('composePrompt', () => {
  it('places the system prompt above the task', () => {
    expect(composePrompt('Be careful.', 'Do the thing.')).toBe(
      'Be careful.\n\n---\n\nDo the thing.',
    );
  });
});

/** Build a fake DeepSeekHarness client whose session() returns canned results. */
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

const validConfig = {
  workspaceRoot: '/tmp/nonexistent-workspace',
  permissionMode: 'workspace-write' as const,
  initializeTimeoutMs: 1000,
};

describe('DeepSeekHarnessRuntime', () => {
  it('maps a successful run onto the application-owned result', async () => {
    const runtime = new DeepSeekHarnessRuntime(validConfig, () =>
      fakeClient('sess-1', 'the answer', [
        { type: 'message', usage: { input_tokens: 12, output_tokens: 3 } },
        { type: 'tool_call_finished' },
      ]),
    );
    await runtime.start();
    const result = await runtime.run({
      role: 'analyst',
      systemPrompt: 'sp',
      task: 't',
      limits: { maxElapsedMs: 60_000 },
    });
    expect(result.finalText).toBe('the answer');
    expect(result.sessionId).toBe('sess-1');
    expect(result.metadata.role).toBe('analyst');
    expect(result.usage.toolCalls).toBe(1);
    expect(result.usage.inputTokens).toBe(12);
    expect(runtime.info.packageVersion).toBe('0.1.5-rc.2');
    await runtime.close();
  });

  it('refuses to run before start()', async () => {
    const runtime = new DeepSeekHarnessRuntime(validConfig, () => fakeClient('s', '', []));
    await expect(
      runtime.run({ role: 'r', systemPrompt: 'sp', task: 't', limits: { maxElapsedMs: 1 } }),
    ).rejects.toThrow(/not started/);
  });

  it('enforces the one-level delegation limit', async () => {
    const runtime = new DeepSeekHarnessRuntime(validConfig, () => fakeClient('s', '', []));
    await runtime.start();
    const request: SubagentRequest = {
      role: 'zoning-scout',
      systemPrompt: 'sp',
      task: 't',
      delegationDepth: 2,
      toolAllowlist: ['read'],
      limits: { maxElapsedMs: 1_000 },
    };
    await expect(runtime.launchSubagent(request)).rejects.toThrow(DelegationError);
    await expect(runtime.launchSubagent({ ...request, delegationDepth: 0 })).rejects.toThrow(
      DelegationError,
    );
    await runtime.close();
  });

  it('runs a depth-1 subagent through the client', async () => {
    const runtime = new DeepSeekHarnessRuntime(validConfig, () =>
      fakeClient('child-1', '{"ok":true}', []),
    );
    await runtime.start();
    const result = await runtime.launchSubagent({
      role: 'zoning-scout',
      systemPrompt: 'sp',
      task: 't',
      delegationDepth: ONE_LEVEL_DELEGATION_DEPTH,
      toolAllowlist: ['read'],
      limits: { maxElapsedMs: 1_000 },
    });
    expect(result.sessionId).toBe('child-1');
    expect(result.finalText).toBe('{"ok":true}');
    await runtime.close();
  });

  it('is idempotent on close', async () => {
    const runtime = new DeepSeekHarnessRuntime(validConfig, () => fakeClient('s', '', []));
    await runtime.start();
    await runtime.close();
    await runtime.close();
    await expect(runtime.start()).rejects.toThrow(/closed/);
  });
});

describe('MockHarnessRuntime', () => {
  it('enforces the same delegation rules as the adapter', async () => {
    const runtime = new MockHarnessRuntime('/tmp/ws');
    await runtime.start();
    await expect(
      runtime.launchSubagent({
        role: 'zoning-scout',
        systemPrompt: 'sp',
        task: 't',
        delegationDepth: 3,
        toolAllowlist: [],
        limits: { maxElapsedMs: 1 },
      }),
    ).rejects.toThrow(DelegationError);
    const ok = await runtime.launchSubagent({
      role: 'zoning-scout',
      systemPrompt: 'sp',
      task: 't',
      delegationDepth: 1,
      toolAllowlist: ['read'],
      limits: { maxElapsedMs: 1 },
    });
    expect(ok.structured).toMatchObject({ delegationDepth: 1 });
    expect(runtime.launchedRuns).toHaveLength(1);
    await runtime.close();
  });
});
