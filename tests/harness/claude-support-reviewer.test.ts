/**
 * PB-049 part A: the Claude passage-support reviewer. Offline throughout:
 * the reviewer logic runs against injected synchronous transports that
 * return canned HTTP responses (the fake-fetch pattern), and the default
 * child bridge is exercised once against a loopback server on 127.0.0.1 —
 * no external network, no credentials.
 */
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  ClaudeSupportReviewer,
  CLAUDE_SUPPORT_REVIEWER_NAME,
  type SupportReviewTransport,
} from '../../src/harness/claude-support-reviewer.js';
import { ClaudeRequestError } from '../../src/harness/claude-adapter.js';
import type { PassageSupportRequest } from '../../src/evidence/verify-claims.js';
import {
  BudgetController,
  resolveBudgetLimits,
} from '../../src/orchestration/budget-controller.js';
import { restoreProcessEnv, snapshotProcessEnv } from '../helpers/process-env.js';

const HELPER = join(dirname(fileURLToPath(import.meta.url)), 'helpers/review-loopback-server.mjs');

const request: PassageSupportRequest = {
  fieldId: 'land_use.base_zoning_code',
  fieldLabel: 'Base zoning code',
  valueKind: 'text',
  question: 'What zoning applies to the subject parcel?',
  resolutionStatus: 'evidenced',
  passage: 'The subject parcel is zoned single-family residential (R-1).',
  proposedValue: 'R-1',
  typedValue: null,
};

const rawEnvelope = (
  overrides: Record<string, unknown> = {},
  verdict: unknown = {
    outcome: 'supports',
    rationale: 'the passage states the parcel is zoned R-1.',
  },
): Record<string, unknown> => ({
  id: 'msg_test',
  type: 'message',
  role: 'assistant',
  model: 'claude-sonnet-5-5',
  stop_reason: 'end_turn',
  content: [{ type: 'text', text: JSON.stringify(verdict) }],
  usage: { input_tokens: 1000, output_tokens: 100 },
  ...overrides,
});

const transport = (
  raw: unknown,
  status = 200,
): SupportReviewTransport & { calls: { body: string; timeoutMs: number }[] } => {
  const calls: { body: string; timeoutMs: number }[] = [];
  const fn = (input: { body: string; timeoutMs: number }) => {
    calls.push(input);
    return { status, text: typeof raw === 'string' ? raw : JSON.stringify(raw) };
  };
  return Object.assign(fn, { calls });
};

const makeReviewer = (
  overrides: {
    transport?: SupportReviewTransport;
    budget?: BudgetController;
    config?: Record<string, unknown>;
    apiKey?: string;
  } = {},
): ClaudeSupportReviewer =>
  new ClaudeSupportReviewer({
    apiKey: overrides.apiKey ?? 'test-only',
    config: { model: 'claude-sonnet-5-5', ...(overrides.config ?? {}) },
    ...(overrides.budget !== undefined ? { budget: overrides.budget } : {}),
    ...(overrides.transport !== undefined ? { transport: overrides.transport } : {}),
  });

const errorFrom = (run: () => void): ClaudeRequestError => {
  try {
    run();
  } catch (error) {
    if (error instanceof ClaudeRequestError) return error;
    throw error;
  }
  throw new Error('the call was expected to throw ClaudeRequestError');
};

describe('PB-049 support reviewer: one bounded call, structured verdict', () => {
  it('returns the structured verdict and sends exactly one bounded text-only request', () => {
    const fake = transport(rawEnvelope());
    const reviewer = makeReviewer({ transport: fake });
    const review = reviewer.reviewSupport(request);
    expect(review).toEqual({
      outcome: 'supports',
      rationale: 'the passage states the parcel is zoned R-1.',
    });
    expect(fake.calls).toHaveLength(1);
    const body = JSON.parse(fake.calls[0]!.body) as {
      model: string;
      max_tokens: number;
      system: string;
      stream: boolean;
      messages: { role: string; content: string }[];
    };
    expect(body.model).toBe('claude-sonnet-5-5');
    expect(body.stream).toBe(false);
    expect(body.system).toMatch(/passage-support reviewer/);
    expect(body.messages).toHaveLength(1);
    const task = JSON.parse(body.messages[0]!.content) as Record<string, unknown>;
    expect(task).toMatchObject({
      field: { id: request.fieldId, label: request.fieldLabel, valueKind: 'text' },
      passage: request.passage,
      proposedValue: request.proposedValue,
      question: request.question,
    });
  });

  it.each(['contradicts', 'insufficient'] as const)(
    'maps a %s verdict without changing it',
    (outcome) => {
      const fake = transport(rawEnvelope({}, { outcome, rationale: 'decisive words.' }));
      expect(makeReviewer({ transport: fake }).reviewSupport(request)).toEqual({
        outcome,
        rationale: 'decisive words.',
      });
    },
  );

  it('identifies itself by the hashed name and version', () => {
    expect(CLAUDE_SUPPORT_REVIEWER_NAME).toBe('claude-support-reviewer');
    expect(makeReviewer({ transport: transport(rawEnvelope()) }).version).toMatch(
      /^\d{4}-\d{2}-\d{2}$/,
    );
  });
});

