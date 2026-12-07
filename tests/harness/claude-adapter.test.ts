import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ClaudeHarnessRuntime, ClaudeRequestError } from '../../src/harness/claude-adapter.js';
import {
  ClaudeConfig,
  claudeConfigFromEnv,
  claudeCostUsd,
  claudeRequestEstimate,
} from '../../src/harness/claude-config.js';
import { PermissionDeniedError, RunBudgetRefusal } from '../../src/harness/types.js';
import type { SubagentRequest } from '../../src/harness/types.js';
import {
  BudgetController,
  resolveBudgetLimits,
} from '../../src/orchestration/budget-controller.js';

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
    expect(body['output_config']).toEqual({ effort: 'low' });
    expect(body).not.toHaveProperty('thinking');
    expect(body).not.toHaveProperty('tools');
    expect(body).not.toHaveProperty('cache_control');
  });
  it('sends the full synthesis cap at effort low when config and request allow it', async () => {
    const fetch = fakeFetch();
    const rt = runtime(fetch, { maxOutputTokens: 16_384, maxElapsedMs: 120_000 });
    await rt.start();
    await rt.launchSubagent({
      ...request,
      limits: { maxElapsedMs: 120_000, maxOutputTokens: 16_384 },
    });
    const body = JSON.parse(String(fetch.mock.calls[0]![1]?.body)) as Record<string, unknown>;
    expect(body).toMatchObject({ max_tokens: 16_384, output_config: { effort: 'low' } });
  });
  it('bounds maxOutputTokens at 16,384 and maxElapsedMs at 300 seconds', () => {
    expect(ClaudeConfig.parse({ maxOutputTokens: 16_384 }).maxOutputTokens).toBe(16_384);
    expect(() => ClaudeConfig.parse({ maxOutputTokens: 16_385 })).toThrow();
    expect(ClaudeConfig.parse({ maxElapsedMs: 300_000 }).maxElapsedMs).toBe(300_000);
    expect(() => ClaudeConfig.parse({ maxElapsedMs: 300_001 })).toThrow();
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
  it('refuses a tool launch whose limits carry no loop bounds, before HTTP', async () => {
    // PB-062: a nonempty allowlist is the bounded tool loop, and every loop
    // bound is required — the old unconditional refusal is gone. The refusal
    // uses the runtime's own taxonomy, not a raw ZodError, so callers that
    // classify by `kind` bucket it correctly.
    const fetch = fakeFetch();
    const rt = runtime(fetch);
    await rt.start();
    await expect(rt.launchSubagent({ ...request, toolAllowlist: ['read'] })).rejects.toMatchObject({
      kind: 'validation-failed',
      message: expect.stringContaining('maxRequests'),
    });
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
  /** The reservation the adapter makes for `request`, read from its hook. */
  async function actualReserve(): Promise<number> {
    let seen = 0;
    const probe = new ClaudeHarnessRuntime('/unused', {
      apiKey: 'test-only',
      fetch: async () => new Response(JSON.stringify(message()), { status: 200 }),
      config: ClaudeConfig.parse({ maxRequests: 1 }),
      beforeRequest: (attempt) => {
        seen = attempt.reservedCostUsd;
      },
    });
    await probe.start();
    await probe.launchSubagent(request);
    return seen;
  }
  it('PB-072: counts a settled request at its measured cost, not its reservation', async () => {
    const reserve = await actualReserve();
    // Each reply reports one input and one output token: far below its reservation.
    const cheap = message({ usage: { input_tokens: 1, output_tokens: 1 } });
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async () => new Response(JSON.stringify(cheap), { status: 200 }));
    // The ceiling holds 1.5 reservations: counted by reservations, one request fits.
    const rt = runtime(fetch, { maxRequests: 10, maxTotalCostUsd: reserve * 1.5 });
    await rt.start();
    for (let i = 0; i < 10; i += 1) await rt.launchSubagent(request);
    expect(fetch).toHaveBeenCalledTimes(10);
    const measured = claudeCostUsd('claude-sonnet-5-5', 1, 1);
    expect(rt.spending.reservedCostUsd).toBeCloseTo(10 * measured, 9);
    expect(10 * measured).toBeLessThan(reserve);
  });
  it('PB-072: still refuses before sending a request whose reservation does not fit what is left', async () => {
    const reserve = await actualReserve();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async () => new Response(JSON.stringify(message()), { status: 200 }));
    // Room for one reservation, then the measured cost of the first leaves
    // less than a second reservation.
    const measured = claudeCostUsd('claude-sonnet-5-5', 100, 20);
    const rt = runtime(fetch, { maxRequests: 10, maxTotalCostUsd: reserve + measured / 2 });
    await rt.start();
    await rt.launchSubagent(request);
    await expect(rt.launchSubagent(request)).rejects.toBeInstanceOf(RunBudgetRefusal);
    expect(fetch).toHaveBeenCalledOnce();
  });
  it('PB-072: keeps the reservation of a request whose usage was not reported', async () => {
    const reserve = await actualReserve();
    const { usage: _dropped, ...noUsage } = message();
    void _dropped;
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async () => new Response(JSON.stringify(noUsage), { status: 200 }));
    const rt = runtime(fetch, { maxRequests: 2, maxTotalCostUsd: reserve * 1.5 });
    await rt.start();
    await expect(rt.launchSubagent(request)).rejects.toThrow();
    expect(rt.spending.reservedCostUsd).toBeCloseTo(reserve, 9);
    // The unreported request still holds its reservation: the next does not fit.
    await expect(rt.launchSubagent(request)).rejects.toBeInstanceOf(RunBudgetRefusal);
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
    '```json\n{"answer":"fixture"}\n```',
    'Here is the packet:\n{"answer":"fixture"}',
    '{"answer":"fixture"}\nThat is all.',
  ])('reads structured output wrapped in a fence or a sentence: %j', async (text) => {
    const fetch = fakeFetch(message({ content: [{ type: 'text', text }] }));
    const rt = runtime(fetch);
    await rt.start();
    const result = await rt.launchSubagent(request);
    expect(result.structured).toEqual({ answer: 'fixture' });
    expect(result.structuredParseError).toBeUndefined();
  });
  it.each([
    'no braces at all',
    '```json\n{"answer":"cut off\n```',
    '{"answer":"fixture","extra":1}',
    'Two objects: {"answer":"a"} and {"answer":"b"}',
  ])('still rejects a reply that is not one valid object: %j', async (text) => {
    const fetch = fakeFetch(message({ content: [{ type: 'text', text }] }));
    const rt = runtime(fetch);
    await rt.start();
    const result = await rt.launchSubagent(request);
    expect(result.structured).toBeUndefined();
    expect(result.structuredParseError).toContain('validation');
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
  it.each(['cache_creation_input_tokens', 'cache_read_input_tokens', 'server_tool_use'])(
    'accepts a null %s and counts it as none',
    async (key) => {
      const fetch = fakeFetch(
        message({ usage: { input_tokens: 100, output_tokens: 20, [key]: null } }),
      );
      const rt = runtime(fetch);
      await rt.start();
      const result = await rt.launchSubagent(request);
      expect(result.structured).toEqual({ answer: 'fixture' });
      expect(result.usage).toMatchObject({
        inputTokens: 100,
        outputTokens: 20,
        estimatedCostUsd: 0.0004,
      });
    },
  );
  it('accepts every nullable usage field null at once', async () => {
    const fetch = fakeFetch(
      message({
        usage: {
          input_tokens: 100,
          output_tokens: 20,
          cache_creation_input_tokens: null,
          cache_read_input_tokens: null,
          server_tool_use: null,
        },
      }),
    );
    const rt = runtime(fetch);
    await rt.start();
    expect((await rt.launchSubagent(request)).usage).toMatchObject({ inputTokens: 100 });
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
  // A transient status is retried only when the wait and another attempt
  // fit the request's deadline (claude-retry.ts, tested in
  // claude-retry.test.ts); this request's 1-second limit leaves no room.
  it('does not retry HTTP failures without room before the deadline, or expose their bodies', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response('sensitive error body', { status: 429 }));
    const rt = runtime(fetch);
    await rt.start();
    await expect(rt.launchSubagent(request)).rejects.toThrow('no retry');
    expect(fetch).toHaveBeenCalledOnce();
  });
  it.each([
    [401, 'credential-missing', 'rejected the API key'],
    [403, 'credential-missing', 'rejected the API key'],
    [429, 'harness-unavailable', 'rate-limited'],
    [529, 'harness-unavailable', 'overloaded or unavailable'],
    [503, 'harness-unavailable', 'overloaded or unavailable'],
    [418, 'subagent-failed', 'HTTP 418'],
  ])(
    'classifies HTTP %i as %s without retrying or quoting the body',
    async (status, kind, text) => {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(new Response('sensitive error body', { status }));
      const rt = runtime(fetch);
      await rt.start();
      const error = await rt.launchSubagent(request).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ClaudeRequestError);
      expect(error).toMatchObject({ kind, httpStatus: status, usage: undefined });
      expect((error as Error).message).toContain(text);
      expect((error as Error).message).toContain('no retry');
      expect((error as Error).message).not.toContain('sensitive');
      expect(fetch).toHaveBeenCalledOnce();
      expect(rt.spending).toEqual({ requests: 1, reservedCostUsd: expect.any(Number) });
    },
  );
  it('distinguishes cancellation by close() from a timeout', async () => {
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
    const pending = rt.launchSubagent(request);
    await rt.close();
    await expect(pending).rejects.toThrow('cancelled by close()');
  });
  it('checks the PB-014 run budget before sending and records measured usage after', async () => {
    const budget = new BudgetController(resolveBudgetLimits({ maxEstimatedCostUsd: 1 }));
    const fetch = fakeFetch();
    const rt = new ClaudeHarnessRuntime('/unused', { apiKey: 'test-only', fetch, budget });
    await rt.start();
    const result = await rt.launchSubagent(request);
    expect(result.usage.estimatedCostUsd).toBe(0.0004);
    // The run budget holds the provider's measured usage, not the reservation.
    expect(budget.snapshot()).toMatchObject({
      inputTokens: 100,
      outputTokens: 20,
      toolCalls: 0,
      estimatedCostUsd: 0.0004,
    });
    expect(budget.remaining().maxEstimatedCostUsd).toBe(0.9996);
  });
  it('refuses before HTTP when the run budget cannot cover the reservation', async () => {
    const reserve = claudeRequestEstimate(
      'claude-sonnet-5-5',
      request.systemPrompt,
      request.task,
      64,
    );
    const budget = new BudgetController(resolveBudgetLimits({ maxEstimatedCostUsd: reserve / 2 }));
    const fetch = fakeFetch();
    const rt = new ClaudeHarnessRuntime('/unused', { apiKey: 'test-only', fetch, budget });
    await rt.start();
    const refused = rt.launchSubagent(request);
    await expect(refused).rejects.toMatchObject({
      kind: 'budget-exceeded',
      message: expect.stringContaining('PB-014'),
    });
    // PB-071: typed, so a driver stops the run instead of retrying the field.
    await expect(refused).rejects.toBeInstanceOf(RunBudgetRefusal);
    expect(fetch).not.toHaveBeenCalled();
    expect(budget.snapshot().estimatedCostUsd).toBe(0);
    expect(rt.spending.requests).toBe(0);
  });
  it('records the reservation in the run budget when usage is unknown', async () => {
    const reserve = claudeRequestEstimate(
      'claude-sonnet-5-5',
      request.systemPrompt,
      request.task,
      64,
    );
    const budget = new BudgetController(resolveBudgetLimits({ maxEstimatedCostUsd: 1 }));
    const fetch = fakeFetch(message({ usage: {} }));
    const rt = new ClaudeHarnessRuntime('/unused', { apiKey: 'test-only', fetch, budget });
    await rt.start();
    await expect(rt.launchSubagent(request)).rejects.toMatchObject({ usage: undefined });
    const totals = budget.snapshot();
    expect(totals.estimatedCostUsd).toBe(Math.round(reserve * 1e6) / 1e6);
    expect(totals.outputTokens).toBe(64);
    expect(totals.inputTokens).toBeGreaterThan(1024);
  });
  it('reports a valid response whose usage crosses the run budget as a budget failure, with usage', async () => {
    const budget = {
      remaining: () => ({ maxTokens: 1_000_000, maxElapsedMs: 60_000, maxEstimatedCostUsd: 1 }),
      record: vi.fn(() => {
        throw new Error('budget limit "maxElapsedMs" exceeded');
      }),
    };
    const fetch = fakeFetch();
    const rt = new ClaudeHarnessRuntime('/unused', { apiKey: 'test-only', fetch, budget });
    await rt.start();
    await expect(rt.launchSubagent(request)).rejects.toMatchObject({
      kind: 'budget-exceeded',
      usage: { inputTokens: 100, outputTokens: 20 },
      message: expect.stringContaining('maxElapsedMs'),
    });
    expect(budget.record).toHaveBeenCalledOnce();
  });
  it('clamps the request timeout to the remaining run time and refuses when none is left', async () => {
    const fetch = fakeFetch();
    const exhausted = {
      remaining: () => ({ maxTokens: 1_000_000, maxElapsedMs: 0, maxEstimatedCostUsd: 1 }),
      record: vi.fn(),
    };
    const rt = new ClaudeHarnessRuntime('/unused', {
      apiKey: 'test-only',
      fetch,
      budget: exhausted,
    });
    await rt.start();
    await expect(rt.launchSubagent(request)).rejects.toMatchObject({ kind: 'budget-exceeded' });
    expect(fetch).not.toHaveBeenCalled();
    expect(exhausted.record).not.toHaveBeenCalled();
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
