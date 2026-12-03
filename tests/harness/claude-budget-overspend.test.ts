/**
 * Review fixes: the run budget and a launch's own cost limit are never
 * overshot by a request that was allowed before the spend before it was
 * known. All HTTP is faked; nothing is sent and nothing is spent.
 */
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ClaudeHarnessRuntime, ClaudeRequestError } from '../../src/harness/claude-adapter.js';
import { ClaudeConfig } from '../../src/harness/claude-config.js';
import { RunBudgetRefusal, type SubagentRequest, type TypedTool } from '../../src/harness/types.js';
import {
  BudgetController,
  resolveBudgetLimits,
} from '../../src/orchestration/budget-controller.js';

const lookup: TypedTool = {
  name: 'lookup_planning',
  description: 'look up a planning record',
  mutability: 'read-only',
  inputSchema: z.strictObject({ query: z.string() }),
  outputSchema: z.unknown(),
  execute: vi.fn(async () => ({ zone: 'R-2' })),
};

const reply = (overrides: Record<string, unknown> = {}) => ({
  id: 'msg',
  type: 'message',
  role: 'assistant',
  model: 'claude-sonnet-5-5',
  stop_reason: 'end_turn',
  content: [{ type: 'text', text: '{}' }],
  usage: { input_tokens: 100, output_tokens: 2000 },
  ...overrides,
});

function runtime(fetch: typeof globalThis.fetch, budget?: BudgetController): ClaudeHarnessRuntime {
  const rt = new ClaudeHarnessRuntime('/unused', {
    apiKey: 'test-key',
    fetch,
    config: ClaudeConfig.parse({ maxRequests: 25 }),
    ...(budget !== undefined ? { budget } : {}),
    permissions: {
      roleToolPolicies: [
        { role: 'workspace-lead', tools: ['read', 'subagent'] },
        { role: 'analyst', tools: ['read', 'lookup_planning'] },
      ],
    },
  });
  rt.registerTool(lookup);
  return rt;
}

const request = (limits: Partial<SubagentRequest['limits']> = {}): SubagentRequest => ({
  role: 'analyst',
  systemPrompt: 'You are an analyst.',
  task: 'Answer.',
  delegationDepth: 1,
  toolAllowlist: [],
  limits: { maxElapsedMs: 60_000, ...limits },
});

describe('review fix: requests in flight count against the run budget', () => {
  it('three launches at once cannot spend past a budget that pays for one', async () => {
    // One text request reserves about $0.026; the budget pays for one.
    const budget = new BudgetController(resolveBudgetLimits({ maxEstimatedCostUsd: 0.03 }));
    let sent = 0;
    const fetch = vi.fn(async () => {
      sent += 1;
      await new Promise((settle) => setTimeout(settle, 20));
      return new Response(JSON.stringify(reply()), { status: 200 });
    });
    const rt = runtime(fetch as unknown as typeof globalThis.fetch, budget);
    await rt.start();
    const results = await Promise.allSettled([
      rt.launchSubagent(request()),
      rt.launchSubagent(request()),
      rt.launchSubagent(request()),
    ]);
    expect(sent).toBe(1);
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected', 'rejected']);
    for (const result of results.slice(1)) {
      expect((result as PromiseRejectedResult).reason).toBeInstanceOf(RunBudgetRefusal);
    }
    expect(budget.snapshot().estimatedCostUsd).toBeLessThanOrEqual(0.03);

    // A settled request releases its reservation: six cheap requests in a
    // row on one runtime fit a budget that holds only three reservations.
    const roomy = new BudgetController(resolveBudgetLimits({ maxEstimatedCostUsd: 0.1 }));
    const cheap = vi.fn(
      async () =>
        new Response(JSON.stringify(reply({ usage: { input_tokens: 100, output_tokens: 10 } })), {
          status: 200,
        }),
    );
    const again = runtime(cheap as unknown as typeof globalThis.fetch, roomy);
    await again.start();
    for (let index = 0; index < 6; index += 1) await again.launchSubagent(request());
    expect(cheap).toHaveBeenCalledTimes(6);
  });
});

describe("review fix: a launch's cost limit holds at the next turn's reservation", () => {
  it('a limit smaller than one turn sends nothing', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify(reply()), { status: 200 }));
    const rt = runtime(fetch as unknown as typeof globalThis.fetch);
    await rt.start();
    const error = await rt
      .launchSubagent({
        ...request({
          maxRequests: 5,
          maxToolCalls: 5,
          maxTotalTokens: 1e6,
          maxTotalCostUsd: 0.001,
        }),
        toolAllowlist: ['lookup_planning'],
      })
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ClaudeRequestError);
    expect(error).toMatchObject({ kind: 'budget-exceeded' });
    expect((error as Error).message).toMatch(/cost limit of \$0\.001: the next turn reserves \$/);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('review fix: a refusal partway through a launch says what was already sent', () => {
  const toolTurn = reply({
    stop_reason: 'tool_use',
    content: [{ type: 'tool_use', id: 'toolu_1', name: 'lookup_planning', input: { query: 'a' } }],
    // About $0.018: what is left of a $0.03 budget no longer covers a turn.
    usage: { input_tokens: 1000, output_tokens: 1000 },
  });
  const toolLaunch = (): SubagentRequest => ({
    ...request({ maxRequests: 5, maxToolCalls: 5, maxTotalTokens: 1e6, maxTotalCostUsd: 5 }),
    toolAllowlist: ['lookup_planning'],
  });

  it('carries the usage of the turns sent before the refused one', async () => {
    // The budget pays for the first turn's reservation, not the second's.
    const budget = new BudgetController(resolveBudgetLimits({ maxEstimatedCostUsd: 0.03 }));
    const fetch = vi.fn(async () => new Response(JSON.stringify(toolTurn), { status: 200 }));
    const rt = runtime(fetch as unknown as typeof globalThis.fetch, budget);
    await rt.start();
    const error = await rt.launchSubagent(toolLaunch()).catch((cause: unknown) => cause);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(error).toBeInstanceOf(RunBudgetRefusal);
    expect((error as Error).message).toContain('1 earlier turn was already sent in this launch');
    expect((error as RunBudgetRefusal).usageSoFar).toMatchObject({
      inputTokens: 1000,
      outputTokens: 1000,
      toolCalls: 1,
    });
  });

  it('carries none when the first request is refused', async () => {
    const budget = new BudgetController(resolveBudgetLimits({ maxEstimatedCostUsd: 0.001 }));
    const fetch = vi.fn(async () => new Response(JSON.stringify(toolTurn), { status: 200 }));
    const rt = runtime(fetch as unknown as typeof globalThis.fetch, budget);
    await rt.start();
    const error = await rt.launchSubagent(toolLaunch()).catch((cause: unknown) => cause);
    expect(fetch).not.toHaveBeenCalled();
    expect(error).toBeInstanceOf(RunBudgetRefusal);
    expect((error as RunBudgetRefusal).usageSoFar).toBeUndefined();
  });
});