describe('PB-049 support reviewer: fails loudly instead of fabricating a verdict', () => {
  const refusal = (raw: unknown, status = 200): void => {
    const fake = transport(raw, status);
    expect(() => makeReviewer({ transport: fake }).reviewSupport(request)).toThrow(
      ClaudeRequestError,
    );
    expect(fake.calls).toHaveLength(1);
  };

  it('refuses a model mismatch in the envelope', () =>
    refusal(rawEnvelope({ model: 'claude-haiku-5-5' })));
  it('refuses a truncated response (stop_reason max_tokens)', () =>
    refusal(rawEnvelope({ stop_reason: 'max_tokens' })));
  it('refuses a response without usage', () => refusal({ ...rawEnvelope(), usage: undefined }));
  it('refuses server tool use', () =>
    refusal({
      ...rawEnvelope(),
      usage: { input_tokens: 1, output_tokens: 1, server_tool_use: { web_search: 2 } },
    }));
  it('refuses tool_use content', () =>
    refusal({ ...rawEnvelope(), content: [{ type: 'tool_use', id: 't' }] }));
  it('refuses blank text', () =>
    refusal({ ...rawEnvelope(), content: [{ type: 'text', text: '  ' }] }));

  it.each([
    ['not JSON', 'I think it supports.'],
    ['JSON without rationale', JSON.stringify({ outcome: 'supports' })],
    ['unknown outcome', JSON.stringify({ outcome: 'probably', rationale: 'x' })],
    ['extra keys', JSON.stringify({ outcome: 'supports', rationale: 'x', confidence: 0.9 })],
    ['empty rationale', JSON.stringify({ outcome: 'supports', rationale: '  ' })],
  ])('refuses a malformed verdict: %s', (_name, text) => {
    const fake = transport(rawEnvelope({ content: [{ type: 'text', text }] }));
    expect(() => makeReviewer({ transport: fake }).reviewSupport(request)).toThrow(
      ClaudeRequestError,
    );
  });

  it('classifies failures by HTTP status without exposing a response body', () => {
    const messageOf = (status: number): ClaudeRequestError =>
      errorFrom(() =>
        makeReviewer({
          transport: transport({ error: 'SECRET-PROVIDER-BODY' }, status),
        }).reviewSupport(request),
      );
    expect(messageOf(401).message).toMatch(/rejected the API key \(HTTP 401\)/);
    expect(messageOf(401).kind).toBe('credential-missing');
    expect(messageOf(429).message).toMatch(/rate-limited/);
    expect(messageOf(529).message).toMatch(/overloaded/);
    expect(messageOf(404).message).toMatch(/HTTP 404/);
    expect(messageOf(500).kind).toBe('harness-unavailable');
    for (const error of [messageOf(401), messageOf(429), messageOf(404)]) {
      expect(error.message).not.toContain('SECRET-PROVIDER-BODY');
      expect(error.httpStatus).toBeGreaterThan(0);
    }
  });

  it('reports a transport failure with no status distinctly and keeps the reservation', () => {
    const failing: SupportReviewTransport = () => {
      throw new Error('connection refused');
    };
    const reviewer = makeReviewer({ transport: failing });
    const error = errorFrom(() => reviewer.reviewSupport(request));
    expect(error.message).toBe('connection refused');
    expect(error.kind).toBe('subagent-failed');
    // The failed call keeps its conservative reservation, and it is reported
    // as unmeasured rather than measured.
    const spent = reviewer.spending;
    expect(spent.requests).toBe(1);
    expect(spent.inputTokens).toBeGreaterThan(0);
    expect(spent.estimatedCostUsd).toBeGreaterThan(0);
    expect(spent.incomplete).toBe(true);
  });
});

