import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ClaudeHarnessRuntime, ClaudeRequestError } from '../../src/harness/claude-adapter.js';
import {
  ClaudeConfig,
  claudeConfigFromEnv,
  claudeRequestEstimate,
} from '../../src/harness/claude-config.js';
import { PermissionDeniedError } from '../../src/harness/types.js';
import type { SubagentRequest } from '../../src/harness/types.js';

const request: SubagentRequest = {
  role: 'analyst',
  systemPrompt: 'Return JSON',
  task: 'Synthetic input',
  delegationDepth: 1,
  toolAllowlist: [],
  limits: { maxElapsedMs: 1000, maxOutputTokens: 64 },
  outputSchema: z.strictObject({ answer: z.string() }),
};
function message(overrides: Record<string, unknown> = {}) {
  return {
    id: 'msg_fake',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-5-5',
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: '{"answer":"fixture"}' }],
    usage: { input_tokens: 100, output_tokens: 20 },
    ...overrides,
  };
}
function fakeFetch(payload: unknown = message()) {
  return vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValue(new Response(JSON.stringify(payload), { status: 200 }));
}
function runtime(
  fetch: typeof globalThis.fetch,
  config: Parameters<typeof ClaudeConfig.parse>[0] = {},
) {
  return new ClaudeHarnessRuntime('/unused', {
    apiKey: 'test-only',
    fetch,
    config: ClaudeConfig.parse(config),
  });
}

