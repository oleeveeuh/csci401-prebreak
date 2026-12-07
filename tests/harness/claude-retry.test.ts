/**
 * The bounded retry of a transient provider refusal (429, 529, 5xx) inside
 * one request, for the Claude runtime and the support reviewer. All HTTP is
 * a stub transport or a loopback child process; waits are recorded, never
 * slept, except where the test says so.
 */
import { spawn } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ClaudeHarnessRuntime, ClaudeRequestError } from '../../src/harness/claude-adapter.js';
import { ClaudeConfig } from '../../src/harness/claude-config.js';
import {
  DEFAULT_RETRY_POLICY,
  isRetryableStatus,
  nextRetryWait,
  retryDelayMs,
} from '../../src/harness/claude-retry.js';
import {
  ClaudeSupportReviewer,
  supportReviewChildBridgeTransport,
  type SupportReviewTransport,
} from '../../src/harness/claude-support-reviewer.js';
import type { SubagentRequest } from '../../src/harness/types.js';
import type { PassageSupportRequest } from '../../src/evidence/verify-claims.js';

const MODEL = 'claude-sonnet-5-5';

function reply(usage = { input_tokens: 100, output_tokens: 10 }) {
  return {
    id: 'msg_fake',
    type: 'message',
    role: 'assistant',
    model: MODEL,
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: '{"answer":"done"}' }],
    usage,
  };
}

/** Responses in order; each is a status (with optional retry-after) or a reply. */
function scripted(steps: ({ status: number; retryAfter?: string } | 'ok')[]) {
  let call = 0;
  return vi.fn<typeof globalThis.fetch>(async () => {
    const step = steps[call];
    call += 1;
    if (step === undefined) throw new Error(`unexpected request ${call}`);
    if (step === 'ok') return new Response(JSON.stringify(reply()), { status: 200 });
    return new Response('provider error body', {
      status: step.status,
      headers: step.retryAfter !== undefined ? { 'retry-after': step.retryAfter } : {},
    });
  });
}

/** A run budget that records what it is charged. */
function recordingBudget() {
  const records: { estimatedCostUsd: number; inputTokens: number }[] = [];
  return {
    records,
    remaining: () => ({ maxTokens: 1e9, maxElapsedMs: 1e9, maxEstimatedCostUsd: 1e9 }),
    record: (delta: { estimatedCostUsd: number; inputTokens: number }) => {
      records.push(delta);
    },
  };
}

const textLaunch = (maxElapsedMs = 120_000): SubagentRequest => ({
  role: 'analyst',
  systemPrompt: 'Answer with JSON.',
  task: 'Say done.',
  delegationDepth: 1,
  toolAllowlist: [],
  limits: { maxElapsedMs, maxOutputTokens: 64 },
  outputSchema: z.strictObject({ answer: z.string() }),
});

function runtimeWith(
  fetch: typeof globalThis.fetch,
  extra: { budget?: ReturnType<typeof recordingBudget>; waits?: number[] } = {},
) {
  const attempts: unknown[] = [];
  const waits = extra.waits ?? [];
  const rt = new ClaudeHarnessRuntime('/unused', {
    apiKey: 'test-only',
    fetch,
    config: ClaudeConfig.parse({ maxRequests: 5 }),
    beforeRequest: (attempt) => attempts.push(attempt),
    ...(extra.budget !== undefined ? { budget: extra.budget } : {}),
    retry: {
      sleep: async (ms) => {
        waits.push(ms);
      },
    },
  });
  return { rt, attempts, waits };
}

describe('the retry rule', () => {
  it('retries 429, 529, and 5xx only', () => {
    for (const status of [429, 500, 502, 503, 504, 529])
      expect(isRetryableStatus(status)).toBe(true);
    for (const status of [400, 401, 403, 404, 413, 418])
      expect(isRetryableStatus(status)).toBe(false);
  });

  it('waits retry-after (seconds or a date), else 1 s then 2 s, capped at 20 s', () => {
    expect(retryDelayMs('3', 0)).toBe(3_000);
    expect(retryDelayMs('0.5', 0)).toBe(500);
    expect(retryDelayMs('600', 0)).toBe(20_000);
    const now = Date.parse('2026-12-01T00:00:00Z');
    expect(retryDelayMs('Tue, 01 Dec 2026 00:00:04 GMT', 0, DEFAULT_RETRY_POLICY, now)).toBe(4_000);
    expect(retryDelayMs('Tue, 01 Dec 2026 00:00:00 GMT', 0, DEFAULT_RETRY_POLICY, now + 9)).toBe(0);
    expect(retryDelayMs(null, 0)).toBe(1_000);
    expect(retryDelayMs('garbage', 1)).toBe(2_000);
  });

  it('allows at most two retries, and only when the wait and an attempt fit the deadline', () => {
    const now = 1_000_000;
    const base = { status: 529, retryAfter: '1', now };
    expect(nextRetryWait({ ...base, retries: 0, deadlineAt: now + 10_000 })).toBe(1_000);
    expect(nextRetryWait({ ...base, retries: 1, deadlineAt: now + 10_000 })).toBe(1_000);
    expect(nextRetryWait({ ...base, retries: 2, deadlineAt: now + 10_000 })).toBeNull();
    // 1 s wait + 2 s minimum attempt does not fit in 2.5 s.
    expect(nextRetryWait({ ...base, retries: 0, deadlineAt: now + 2_500 })).toBeNull();
    expect(
      nextRetryWait({ ...base, status: 400, retries: 0, deadlineAt: now + 60_000 }),
    ).toBeNull();
  });
});