describe('PB-049 support reviewer: budgets and caps', () => {
  it('measures and reports provider usage instead of the reservation', () => {
    const fake = transport(rawEnvelope());
    const reviewer = makeReviewer({ transport: fake });
    reviewer.reviewSupport(request);
    const spent = reviewer.spending;
    expect(spent.requests).toBe(1);
    expect(spent.inputTokens).toBe(1000);
    expect(spent.outputTokens).toBe(100);
    expect(spent.estimatedCostUsd).toBeCloseTo((1000 * 2 + 100 * 10) / 1_000_000, 8);
    expect(spent.incomplete).toBe(false);
  });

  it('records its usage into the shared PB-014 budget controller', () => {
    const budget = new BudgetController(resolveBudgetLimits({ maxEstimatedCostUsd: 25 }));
    const fake = transport(rawEnvelope());
    makeReviewer({ transport: fake, budget }).reviewSupport(request);
    const totals = budget.snapshot();
    expect(totals.inputTokens).toBe(1000);
    expect(totals.outputTokens).toBe(100);
    expect(totals.estimatedCostUsd).toBeCloseTo((1000 * 2 + 100 * 10) / 1_000_000, 8);
    expect(totals.toolCalls).toBe(0);
  });

  it('refuses before sending when the remaining run budget cannot cover the reservation', () => {
    const budget = new BudgetController(
      resolveBudgetLimits({ maxTokens: 100, maxEstimatedCostUsd: 25 }),
    );
    const fake = transport(rawEnvelope());
    expect(() => makeReviewer({ transport: fake, budget }).reviewSupport(request)).toThrow(
      /remaining run budget \(PB-014\); nothing was sent/,
    );
    expect(fake.calls).toHaveLength(0);
  });

  it('clamps the per-request timeout to the remaining budgeted time', () => {
    const budget = new BudgetController(resolveBudgetLimits({ maxElapsedMs: 1_000 }));
    const fake = transport(rawEnvelope());
    makeReviewer({ transport: fake, budget }).reviewSupport(request);
    expect(fake.calls[0]!.timeoutMs).toBeLessThanOrEqual(1_000);
  });

  it('throws budget-exceeded when a valid response costs more than the run budget allows', () => {
    // The reservation (~0.012 USD) fits the remaining budget, the measured
    // cost (0.201 USD) does not: the refusal must come after the response,
    // classified as budget-exceeded, with the reservation retained.
    const budget = new BudgetController(resolveBudgetLimits({ maxEstimatedCostUsd: 0.05 }));
    const oversized = rawEnvelope({}, { outcome: 'supports', rationale: 'r' });
    oversized['usage'] = { input_tokens: 100_000, output_tokens: 100 };
    const reviewer = makeReviewer({
      transport: () => ({ status: 200, text: JSON.stringify(oversized) }),
      budget,
      config: { maxRequestCostUsd: 1, maxTotalCostUsd: 5 },
    });
    const error = errorFrom(() => reviewer.reviewSupport(request));
    expect(error.message).toMatch(/run budget \(PB-014\) after a valid response/);
    expect(error.kind).toBe('budget-exceeded');
    expect(reviewer.spending.estimatedCostUsd).toBeCloseTo(0.201, 6);
  });

  it('refuses further calls once its own request cap is reached', () => {
    const fake = transport(rawEnvelope());
    const reviewer = makeReviewer({ transport: fake, config: { maxRequests: 2 } });
    reviewer.reviewSupport(request);
    reviewer.reviewSupport(request);
    expect(() => reviewer.reviewSupport(request)).toThrow(/request\/cost budget/);
    expect(fake.calls).toHaveLength(2);
  });

  it('refuses before sending when the passage exceeds maxInputBytes', () => {
    const fake = transport(rawEnvelope());
    const reviewer = makeReviewer({ transport: fake, config: { maxInputBytes: 256 } });
    const large: PassageSupportRequest = { ...request, passage: 'x'.repeat(500) };
    expect(() => reviewer.reviewSupport(large)).toThrow(/maxInputBytes/);
    expect(fake.calls).toHaveLength(0);
  });

  it('refuses before sending when its own total cost cap would be crossed', () => {
    const fake = transport(
      rawEnvelope({ usage: { input_tokens: 300_000, output_tokens: 10_000 } }),
    );
    const reviewer = makeReviewer({ transport: fake, config: { maxTotalCostUsd: 0.01 } });
    expect(() => reviewer.reviewSupport(request)).toThrow(/request\/cost budget/);
    expect(fake.calls).toHaveLength(0);
  });
});

