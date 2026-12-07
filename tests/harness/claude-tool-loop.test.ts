/**
 * PB-062: the Claude tool-use loop under enforced per-launch limits. All
 * HTTP is faked with a scripted transport; the tools are in-process stubs,
 * so nothing here spends anything.
 */
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  ClaudeHarnessRuntime,
  ClaudeRequestError,
  type ClaudeLoopObservation,
} from '../../src/harness/claude-adapter.js';
import { ClaudeConfig } from '../../src/harness/claude-config.js';
import {
  ModelFacingToolError,
  PermissionDeniedError,
  RunBudgetRefusal,
} from '../../src/harness/types.js';
import type { SubagentLimits, SubagentRequest, TypedTool } from '../../src/harness/types.js';
import {
  BudgetController,
  resolveBudgetLimits,
} from '../../src/orchestration/budget-controller.js';

const OUTPUT = z.strictObject({ answer: z.string() });

function lookupTool(name: string, result: unknown = { zone: 'R-2' }): TypedTool {
  return {
    name,
    description: `test lookup tool ${name}`,
    mutability: 'read-only',
    inputSchema: z.strictObject({ query: z.string().min(1) }),
    outputSchema: z.unknown(),
    execute: vi.fn(async () => result),
  };
}

/** A policy table whose analyst may hold the test tools. */
const policiesFor = (...tools: string[]) => [
  { role: 'workspace-lead', tools: ['read', 'inspect_workspace', 'subagent'] },
  { role: 'analyst', tools: ['read', ...tools] },
];

function toolUse(id: string, name: string, input: unknown) {
  return { type: 'tool_use', id, name, input };
}
function message(overrides: Record<string, unknown> = {}) {
  return {
    id: 'msg_fake',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-5-5',
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: '{"answer":"done"}' }],
    usage: { input_tokens: 100, output_tokens: 10 },
    ...overrides,
  };
}

/** A scripted transport: one reply per request, in order. */
function scriptedFetch(replies: unknown[]) {
  let call = 0;
  return vi.fn<typeof globalThis.fetch>(async () => {
    const reply = replies[call];
    call += 1;
    if (reply === undefined) throw new Error(`unexpected request ${call}`);
    return new Response(JSON.stringify(reply), { status: 200 });
  });
}

function makeRuntime(
  fetch: typeof globalThis.fetch,
  tools: TypedTool[],
  options: {
    limits?: SubagentLimits;
    config?: Parameters<typeof ClaudeConfig.parse>[0];
    budget?: BudgetController;
  } = {},
) {
  const rt = new ClaudeHarnessRuntime('/unused', {
    apiKey: 'test-only',
    fetch,
    // The loop needs several turns, so the tests raise the runtime's own
    // request cap; the default of 1 stays fail-closed and is tested below.
    config: ClaudeConfig.parse({ maxRequests: 25, ...(options.config ?? {}) }),
    ...(options.budget !== undefined ? { budget: options.budget } : {}),
    permissions: { roleToolPolicies: policiesFor('lookup_planning', 'fetch_record', 'write_note') },
  });
  for (const tool of tools) rt.registerTool(tool);
  return rt;
}

const LIMITS: SubagentLimits = {
  maxElapsedMs: 60_000,
  maxRequests: 5,
  maxToolCalls: 10,
  maxTotalTokens: 100_000,
  maxTotalCostUsd: 5,
};

function launch(overrides: Partial<SubagentRequest> = {}): SubagentRequest {
  return {
    role: 'analyst',
    systemPrompt: 'Use the tools, then answer with JSON.',
    task: 'Look up the zoning.',
    delegationDepth: 1,
    toolAllowlist: ['lookup_planning'],
    limits: LIMITS,
    outputSchema: OUTPUT,
    ...overrides,
  };
}

/** A tool-use turn and a final text turn with distinct measured usage. */
const turn = (n: number, blocks: unknown[]) =>
  message({
    stop_reason: blocks.some((b) => (b as { type: string }).type === 'tool_use')
      ? 'tool_use'
      : 'end_turn',
    content: blocks,
    usage: { input_tokens: 100 * n, output_tokens: 10 * n },
  });