describe('the Claude runtime retries a transient refusal inside the turn', () => {
  it('re-sends after a 429, honoring retry-after, under one reservation and one request', async () => {
    const fetch = scripted([{ status: 429, retryAfter: '7' }, 'ok']);
    const budget = recordingBudget();
    const { rt, attempts, waits } = runtimeWith(fetch, { budget });
    await rt.start();
    const result = await rt.launchSubagent(textLaunch());
    expect(result.structured).toEqual({ answer: 'done' });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(waits).toEqual([7_000]);
    // One request: one reservation hook, one request count, one budget charge
    // at the measured usage (the refused attempt reported none).
    expect(attempts).toHaveLength(1);
    expect(rt.spending.requests).toBe(1);
    expect(budget.records).toHaveLength(1);
    expect(budget.records[0]!.inputTokens).toBe(100);
    expect(rt.spending.reservedCostUsd).toBeCloseTo(budget.records[0]!.estimatedCostUsd, 9);
    // The same body both times.
    expect(fetch.mock.calls[0]![1]!.body).toBe(fetch.mock.calls[1]![1]!.body);
  });

  it('gives up after two retries and keeps the reservation, charged once', async () => {
    const fetch = scripted([{ status: 529 }, { status: 503 }, { status: 529 }, 'ok']);
    const budget = recordingBudget();
    const { rt, attempts, waits } = runtimeWith(fetch, { budget });
    await rt.start();
    const error = await rt.launchSubagent(textLaunch()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ClaudeRequestError);
    expect(error).toMatchObject({ httpStatus: 529, kind: 'harness-unavailable', usage: undefined });
    expect((error as Error).message).toContain('retried 2 times; reservation retained');
    expect((error as Error).message).not.toContain('provider error body');
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(waits).toEqual([1_000, 2_000]);
    expect(attempts).toHaveLength(1);
    expect(rt.spending.requests).toBe(1);
    // The reservation, once (not once per attempt).
    expect(budget.records).toHaveLength(1);
    const reserved = (attempts[0] as { reservedCostUsd: number }).reservedCostUsd;
    expect(budget.records[0]!.estimatedCostUsd).toBe(reserved);
    expect(rt.spending.reservedCostUsd).toBe(reserved);
  });

  it('does not retry when the wait and another attempt would pass the deadline', async () => {
    const fetch = scripted([{ status: 429, retryAfter: '30' }, 'ok']);
    const { rt, waits } = runtimeWith(fetch);
    await rt.start();
    // 20 s (the capped wait) + 2 s does not fit a 10-second request.
    const error = await rt.launchSubagent(textLaunch(10_000)).catch((e: unknown) => e);
    expect(error).toMatchObject({ httpStatus: 429 });
    expect((error as Error).message).toContain('no retry');
    expect(fetch).toHaveBeenCalledOnce();
    expect(waits).toEqual([]);
  });

  it('never retries a non-transient status or a network failure', async () => {
    const bad = scripted([{ status: 400 }, 'ok']);
    const one = runtimeWith(bad);
    await one.rt.start();
    await expect(one.rt.launchSubagent(textLaunch())).rejects.toMatchObject({ httpStatus: 400 });
    expect(bad).toHaveBeenCalledOnce();

    const network = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error('reset'));
    const two = runtimeWith(network);
    await two.rt.start();
    await expect(two.rt.launchSubagent(textLaunch())).rejects.toThrow('no retry');
    expect(network).toHaveBeenCalledOnce();
  });

  it('a close() during the wait cancels the request', async () => {
    const fetch = scripted([{ status: 529, retryAfter: '5' }, 'ok']);
    const rt = new ClaudeHarnessRuntime('/unused', {
      apiKey: 'test-only',
      fetch,
      config: ClaudeConfig.parse({ maxRequests: 5 }),
    });
    await rt.start();
    const pending = rt.launchSubagent(textLaunch()).catch((e: unknown) => e);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await rt.close();
    const error = await pending;
    expect((error as Error).message).toContain('cancelled by close()');
    expect(fetch).toHaveBeenCalledOnce();
  });
});