describe('PB-049 support reviewer: the default child bridge (loopback, offline)', () => {
  /**
   * The loopback server runs as a SIBLING subprocess, not in this process:
   * on some macOS configurations a process cannot open a TCP connection to a
   * loopback listener owned by its own parent, which would hang the spawned
   * bridge child. Sibling processes are unaffected everywhere, and no
   * external network is ever touched.
   */
  const withLoopbackServer = async (
    status: number,
    run: (endpoint: string) => Promise<void>,
  ): Promise<void> => {
    const server = spawn(process.execPath, [HELPER, String(status)], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const portLine = new Promise<string>((resolve, reject) => {
      server.stdout!.on('data', (chunk: Buffer) => {
        const match = /PORT=(\d+)/.exec(chunk.toString('utf8'));
        if (match) resolve(`http://127.0.0.1:${match[1]}/v1/messages`);
      });
      server.on('error', reject);
    });
    try {
      const endpoint = await Promise.race([
        portLine,
        new Promise<string>((_, reject) =>
          setTimeout(() => reject(new Error('loopback helper did not start')), 10_000),
        ),
      ]);
      await run(endpoint);
    } finally {
      server.kill();
    }
  };

  it('bridges one request over spawnSync to a loopback server and back', async () => {
    snapshotProcessEnv();
    process.env['ANTHROPIC_API_KEY'] = 'test-only';
    await withLoopbackServer(200, async (endpoint) => {
      const reviewer = makeReviewer({ config: { endpoint } });
      const review = reviewer.reviewSupport(request);
      expect(review).toEqual({
        outcome: 'supports',
        rationale: 'the loopback passage states the parcel is zoned R-1.',
      });
      expect(reviewer.spending.requests).toBe(1);
      expect(reviewer.spending.incomplete).toBe(false);
      expect(reviewer.spending.inputTokens).toBe(1000);
      expect(reviewer.spending.outputTokens).toBe(100);
    });
    restoreProcessEnv();
  }, 30_000);

  it('classifies a non-2xx loopback response by status', async () => {
    snapshotProcessEnv();
    process.env['ANTHROPIC_API_KEY'] = 'test-only';
    await withLoopbackServer(401, async (endpoint) => {
      const reviewer = makeReviewer({ config: { endpoint } });
      const error = errorFrom(() => reviewer.reviewSupport(request));
      expect(error.message).toMatch(/rejected the API key \(HTTP 401\)/);
      expect(error.kind).toBe('credential-missing');
      expect(error.httpStatus).toBe(401);
    });
    restoreProcessEnv();
  }, 30_000);

  it('fails when the child has no key in its inherited environment', async () => {
    snapshotProcessEnv();
    delete process.env['ANTHROPIC_API_KEY'];
    await withLoopbackServer(200, async (endpoint) => {
      const reviewer = makeReviewer({ config: { endpoint } });
      const error = errorFrom(() => reviewer.reviewSupport(request));
      expect(error.message).toMatch(/ANTHROPIC_API_KEY is not set/);
      expect(error.httpStatus).toBeUndefined();
      expect(reviewer.spending.incomplete).toBe(true);
    });
    restoreProcessEnv();
  }, 30_000);
});

describe('PB-049 support reviewer: reviewer identity is part of the seam contract', () => {
  it('satisfies the PassageSupportReviewer interface structurally', () => {
    const reviewer = makeReviewer({ transport: transport(rawEnvelope()) });
    expect(reviewer.name).toBe('claude-support-reviewer');
    expect(typeof reviewer.reviewSupport).toBe('function');
    expect(vi.isMockFunction(reviewer.reviewSupport)).toBe(false);
  });
});