describe('Claude text-only adapter (all HTTP is faked)', () => {
  it('refuses missing credentials and use before start without network', async () => {
    const fetch = fakeFetch();
    const rt = new ClaudeHarnessRuntime('/unused', { fetch });
    await expect(rt.launchSubagent(request)).rejects.toThrow('not started');
    await expect(rt.start()).rejects.toMatchObject({ kind: 'credential-missing' });
    expect(fetch).not.toHaveBeenCalled();
  });
  it('sends one bounded API request, parses JSON and reports real response usage', async () => {
    const fetch = fakeFetch();
    const rt = runtime(fetch);
    await rt.start();
    const result = await rt.launchSubagent(request);
    expect(result.structured).toEqual({ answer: 'fixture' });
    expect(result.childSessionIds).toEqual([]);
    expect(result.usage).toMatchObject({
      inputTokens: 100,
      outputTokens: 20,
      toolCalls: 0,
      estimatedCostUsd: 0.0004,
    });
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    expect(init?.redirect).toBe('error');
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(body['max_tokens']).toBe(64);
    expect(body).not.toHaveProperty('tools');
    expect(body).not.toHaveProperty('cache_control');
  });
  it('supports per-role model selection and clamps output to the runtime ceiling', async () => {
    const fetch = fakeFetch(message({ model: 'claude-haiku-5-5' }));
    const config = claudeConfigFromEnv({ CLAUDE_ROLE_MODELS: '{"analyst":"claude-haiku-5-5"}' });
    const rt = runtime(fetch, { ...config, maxOutputTokens: 32 });
    await rt.start();
    const result = await rt.launchSubagent(request);
    expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).toMatchObject({
      model: 'claude-haiku-5-5',
      max_tokens: 32,
    });
    expect(result.usage.estimatedCostUsd).toBe(0.00002);
  });
  it('rejects unpriced models and invalid limits', async () => {
    expect(() => claudeConfigFromEnv({ CLAUDE_MODEL: 'unpriced-model' })).toThrow();
    expect(() => ClaudeConfig.parse({ maxTotalCostUsd: 6 })).toThrow();
    const fetch = fakeFetch();
    const rt = runtime(fetch);
    await rt.start();
    await expect(rt.launchSubagent({ ...request, limits: { maxElapsedMs: -1 } })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([0, 2])('denies delegation depth %i before HTTP', async (depth) => {
    const fetch = fakeFetch();
    const rt = runtime(fetch);
    await rt.start();
    await expect(rt.launchSubagent({ ...request, delegationDepth: depth })).rejects.toThrow(
      'depth 1',
    );
    expect(fetch).not.toHaveBeenCalled();
  });
  it('denies unknown roles, lead-as-child, and permission escalation', async () => {
    const fetch = fakeFetch();
    const rt = runtime(fetch);
    await rt.start();
    for (const changed of [
      { role: 'unknown' },
      { role: 'workspace-lead' },
      { toolAllowlist: ['bash'] },
    ]) {
      await expect(rt.launchSubagent({ ...request, ...changed })).rejects.toBeInstanceOf(
        PermissionDeniedError,
      );
    }
    expect(rt.denials).toHaveLength(3);
    expect(fetch).not.toHaveBeenCalled();
  });
  it('rejects even permitted tools because text-only runs cannot execute them', async () => {
    const fetch = fakeFetch();
    const rt = runtime(fetch);
    await rt.start();
    await expect(rt.launchSubagent({ ...request, toolAllowlist: ['read'] })).rejects.toThrow(
      'empty toolAllowlist',
    );
    expect(fetch).not.toHaveBeenCalled();
  });
  it('does not execute a denied application tool', async () => {
    const fetch = fakeFetch();
    const rt = runtime(fetch);
    const execute = vi.fn();
    rt.registerTool({
      name: 'evidence_write',
      description: 'test',
      mutability: 'canonical-write',
      inputSchema: z.unknown(),
      outputSchema: z.unknown(),
      execute,
    });
    await rt.start();
    await expect(
      rt.callTool({ role: 'analyst', tool: 'evidence_write', input: {} }),
    ).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(execute).not.toHaveBeenCalled();
  });
  it.each([{ maxInputBytes: 1 }, { maxRequestCostUsd: 0.000001 }, { maxTotalCostUsd: 0.000001 }])(
    'rejects oversize/overbudget input before network: %j',
    async (config) => {
      const fetch = fakeFetch();
      const rt = runtime(fetch, config);
      await rt.start();
      await expect(rt.launchSubagent(request)).rejects.toMatchObject({ kind: 'budget-exceeded' });
      expect(fetch).not.toHaveBeenCalled();
    },
  );
  it('reserves budget synchronously against concurrent calls', async () => {
    const fetch = fakeFetch();
    const rt = runtime(fetch);
    await rt.start();
    const result = await Promise.allSettled([
      rt.launchSubagent(request),
      rt.launchSubagent(request),
    ]);
    expect(result.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(fetch).toHaveBeenCalledOnce();
  });
  it('enforces cumulative cost separately from request count', async () => {
    const reserve = claudeRequestEstimate(
      'claude-sonnet-5-5',
      request.systemPrompt,
      request.task,
      64,
    );
    const fetch = fakeFetch();
    const rt = runtime(fetch, { maxRequests: 2, maxTotalCostUsd: reserve * 1.5 });
    await rt.start();
    await rt.launchSubagent(request);
    await expect(rt.launchSubagent(request)).rejects.toMatchObject({ kind: 'budget-exceeded' });
    expect(fetch).toHaveBeenCalledOnce();
  });
  it('retains usage and returns a parse error on invalid structured output', async () => {
    const fetch = fakeFetch(message({ content: [{ type: 'text', text: 'not JSON' }] }));
    const rt = runtime(fetch);
    await rt.start();
    const result = await rt.launchSubagent(request);
    expect(result.structured).toBeUndefined();
    expect(result.structuredParseError).toContain('validation');
    expect(result.usage.inputTokens).toBe(100);
    expect(fetch).toHaveBeenCalledOnce();
    expect(rt.spending.reservedCostUsd).toBeGreaterThan(0);
  });
  it.each([
    { stop_reason: 'max_tokens' },
    { stop_reason: 'tool_use' },
    { content: [{ type: 'tool_use', name: 'web_search' }] },
    { content: [] },
    { model: 'unexpected-model' },
    { type: 'unexpected-envelope' },
  ])('rejects incomplete/unexpected responses while retaining usage: %j', async (overrides) => {
    const fetch = fakeFetch(message(overrides));
    const rt = runtime(fetch);
    await rt.start();
    await expect(rt.launchSubagent(request)).rejects.toMatchObject({ usage: { inputTokens: 100 } });
    expect(fetch).toHaveBeenCalledOnce();
  });
  it('does not treat missing usage as zero', async () => {
    const fetch = fakeFetch(message({ usage: {} }));
    const rt = runtime(fetch);
    await rt.start();
    await expect(rt.launchSubagent(request)).rejects.toMatchObject({ usage: undefined });
    expect(rt.spending.reservedCostUsd).toBeGreaterThan(0);
  });
  it('accounts for cache usage without requesting caching', async () => {
    const fetch = fakeFetch(
      message({
        usage: {
          input_tokens: 10,
          output_tokens: 20,
          cache_creation_input_tokens: 30,
          cache_read_input_tokens: 40,
        },
      }),
    );
    const rt = runtime(fetch);
    await rt.start();
    expect((await rt.launchSubagent(request)).usage).toMatchObject({
      inputTokens: 80,
      estimatedCostUsd: 0.00042,
    });
  });
  it('redacts transport errors and never retries', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockRejectedValue(new Error('secret-key or source contents'));
    const rt = runtime(fetch);
    await rt.start();
    await expect(rt.launchSubagent(request)).rejects.toThrow(ClaudeRequestError);
    expect(fetch).toHaveBeenCalledOnce();
    await expect(rt.launchSubagent(request)).rejects.toThrow('budget');
  });
  it('does not retry HTTP failures or expose their bodies', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response('sensitive error body', { status: 429 }));
    const rt = runtime(fetch);
    await rt.start();
    await expect(rt.launchSubagent(request)).rejects.toThrow('no retry');
    expect(fetch).toHaveBeenCalledOnce();
  });
  it('aborts a timeout and retains its reservation', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        }),
    );
    const rt = runtime(fetch);
    await rt.start();
    await expect(rt.launchSubagent({ ...request, limits: { maxElapsedMs: 5 } })).rejects.toThrow(
      'timed out',
    );
    expect(rt.spending.reservedCostUsd).toBeGreaterThan(0);
    expect(fetch).toHaveBeenCalledOnce();
    await rt.close();
    await rt.close();
    await expect(rt.start()).rejects.toThrow('closed');
  });
  it('does not send when recording the attempt fails', async () => {
    const fetch = fakeFetch();
    const rt = new ClaudeHarnessRuntime('/unused', {
      apiKey: 'test-only',
      fetch,
      beforeRequest: () => {
        throw new Error('disk unavailable');
      },
    });
    await rt.start();
    await expect(rt.launchSubagent(request)).rejects.toThrow('disk unavailable');
    expect(fetch).not.toHaveBeenCalled();
  });
});