const review: PassageSupportRequest = {
  fieldId: 'land_use.base_zoning_code',
  fieldLabel: 'Base zoning code',
  valueKind: 'text',
  question: 'What zoning applies to the subject parcel?',
  resolutionStatus: 'evidenced',
  passage: 'The subject parcel is zoned single-family residential (R-1).',
  proposedValue: 'R-1',
  typedValue: null,
};
const verdictReply = JSON.stringify({
  ...reply({ input_tokens: 1000, output_tokens: 100 }),
  content: [
    { type: 'text', text: JSON.stringify({ outcome: 'supports', rationale: 'says R-1.' }) },
  ],
});

describe('the support reviewer retries a transient refusal inside the call', () => {
  function reviewerWith(steps: ({ status: number; retryAfter?: string } | 'ok')[]) {
    const calls: { timeoutMs: number }[] = [];
    const waits: number[] = [];
    const transport: SupportReviewTransport = (input) => {
      const step = steps[calls.length];
      calls.push({ timeoutMs: input.timeoutMs });
      if (step === undefined) throw new Error('unexpected call');
      return step === 'ok'
        ? { status: 200, text: verdictReply }
        : { status: step.status, text: '{"error":"x"}', retryAfter: step.retryAfter ?? null };
    };
    const reviewer = new ClaudeSupportReviewer({
      apiKey: 'test-only',
      config: { model: MODEL },
      transport,
      retry: { sleep: (ms) => waits.push(ms) },
    });
    return { reviewer, calls, waits };
  }

  it('re-sends after a 529 and charges one call at its measured usage', () => {
    const { reviewer, calls, waits } = reviewerWith([{ status: 529, retryAfter: '2' }, 'ok']);
    expect(reviewer.reviewSupport(review).outcome).toBe('supports');
    expect(calls).toHaveLength(2);
    expect(waits).toEqual([2_000]);
    expect(reviewer.spending).toMatchObject({
      requests: 1,
      inputTokens: 1000,
      outputTokens: 100,
      incomplete: false,
    });
  });

  it('gives up after two retries with the reservation retained', () => {
    const { reviewer, calls, waits } = reviewerWith([
      { status: 429 },
      { status: 429 },
      { status: 429 },
      'ok',
    ]);
    expect(() => reviewer.reviewSupport(review)).toThrow(/rate-limited.*retried 2 times/);
    expect(calls).toHaveLength(3);
    expect(waits).toEqual([1_000, 2_000]);
    expect(reviewer.spending).toMatchObject({ requests: 1, incomplete: true });
  });

  it('never retries a 401', () => {
    const { reviewer, calls } = reviewerWith([{ status: 401 }, 'ok']);
    expect(() => reviewer.reviewSupport(review)).toThrow(/no retry/);
    expect(calls).toHaveLength(1);
  });

  it('the child bridge passes the provider retry-after back', async () => {
    const server = spawn(
      process.execPath,
      [
        '-e',
        [
          "const http = require('node:http');",
          'const s = http.createServer((q, r) => { q.resume(); q.on("end", () => {',
          "  r.writeHead(429, { 'retry-after': '3', 'content-type': 'application/json' });",
          '  r.end(\'{"error":"rate"}\'); }); });',
          "s.listen(0, '127.0.0.1', () => console.log('PORT=' + s.address().port));",
        ].join('\n'),
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    const saved = process.env['ANTHROPIC_API_KEY'];
    try {
      const endpoint = await new Promise<string>((resolve, reject) => {
        server.stdout!.on('data', (chunk: Buffer) => {
          const match = /PORT=(\d+)/.exec(chunk.toString('utf8'));
          if (match) resolve(`http://127.0.0.1:${match[1]}/v1/messages`);
        });
        server.on('error', reject);
      });
      process.env['ANTHROPIC_API_KEY'] = 'test-only';
      const response = supportReviewChildBridgeTransport(endpoint)({
        body: '{}',
        timeoutMs: 10_000,
      });
      expect(response).toMatchObject({ status: 429, retryAfter: '3' });
    } finally {
      if (saved === undefined) delete process.env['ANTHROPIC_API_KEY'];
      else process.env['ANTHROPIC_API_KEY'] = saved;
      server.kill();
    }
  }, 30_000);
});