describe('PB-062: the Claude tool loop (all HTTP is faked)', () => {
  it('completes a conversation with several tool calls and returns the structured result', async () => {
    const lookup = lookupTool('lookup_planning');
    const other = lookupTool('fetch_record', { record: 7 });
    const fetch = scriptedFetch([
      turn(1, [
        { type: 'text', text: 'Looking that up.' },
        toolUse('toolu_1', 'lookup_planning', { query: 'R-2' }),
        toolUse('toolu_2', 'fetch_record', { query: '7' }),
      ]),
      turn(2, [toolUse('toolu_3', 'lookup_planning', { query: 'again' })]),
      turn(3, [{ type: 'text', text: '{"answer":"done"}' }]),
    ]);
    const rt = makeRuntime(fetch, [lookup, other]);
    await rt.start();
    const result = await rt.launchSubagent(
      launch({ toolAllowlist: ['lookup_planning', 'fetch_record'] }),
    );
    expect(result.structured).toEqual({ answer: 'done' });
    expect(result.usage).toMatchObject({
      inputTokens: 100 + 200 + 300,
      outputTokens: 10 + 20 + 30,
      toolCalls: 3,
    });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(lookup.execute).toHaveBeenCalledTimes(2);
    expect(other.execute).toHaveBeenCalledTimes(1);

    // Turn 2 carries the assistant content as sent plus every tool result.
    const second = JSON.parse(String(fetch.mock.calls[1]![1]?.body)) as {
      messages: { role: string; content: unknown }[];
      tools: { name: string }[];
    };
    expect(second.messages).toHaveLength(3);
    expect(second.messages[1]).toMatchObject({ role: 'assistant' });
    const sent = second.messages[1]!.content as { type: string; id?: string }[];
    expect(sent.map((b) => b.type)).toEqual(['text', 'tool_use', 'tool_use']);
    expect(sent.map((b) => b.id)).toEqual([undefined, 'toolu_1', 'toolu_2']);
    const results = second.messages[2]!.content as {
      type: string;
      tool_use_id: string;
      content: string;
    }[];
    expect(results).toEqual([
      { type: 'tool_result', tool_use_id: 'toolu_1', content: '{"zone":"R-2"}' },
      { type: 'tool_result', tool_use_id: 'toolu_2', content: '{"record":7}' },
    ]);
    // The tool definitions ride along on every turn, sorted by name.
    expect(second.tools?.map((t) => t.name)).toEqual(['fetch_record', 'lookup_planning']);
    const first = JSON.parse(String(fetch.mock.calls[0]![1]?.body)) as {
      tools: { name: string; input_schema: Record<string, unknown> }[];
      messages: unknown[];
    };
    expect(first.messages).toHaveLength(1);
    const schema = first.tools.find((t) => t.name === 'lookup_planning')!.input_schema;
    expect(schema).toMatchObject({ type: 'object', additionalProperties: false });
    expect(schema).not.toHaveProperty('$schema');
    expect(rt.spending.requests).toBe(3);
  });

  it('records per-turn usage in the run budget, whose totals equal the sum of the turns', async () => {
    const budget = new BudgetController(resolveBudgetLimits({ maxEstimatedCostUsd: 1 }));
    const lookup = lookupTool('lookup_planning');
    const fetch = scriptedFetch([
      turn(1, [toolUse('toolu_1', 'lookup_planning', { query: 'a' })]),
      turn(2, [toolUse('toolu_2', 'lookup_planning', { query: 'b' })]),
      turn(3, [{ type: 'text', text: '{"answer":"done"}' }]),
    ]);
    const rt = makeRuntime(fetch, [lookup], { budget });
    await rt.start();
    await rt.launchSubagent(launch());
    const totals = budget.snapshot();
    // (100+200+300) input at $2/M, (10+20+30) output at $10/M, two tool calls.
    expect(totals.inputTokens).toBe(600);
    expect(totals.outputTokens).toBe(60);
    expect(totals.toolCalls).toBe(2);
    expect(totals.estimatedCostUsd).toBeCloseTo(0.0018, 10);
    expect(rt.spending.requests).toBe(3);
  });

  it('records a tool outside the allowlist as denied and never executes it', async () => {
    const lookup = lookupTool('lookup_planning');
    const offList = lookupTool('fetch_record');
    const fetch = scriptedFetch([
      turn(1, [
        toolUse('toolu_1', 'fetch_record', { query: 'not allowed' }),
        toolUse('toolu_2', 'lookup_planning', { query: 'allowed' }),
      ]),
      turn(2, [{ type: 'text', text: '{"answer":"done"}' }]),
    ]);
    const rt = makeRuntime(fetch, [lookup, offList], {
      limits: { ...LIMITS },
      config: {},
    });
    await rt.start();
    const result = await rt.launchSubagent(launch({ toolAllowlist: ['lookup_planning'] }));
    expect(result.structured).toEqual({ answer: 'done' });
    expect(rt.denials).toHaveLength(1);
    expect(rt.denials[0]).toMatchObject({
      role: 'analyst',
      tool: 'fetch_record',
      reason: 'tool-not-allowlisted',
      outcome: 'denied',
      sessionId: expect.any(String),
    });
    expect(offList.execute).not.toHaveBeenCalled();
    expect(lookup.execute).toHaveBeenCalledOnce();
    // The denied call was answered with an error tool result, so the
    // conversation could continue.
    const second = JSON.parse(String(fetch.mock.calls[1]![1]?.body)) as {
      messages: { role: string; content: { tool_use_id: string; is_error?: boolean }[] }[];
    };
    const results = second.messages[2]!.content;
    expect(results).toEqual([
      {
        type: 'tool_result',
        tool_use_id: 'toolu_1',
        content: 'denied: tool-not-allowlisted',
        is_error: true,
      },
      { type: 'tool_result', tool_use_id: 'toolu_2', content: '{"zone":"R-2"}' },
    ]);
  });

  it('re-checks the role policy before every tool call, not just at launch', async () => {
    const lookup = lookupTool('lookup_planning');
    const other = lookupTool('fetch_record');
    let calls = 0;
    /** The fetch narrows the runtime's policy mid-conversation (see below). */
    let narrowPolicy: () => void = () => {};
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(
          JSON.stringify(turn(1, [toolUse('toolu_1', 'lookup_planning', { query: 'a' })])),
          { status: 200 },
        );
      }
      if (calls === 2) {
        // While the loop is between turns, the policy narrows and the tool
        // the model asked for again is no longer in the role's allowlist.
        narrowPolicy();
        return new Response(
          JSON.stringify(turn(2, [toolUse('toolu_2', 'lookup_planning', { query: 'b' })])),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify(turn(3, [{ type: 'text', text: '{"answer":"done"}' }])), {
        status: 200,
      });
    });
    const rt = makeRuntime(fetch, [lookup, other]);
    narrowPolicy = () => rt.configurePermissions({ roleToolPolicies: policiesFor('fetch_record') });
    await rt.start();
    const result = await rt.launchSubagent(
      launch({
        toolAllowlist: ['lookup_planning', 'fetch_record'],
        limits: { ...LIMITS, maxRequests: 3 },
      }),
    );
    expect(result.structured).toEqual({ answer: 'done' });
    // The launch allowlist had the tool, the policy no longer does: denied
    // per call, recorded, never executed the second time.
    expect(rt.denials).toHaveLength(1);
    expect(rt.denials[0]).toMatchObject({
      tool: 'lookup_planning',
      reason: 'tool-not-allowlisted',
    });
    expect(lookup.execute).toHaveBeenCalledOnce();
  });

  it.each([
    [
      'request limit of 2',
      { ...LIMITS, maxRequests: 2 },
      [
        turn(1, [toolUse('toolu_1', 'lookup_planning', { query: 'a' })]),
        turn(2, [toolUse('toolu_2', 'lookup_planning', { query: 'b' })]),
      ],
      { inputTokens: 300, outputTokens: 30, toolCalls: 2 },
      2,
    ],
    [
      // Turn 1 reserves 4,698 tokens and spends 110, so turn 2's reservation
      // no longer fits: it is refused before it is sent (review fix).
      'total-token limit of 4750',
      { ...LIMITS, maxTotalTokens: 4750 },
      [
        turn(1, [toolUse('toolu_1', 'lookup_planning', { query: 'a' })]),
        turn(2, [toolUse('toolu_2', 'lookup_planning', { query: 'b' })]),
      ],
      { inputTokens: 100, outputTokens: 10, toolCalls: 1 },
      1,
    ],
    [
      // Turn 1 reserves $0.02578; what it spent plus turn 2's reservation
      // does not fit, so turn 2 is refused before it is sent (review fix).
      'cost limit of $0.026',
      { ...LIMITS, maxTotalCostUsd: 0.026 },
      [
        turn(1, [toolUse('toolu_1', 'lookup_planning', { query: 'a' })]),
        turn(2, [toolUse('toolu_2', 'lookup_planning', { query: 'b' })]),
      ],
      { inputTokens: 100, outputTokens: 10, toolCalls: 1 },
      1,
    ],
  ])(
    'stops at its %s with the usage spent so far recorded',
    async (_name, limits, replies, usageSoFar, fetchCalls) => {
      const lookup = lookupTool('lookup_planning');
      const fetch = scriptedFetch(replies);
      const rt = makeRuntime(fetch, [lookup]);
      await rt.start();
      const error = await rt.launchSubagent(launch({ limits })).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ClaudeRequestError);
      expect(error).toMatchObject({
        kind: 'budget-exceeded',
        usage: expect.objectContaining(usageSoFar),
      });
      expect((error as Error).message).toContain(_name);
      expect(fetch).toHaveBeenCalledTimes(fetchCalls);
    },
  );

  it('stops at its tool-call limit mid-turn without executing the excess calls', async () => {
    const lookup = lookupTool('lookup_planning');
    const fetch = scriptedFetch([
      turn(1, [
        toolUse('toolu_1', 'lookup_planning', { query: 'a' }),
        toolUse('toolu_2', 'lookup_planning', { query: 'b' }),
        toolUse('toolu_3', 'lookup_planning', { query: 'c' }),
      ]),
    ]);
    const rt = makeRuntime(fetch, [lookup]);
    await rt.start();
    const error = await rt
      .launchSubagent(launch({ limits: { ...LIMITS, maxToolCalls: 2 } }))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ClaudeRequestError);
    expect(error).toMatchObject({
      kind: 'budget-exceeded',
      message: expect.stringContaining('tool-call limit of 2'),
      usage: expect.objectContaining({ toolCalls: 2, inputTokens: 100 }),
    });
    expect(lookup.execute).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('stops at the wall-clock deadline with the reservation recorded', async () => {
    const lookup = lookupTool('lookup_planning');
    const fetch = vi.fn<typeof globalThis.fetch>(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('should not finish')), 50);
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new Error('aborted'));
          });
        }),
    );
    const rt = makeRuntime(fetch, [lookup]);
    await rt.start();
    await expect(
      rt.launchSubagent(launch({ limits: { ...LIMITS, maxElapsedMs: 10 } })),
    ).rejects.toThrow('timed out');
    // Nothing was measured, but the reservation is recorded, never zero.
    expect(rt.spending.reservedCostUsd).toBeGreaterThan(0);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('stops at the deadline while a tool call hangs, instead of hanging the launch', async () => {
    // A tool whose upstream never answers must not defeat the deadline: the
    // execution races the launch's remaining wall clock (PB-062 review).
    const lookup = lookupTool('lookup_planning');
    lookup.execute = vi.fn(() => new Promise<unknown>(() => {}));
    const fetch = scriptedFetch([turn(1, [toolUse('toolu_1', 'lookup_planning', { query: 'a' })])]);
    const rt = makeRuntime(fetch, [lookup]);
    await rt.start();
    const error = await rt
      .launchSubagent(launch({ limits: { ...LIMITS, maxElapsedMs: 25 } }))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ClaudeRequestError);
    expect(error).toMatchObject({
      kind: 'budget-exceeded',
      message: expect.stringContaining('wall-clock deadline'),
      usage: expect.objectContaining({ inputTokens: 100, toolCalls: 1 }),
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not open another request after close() stops the loop mid-tool', async () => {
    let release: () => void = () => {};
    const lookup = lookupTool('lookup_planning');
    lookup.execute = vi.fn(
      () =>
        new Promise<unknown>((resolve) => {
          release = () => resolve({ zone: 'R-2' });
        }),
    );
    const fetch = scriptedFetch([turn(1, [toolUse('toolu_1', 'lookup_planning', { query: 'a' })])]);
    const rt = makeRuntime(fetch, [lookup]);
    await rt.start();
    const pending = rt.launchSubagent(launch());
    await vi.waitFor(() => expect(lookup.execute).toHaveBeenCalled());
    await rt.close();
    release();
    await expect(pending).rejects.toThrow(/closed/);
    // The next turn was never sent: one request, one reservation.
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('refuses a conversation that outgrows maxInputBytes instead of truncating', async () => {
    const big = 'x'.repeat(2000);
    const lookup = lookupTool('lookup_planning', { zone: big });
    const fetch = scriptedFetch([
      turn(1, [toolUse('toolu_1', 'lookup_planning', { query: 'a' })]),
      turn(2, [{ type: 'text', text: '{"answer":"done"}' }]),
    ]);
    const rt = makeRuntime(fetch, [lookup], { config: { maxInputBytes: 1024 } });
    await rt.start();
    await expect(rt.launchSubagent(launch())).rejects.toMatchObject({
      kind: 'budget-exceeded',
      message: expect.stringContaining('maxInputBytes'),
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not advertise harness-native tools and answers such a call as not executable', async () => {
    const lookup = lookupTool('lookup_planning');
    const fetch = scriptedFetch([
      turn(1, [toolUse('toolu_1', 'read', { file: '/etc/passwd' })]),
      turn(2, [{ type: 'text', text: '{"answer":"done"}' }]),
    ]);
    const rt = makeRuntime(fetch, [lookup]);
    await rt.start();
    const result = await rt.launchSubagent(launch({ toolAllowlist: ['read', 'lookup_planning'] }));
    expect(result.structured).toEqual({ answer: 'done' });
    const first = JSON.parse(String(fetch.mock.calls[0]![1]?.body)) as {
      tools: { name: string }[];
    };
    expect(first.tools.map((t) => t.name)).toEqual(['lookup_planning']);
    // Permission allowed `read`, so this is not a denial; the tool result
    // just reports that nothing executable answers to that name here.
    expect(rt.denials).toHaveLength(0);
    const second = JSON.parse(String(fetch.mock.calls[1]![1]?.body)) as {
      messages: { role: string; content: { content: string; is_error?: boolean }[] }[];
    };
    expect(second.messages[2]!.content[0]).toMatchObject({
      is_error: true,
      content: expect.stringContaining('not executable'),
    });
  });

  it('answers a tool that fails or returns garbage with a fixed error result', async () => {
    const failing = lookupTool('lookup_planning');
    failing.execute = vi.fn(async () => {
      throw new Error('internal detail');
    });
    const fetch = scriptedFetch([
      turn(1, [toolUse('toolu_1', 'lookup_planning', { query: 'a' })]),
      turn(2, [{ type: 'text', text: '{"answer":"done"}' }]),
    ]);
    const rt = makeRuntime(fetch, [failing]);
    await rt.start();
    const result = await rt.launchSubagent(launch());
    expect(result.structured).toEqual({ answer: 'done' });
    const second = JSON.parse(String(fetch.mock.calls[1]![1]?.body)) as {
      messages: { role: string; content: { content: string; is_error?: boolean }[] }[];
    };
    expect(second.messages[2]!.content[0]).toMatchObject({
      is_error: true,
      content: 'tool "lookup_planning" execution failed',
    });
    expect(JSON.stringify(second.messages[2])).not.toContain('internal detail');
  });

  it('tells the model why when a tool fails with a model-facing reason (a run limit)', async () => {
    const failing = lookupTool('lookup_planning');
    failing.execute = vi.fn(async () => {
      throw new ModelFacingToolError(
        'capturing would exceed the per-task limit of 1 sources; nothing was saved',
      );
    });
    const fetch = scriptedFetch([
      turn(1, [toolUse('toolu_1', 'lookup_planning', { query: 'a' })]),
      turn(2, [{ type: 'text', text: '{"answer":"done"}' }]),
    ]);
    const rt = makeRuntime(fetch, [failing]);
    await rt.start();
    await rt.launchSubagent(launch());
    const second = JSON.parse(String(fetch.mock.calls[1]![1]?.body)) as {
      messages: { role: string; content: { content: string; is_error?: boolean }[] }[];
    };
    expect(second.messages[2]!.content[0]).toMatchObject({
      is_error: true,
      content:
        'tool "lookup_planning" failed: capturing would exceed the per-task limit of 1 sources; nothing was saved',
    });
  });

  it('rejects model input that fails the tool schema without executing', async () => {
    const lookup = lookupTool('lookup_planning');
    const fetch = scriptedFetch([
      turn(1, [toolUse('toolu_1', 'lookup_planning', { query: '' })]),
      turn(2, [{ type: 'text', text: '{"answer":"done"}' }]),
    ]);
    const rt = makeRuntime(fetch, [lookup]);
    await rt.start();
    const result = await rt.launchSubagent(launch());
    expect(result.structured).toEqual({ answer: 'done' });
    expect(lookup.execute).not.toHaveBeenCalled();
    const second = JSON.parse(String(fetch.mock.calls[1]![1]?.body)) as {
      messages: { role: string; content: { content: string; is_error?: boolean }[] }[];
    };
    expect(second.messages[2]!.content[0]).toMatchObject({
      is_error: true,
      content: expect.stringContaining('schema validation'),
    });
  });

  it('stops when a reply carries a tool_use block that cannot be answered', async () => {
    const lookup = lookupTool('lookup_planning');
    const fetch = scriptedFetch([
      turn(1, [{ type: 'tool_use', name: 'lookup_planning', input: {} }]),
    ]);
    const rt = makeRuntime(fetch, [lookup]);
    await rt.start();
    await expect(rt.launchSubagent(launch())).rejects.toMatchObject({
      kind: 'subagent-failed',
      message: expect.stringContaining('without an id'),
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(lookup.execute).not.toHaveBeenCalled();
  });

  it('refuses a tool launch that matches no registered executable tool', async () => {
    const fetch = scriptedFetch([]);
    const rt = makeRuntime(fetch, []);
    await rt.start();
    // 'read' is known to policy without registration (harness-native), so
    // the launch passes the delegation gate and then finds nothing
    // executable to advertise.
    await expect(rt.launchSubagent(launch({ toolAllowlist: ['read'] }))).rejects.toMatchObject({
      kind: 'validation-failed',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('stops a loop at the runtime cap of one request when config was not raised', async () => {
    const lookup = lookupTool('lookup_planning');
    const fetch = scriptedFetch([turn(1, [toolUse('toolu_1', 'lookup_planning', { query: 'a' })])]);
    const rt = new ClaudeHarnessRuntime('/unused', {
      apiKey: 'test-only',
      fetch,
      config: ClaudeConfig.parse({}),
      permissions: { roleToolPolicies: policiesFor('lookup_planning') },
    });
    rt.registerTool(lookup);
    await rt.start();
    const refused = rt.launchSubagent(launch());
    await expect(refused).rejects.toMatchObject({
      kind: 'budget-exceeded',
      message: expect.stringContaining('configured request/cost budget'),
    });
    await expect(refused).rejects.toBeInstanceOf(RunBudgetRefusal);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(lookup.execute).toHaveBeenCalledTimes(1);
  });

  it('rejects a proposed tool whose input schema has no JSON Schema form, before HTTP', async () => {
    const broken: TypedTool = {
      ...lookupTool('lookup_planning'),
      inputSchema: z.date() as unknown as TypedTool['inputSchema'],
    };
    const fetch = scriptedFetch([]);
    const rt = makeRuntime(fetch, [broken]);
    await rt.start();
    await expect(rt.launchSubagent(launch())).rejects.toMatchObject({
      kind: 'validation-failed',
      message: expect.stringContaining('no JSON Schema form'),
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('still denies a launch whose allowlist exceeds the role policy, before HTTP', async () => {
    const fetch = scriptedFetch([]);
    const rt = makeRuntime(fetch, [lookupTool('lookup_planning')]);
    await rt.start();
    await expect(rt.launchSubagent(launch({ toolAllowlist: ['bash'] }))).rejects.toBeInstanceOf(
      PermissionDeniedError,
    );
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('PB-074: the tool loop is observable, content-free', () => {
  it('reports every turn and tool call, echoing the request loopTag', async () => {
    const lookup = lookupTool('lookup_planning');
    const other = lookupTool('fetch_record', { record: 7 });
    const fetch = scriptedFetch([
      turn(1, [
        toolUse('toolu_1', 'lookup_planning', { query: 'R-2' }),
        toolUse('toolu_2', 'fetch_record', { query: '7' }),
      ]),
      turn(2, [{ type: 'text', text: '{"answer":"done"}' }]),
    ]);
    const observations: ClaudeLoopObservation[] = [];
    const rt = new ClaudeHarnessRuntime('/unused', {
      apiKey: 'test-only',
      fetch,
      config: ClaudeConfig.parse({ maxRequests: 25 }),
      permissions: { roleToolPolicies: policiesFor('lookup_planning', 'fetch_record') },
      loopObserver: (observation) => observations.push(observation),
    });
    for (const tool of [lookup, other]) rt.registerTool(tool);
    await rt.start();
    const result = await rt.launchSubagent(
      launch({ toolAllowlist: ['lookup_planning', 'fetch_record'], loopTag: 'lead:f1:attempt-1' }),
    );
    expect(result.structured).toEqual({ answer: 'done' });

    // Order: turn 1 starts and its request completes, then the two tool calls
    // the reply asked for run, then turn 2 starts and completes. Every
    // observation echoes the launch's loopTag, names the role and session,
    // and carries no prompt, reply, or input.
    expect(observations.map((o) => `${o.kind}:${o.phase}:${o.index}`)).toEqual([
      'turn:started:1',
      'turn:completed:1',
      'tool-call:started:1',
      'tool-call:completed:1',
      'tool-call:started:2',
      'tool-call:completed:2',
      'turn:started:2',
      'turn:completed:2',
    ]);
    for (const observation of observations) {
      expect(observation.loopTag).toBe('lead:f1:attempt-1');
      expect(observation.role).toBe('analyst');
      expect(observation.sessionId).toMatch(/^claude-/);
      expect(JSON.stringify(observation)).not.toContain('zoning');
      if (observation.kind === 'turn') expect(observation.model).toBe('claude-sonnet-5-5');
    }
    const [firstTurn, firstTurnEnd, firstToolStart, firstTool, , secondTool] = observations;
    expect(firstTurn!.requestBytes).toBeGreaterThan(0);
    expect(firstToolStart!.tool).toBe('lookup_planning');
    expect(firstTool!.tool).toBe('lookup_planning');
    expect(firstTool!.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(secondTool!.tool).toBe('fetch_record');
    expect(firstTurnEnd!.usage).toMatchObject({ inputTokens: 100, outputTokens: 10 });
    const last = observations[observations.length - 1]!;
    expect(last.usage).toMatchObject({ inputTokens: 200, outputTokens: 20, toolCalls: 0 });
  });

  it('reports a denied call with its reason, and the model still sees only the denial', async () => {
    const fetch = scriptedFetch([
      turn(1, [toolUse('toolu_1', 'fetch_record', { query: '7' })]),
      turn(2, [{ type: 'text', text: '{"answer":"done"}' }]),
    ]);
    const observations: ClaudeLoopObservation[] = [];
    const rt = new ClaudeHarnessRuntime('/unused', {
      apiKey: 'test-only',
      fetch,
      config: ClaudeConfig.parse({ maxRequests: 25 }),
      permissions: { roleToolPolicies: policiesFor('lookup_planning', 'fetch_record') },
      loopObserver: (observation) => observations.push(observation),
    });
    rt.registerTool(lookupTool('lookup_planning'));
    rt.registerTool(lookupTool('fetch_record'));
    await rt.start();
    await rt.launchSubagent(launch({ toolAllowlist: ['lookup_planning'] }));
    const denied = observations.filter((o) => o.phase === 'denied');
    expect(denied).toHaveLength(1);
    expect(denied[0]).toMatchObject({
      kind: 'tool-call',
      index: 1,
      tool: 'fetch_record',
      denialReason: 'tool-not-allowlisted',
    });
  });

  it('reports a failed turn with the failure kind and the usage spent so far', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(JSON.stringify({ error: { type: 'overloaded_error' } }), { status: 529 }),
    );
    const observations: ClaudeLoopObservation[] = [];
    const rt = new ClaudeHarnessRuntime('/unused', {
      apiKey: 'test-only',
      fetch,
      config: ClaudeConfig.parse({ maxRequests: 25 }),
      permissions: { roleToolPolicies: policiesFor('lookup_planning') },
      loopObserver: (observation) => observations.push(observation),
    });
    rt.registerTool(lookupTool('lookup_planning'));
    await rt.start();
    await expect(rt.launchSubagent(launch())).rejects.toMatchObject({ httpStatus: 529 });
    const failed = observations.filter((o) => o.phase === 'failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ kind: 'turn', index: 1, failureKind: 'harness-unavailable' });
    expect(failed[0]!.usage).toBeDefined();
  });

  it('a throwing observer never affects the run', async () => {
    const lookup = lookupTool('lookup_planning');
    const fetch = scriptedFetch([turn(1, [{ type: 'text', text: '{"answer":"done"}' }])]);
    const rt = new ClaudeHarnessRuntime('/unused', {
      apiKey: 'test-only',
      fetch,
      config: ClaudeConfig.parse({ maxRequests: 25 }),
      permissions: { roleToolPolicies: policiesFor('lookup_planning') },
      loopObserver: () => {
        throw new Error('broken recorder');
      },
    });
    rt.registerTool(lookup);
    await rt.start();
    const result = await rt.launchSubagent(launch());
    expect(result.structured).toEqual({ answer: 'done' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('observations without a loopTag carry loopTag undefined', async () => {
    const fetch = scriptedFetch([turn(1, [{ type: 'text', text: '{"answer":"done"}' }])]);
    const observations: ClaudeLoopObservation[] = [];
    const rt = new ClaudeHarnessRuntime('/unused', {
      apiKey: 'test-only',
      fetch,
      config: ClaudeConfig.parse({ maxRequests: 25 }),
      permissions: { roleToolPolicies: policiesFor('lookup_planning') },
      loopObserver: (observation) => observations.push(observation),
    });
    rt.registerTool(lookupTool('lookup_planning'));
    await rt.start();
    await rt.launchSubagent(launch());
    expect(observations.length).toBeGreaterThan(0);
    for (const observation of observations) expect(observation.loopTag).toBeUndefined();
  });
});

describe('code review fix: a failed turn reports its own usage and the launch so far', () => {
  function observedRuntime(
    fetch: typeof globalThis.fetch,
    observations: ClaudeLoopObservation[],
    config: Parameters<typeof ClaudeConfig.parse>[0] = { maxRequests: 25 },
  ) {
    const rt = new ClaudeHarnessRuntime('/unused', {
      apiKey: 'test-only',
      fetch,
      config: ClaudeConfig.parse(config),
      permissions: { roleToolPolicies: policiesFor('lookup_planning') },
      loopObserver: (observation) => observations.push(observation),
    });
    rt.registerTool(lookupTool('lookup_planning'));
    return rt;
  }
  const failedTurn = (observations: ClaudeLoopObservation[]) => {
    const failed = observations.filter((o) => o.kind === 'turn' && o.phase === 'failed');
    expect(failed).toHaveLength(1);
    return failed[0]!;
  };

  it('a sent turn with no reported usage is unknown, never zero or the earlier turns alone', async () => {
    let call = 0;
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      call += 1;
      if (call === 1)
        return new Response(
          JSON.stringify(turn(1, [toolUse('toolu_1', 'lookup_planning', { query: 'R-2' })])),
          { status: 200 },
        );
      return new Response(JSON.stringify({ error: { type: 'overloaded_error' } }), {
        status: 529,
      });
    });
    const observations: ClaudeLoopObservation[] = [];
    const rt = observedRuntime(fetch, observations);
    await rt.start();
    const error = await rt.launchSubagent(launch()).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ClaudeRequestError);
    expect(error).toMatchObject({ httpStatus: 529, kind: 'harness-unavailable' });
    const failed = failedTurn(observations);
    expect(failed.index).toBe(2);
    // The turn's own usage: sent, nothing reported, so tokens and cost are unknown.
    expect(failed.usage).toBeDefined();
    expect(failed.usage!.inputTokens).toBeUndefined();
    expect(failed.usage!.outputTokens).toBeUndefined();
    expect(failed.usage!.estimatedCostUsd).toBeUndefined();
    // The launch's total is unknown too: turn 1 alone would count turn 2 as zero.
    expect(failed.launchUsage).toBeDefined();
    expect(failed.launchUsage!.toolCalls).toBe(1);
    expect(failed.launchUsage!.inputTokens).toBeUndefined();
    expect(failed.launchUsage!.estimatedCostUsd).toBeUndefined();
    const launchError = error as ClaudeRequestError;
    expect(launchError.usage?.inputTokens).toBeUndefined();
    expect(launchError.usage?.estimatedCostUsd).toBeUndefined();
  });

  it('a sent turn that reported usage carries it, and the launch adds the earlier turns', async () => {
    // Turn 2 is paid for but rejected (stop_reason max_tokens): its usage counts.
    const fetch = scriptedFetch([
      turn(1, [toolUse('toolu_1', 'lookup_planning', { query: 'R-2' })]),
      message({
        stop_reason: 'max_tokens',
        content: [{ type: 'text', text: '{"answer":' }],
        usage: { input_tokens: 250, output_tokens: 25 },
      }),
    ]);
    const observations: ClaudeLoopObservation[] = [];
    const rt = observedRuntime(fetch, observations);
    await rt.start();
    const error = await rt.launchSubagent(launch()).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ClaudeRequestError);
    const completed = observations.find((o) => o.kind === 'turn' && o.phase === 'completed')!;
    const failed = failedTurn(observations);
    expect(failed.usage).toMatchObject({ inputTokens: 250, outputTokens: 25 });
    const turnCost = failed.usage!.estimatedCostUsd!;
    const firstCost = completed.usage!.estimatedCostUsd!;
    expect(turnCost).toBeGreaterThan(0);
    expect(failed.launchUsage).toMatchObject({ inputTokens: 350, outputTokens: 35, toolCalls: 1 });
    expect(failed.launchUsage!.estimatedCostUsd).toBeCloseTo(firstCost + turnCost, 9);
    // The launch's error carries the whole launch, not only the failed request.
    const launchError = error as ClaudeRequestError;
    expect(launchError.usage).toMatchObject({ inputTokens: 350, outputTokens: 35, toolCalls: 1 });
    expect(launchError.usage!.estimatedCostUsd).toBeCloseTo(firstCost + turnCost, 9);
  });

  it('a turn refused before sending spent nothing; the launch keeps the earlier turns', async () => {
    const fetch = scriptedFetch([
      turn(1, [toolUse('toolu_1', 'lookup_planning', { query: 'R-2' })]),
    ]);
    const observations: ClaudeLoopObservation[] = [];
    // The runtime's own cap allows one request, so turn 2 is refused unsent.
    const rt = observedRuntime(fetch, observations, { maxRequests: 1 });
    await rt.start();
    const error = await rt.launchSubagent(launch()).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(RunBudgetRefusal);
    expect(fetch).toHaveBeenCalledTimes(1);
    const failed = failedTurn(observations);
    expect(failed).toMatchObject({ index: 2, failureKind: 'budget-exceeded' });
    expect(failed.usage).toMatchObject({ inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 });
    expect(failed.launchUsage).toMatchObject({ inputTokens: 100, outputTokens: 10, toolCalls: 1 });
    expect(failed.launchUsage!.estimatedCostUsd).toBeGreaterThan(0);
  });
});
