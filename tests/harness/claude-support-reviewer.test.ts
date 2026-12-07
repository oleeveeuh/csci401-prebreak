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
  ClaudeSupportReviewError,
  CLAUDE_SUPPORT_REVIEWER_NAME,
  CLAUDE_SUPPORT_REVIEWER_VERSION,
  SupportReviewTransportError,
  supportReviewChildBridgeTransport,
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
    retry?: ConstructorParameters<typeof ClaudeSupportReviewer>[0]['retry'];
  } = {},
): ClaudeSupportReviewer =>
  new ClaudeSupportReviewer({
    apiKey: overrides.apiKey ?? 'test-only',
    config: { model: 'claude-sonnet-5-5', ...(overrides.config ?? {}) },
    // Transient failures are retried (claude-retry.ts); the tests never wait.
    retry: overrides.retry ?? { sleep: () => undefined },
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

describe('PB-057 support reviewer: the claimed value is never an ambiguous null', () => {
  const sent = (input: PassageSupportRequest) => {
    const fake = transport(rawEnvelope());
    makeReviewer({ transport: fake }).reviewSupport(input);
    const body = JSON.parse(fake.calls[0]!.body) as {
      system: string;
      messages: { content: string }[];
    };
    return { system: body.system, task: JSON.parse(body.messages[0]!.content) as object };
  };

  it('states a plain value as the claim itself', () => {
    const { task } = sent(request);
    expect(task).toMatchObject({
      claimedValue: { form: 'as-proposed', value: 'R-1' },
      proposedValue: 'R-1',
    });
    // No null field is left for the reviewer to read as "nothing is claimed".
    expect(task).not.toHaveProperty('typedValue');
    expect(JSON.stringify(task)).not.toContain('null,"passage"');
  });

  it('states a typed value with its kind, beside the text it was read from', () => {
    const passage = 'Front   35 ft.   35 ft.   Side (each)   20 ft.';
    const { task } = sent({
      ...request,
      fieldId: 'standards.front_setback',
      valueKind: 'number',
      passage,
      proposedValue: passage,
      typedValue: { kind: 'number', value: 35 },
    });
    expect(task).toMatchObject({
      claimedValue: { form: 'typed', kind: 'number', value: 35 },
      proposedValue: passage,
    });
    expect(task).not.toHaveProperty('typedValue');
  });

  it('tells the reviewer what each form means, and no longer keys on a null typedValue', () => {
    const { system } = sent(request);
    expect(system).toContain('claimedValue is the value claimed for this field; it is never null.');
    expect(system).toContain('When claimedValue.form is "as-proposed"');
    expect(system).toContain('When claimedValue.form is "typed"');
    expect(system).not.toContain('typedValue');
  });

  it('carries a new version, so records made under the new request are distinguishable', () => {
    // 2026-11-18 was the version of run 2's request shape (typedValue: null).
    expect(CLAUDE_SUPPORT_REVIEWER_VERSION).toBe('2026-11-27');
    expect(makeReviewer({ transport: transport(rawEnvelope()) }).version).toBe('2026-11-27');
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

  it('PB-072: counts each settled review at its measured cost, not its reservation', () => {
    // The reservation of one review, read from a refusal that sends nothing.
    const probe = transport(rawEnvelope());
    const reserve = errorFrom(() =>
      makeReviewer({ transport: probe, config: { maxTotalCostUsd: 0.000001 } }).reviewSupport(
        request,
      ),
    ).reservedCostUsd;
    expect(probe.calls).toHaveLength(0);
    expect(reserve).toBeGreaterThan(0);
    // Room for 1.5 reservations; each review measures one input and one output token.
    const cheap = transport(rawEnvelope({ usage: { input_tokens: 1, output_tokens: 1 } }));
    const reviewer = makeReviewer({
      transport: cheap,
      config: { maxTotalCostUsd: reserve * 1.5, maxRequests: 10 },
    });
    for (let i = 0; i < 10; i += 1)
      expect(reviewer.reviewSupport(request).outcome).toBe('supports');
    expect(cheap.calls).toHaveLength(10);
    expect(reviewer.spending.estimatedCostUsd).toBeLessThan(reserve);
  });

  it('PB-072: still refuses a review whose reservation does not fit after measured spend', () => {
    const probe = transport(rawEnvelope());
    const reserve = errorFrom(() =>
      makeReviewer({ transport: probe, config: { maxTotalCostUsd: 0.000001 } }).reviewSupport(
        request,
      ),
    ).reservedCostUsd;
    // The default reply measures 1,000 input and 100 output tokens ($0.003).
    const fake = transport(rawEnvelope());
    const reviewer = makeReviewer({
      transport: fake,
      config: { maxTotalCostUsd: reserve + 0.001, maxRequests: 10 },
    });
    reviewer.reviewSupport(request);
    expect(() => reviewer.reviewSupport(request)).toThrow(/configured request\/cost budget/);
    expect(fake.calls).toHaveLength(1);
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
    // The reservation (~0.03 USD) fits the remaining budget, the measured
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
    delayMs = 0,
  ): Promise<void> => {
    const server = spawn(process.execPath, [HELPER, String(status), String(delayMs)], {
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

  // ── PB-051: the bridge reports a fixed category and relays no text ──────
  // A dummy value shaped like a key pasted with a line break in the middle.
  // Node's fetch refuses the header and its own error quotes the value in full.
  const BROKEN_KEY = 'sk-ant-dummy-AAAA1111\nBBBB2222-CANARY';
  const expectNoKey = (text: string): void => {
    expect(text).not.toContain('sk-ant-dummy-AAAA1111');
    expect(text).not.toContain('BBBB2222-CANARY');
  };

  it('reports a fetch failure on a key with a line break as a fixed category, without the key', async () => {
    snapshotProcessEnv();
    process.env['ANTHROPIC_API_KEY'] = BROKEN_KEY;
    await withLoopbackServer(200, async (endpoint) => {
      // The raw bridge, without the reviewer's own key check in front of it:
      // the child's fetch really does fail on the header here.
      const bridge = supportReviewChildBridgeTransport(endpoint);
      let thrown: unknown;
      try {
        bridge({ body: '{}', timeoutMs: 20_000 });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(SupportReviewTransportError);
      const error = thrown as SupportReviewTransportError;
      expect(error.category).toBe('transport-failed');
      expectNoKey(`${error.message}\n${error.stack ?? ''}\n${JSON.stringify(error)}`);

      // Through the reviewer, with the bridge injected so the key check is
      // not what stops it: same fixed category, same fixed message.
      const reviewer = makeReviewer({ transport: bridge });
      const failure = errorFrom(() => reviewer.reviewSupport(request));
      expect(failure).toBeInstanceOf(ClaudeSupportReviewError);
      expect((failure as ClaudeSupportReviewError).supportReviewFailure).toEqual({
        category: 'transport-failed',
        skipped: false,
      });
      expectNoKey(`${failure.message}\n${failure.stack ?? ''}\n${JSON.stringify(failure)}`);
    });
    restoreProcessEnv();
  }, 30_000);

  it('refuses a key with a line break before spawning anything, and never echoes it', async () => {
    snapshotProcessEnv();
    process.env['ANTHROPIC_API_KEY'] = BROKEN_KEY;
    await withLoopbackServer(200, async (endpoint) => {
      const budget = new BudgetController(resolveBudgetLimits({ maxEstimatedCostUsd: 25 }));
      const reviewer = makeReviewer({ config: { endpoint }, budget });
      const error = errorFrom(() => reviewer.reviewSupport(request)) as ClaudeSupportReviewError;
      expect(error.supportReviewFailure).toEqual({
        category: 'credential-malformed',
        skipped: false,
      });
      expect(error.kind).toBe('credential-missing');
      expectNoKey(`${error.message}\n${error.stack ?? ''}\n${JSON.stringify(error)}`);
      // Refused before anything was sent: nothing counted, nothing charged.
      expect(reviewer.spending).toMatchObject({ requests: 0, estimatedCostUsd: 0 });
      expect(budget.snapshot().estimatedCostUsd).toBe(0);
    });
    restoreProcessEnv();
  }, 30_000);

  it('reports a request that outlives its timeout as a timeout', async () => {
    snapshotProcessEnv();
    process.env['ANTHROPIC_API_KEY'] = 'test-only';
    await withLoopbackServer(
      200,
      async (endpoint) => {
        const reviewer = makeReviewer({ config: { endpoint, maxElapsedMs: 1_500 } });
        const error = errorFrom(() => reviewer.reviewSupport(request)) as ClaudeSupportReviewError;
        expect(error.supportReviewFailure.category).toBe('timeout');
        expect(error.message).toMatch(/timed out/);
        expect(reviewer.spending.incomplete).toBe(true);
      },
      20_000,
    );
    restoreProcessEnv();
  }, 30_000);
});

describe('PB-051 hardening: effort, output cap, and tolerant verdict parsing', () => {
  it('sends effort low and the raised output cap, and no thinking field', () => {
    const fake = transport(rawEnvelope());
    makeReviewer({ transport: fake }).reviewSupport(request);
    const body = JSON.parse(fake.calls[0]!.body) as Record<string, unknown>;
    expect(body['output_config']).toEqual({ effort: 'low' });
    expect(body['max_tokens']).toBe(2048);
    expect(body).not.toHaveProperty('thinking');
  });

  it('accepts a 2,048-token cap and refuses a larger one', () => {
    const fake = transport(rawEnvelope());
    makeReviewer({ transport: fake, config: { maxOutputTokens: 2048 } }).reviewSupport(request);
    expect((JSON.parse(fake.calls[0]!.body) as { max_tokens: number }).max_tokens).toBe(2048);
    expect(() => makeReviewer({ config: { maxOutputTokens: 2049 } })).toThrow();
  });

  const VERDICT = { outcome: 'contradicts', rationale: 'the passage says R-2, not R-1.' };
  it.each([
    ['a Markdown json fence', '```json\n' + JSON.stringify(VERDICT) + '\n```'],
    ['a bare Markdown fence', '```\n' + JSON.stringify(VERDICT, null, 2) + '\n```\n'],
    ['a leading sentence', 'Here is my verdict.\n' + JSON.stringify(VERDICT)],
    ['a trailing sentence', JSON.stringify(VERDICT) + '\nThat is my reading of the passage.'],
  ])('reads the verdict out of a reply with %s', (_name, text) => {
    const fake = transport(rawEnvelope({ content: [{ type: 'text', text }] }));
    expect(makeReviewer({ transport: fake }).reviewSupport(request)).toEqual(VERDICT);
  });

  it.each([
    ['no JSON object at all', 'The passage supports the value.'],
    [
      'a fenced object that fails the schema',
      '```json\n{"outcome":"probably","rationale":"x"}\n```',
    ],
    [
      'a fenced object with an extra key',
      '```json\n{"outcome":"supports","rationale":"x","sure":true}\n```',
    ],
    [
      'two objects',
      '{"outcome":"supports","rationale":"x"} {"outcome":"contradicts","rationale":"y"}',
    ],
    [
      'braces around prose before the object',
      'Reading {the passage}: {"outcome":"supports","rationale":"x"}',
    ],
    ['a cut-off object', '{"outcome":"supports","rationale":"the passage'],
  ])('still refuses a reply with %s', (_name, text) => {
    const fake = transport(rawEnvelope({ content: [{ type: 'text', text }] }));
    const error = errorFrom(() =>
      makeReviewer({ transport: fake }).reviewSupport(request),
    ) as ClaudeSupportReviewError;
    expect(error.supportReviewFailure.category).toBe('verdict-invalid');
    expect(error.message).toBe('the review response failed JSON/schema validation; no retry');
  });
});

describe('PB-051 hardening: nullable usage fields', () => {
  it.each([
    ['cache_creation_input_tokens', { cache_creation_input_tokens: null }],
    ['cache_read_input_tokens', { cache_read_input_tokens: null }],
    ['server_tool_use', { server_tool_use: null }],
    [
      'all three',
      { cache_creation_input_tokens: null, cache_read_input_tokens: null, server_tool_use: null },
    ],
  ])('accepts null for %s and counts it as zero', (_name, extra) => {
    const fake = transport(
      rawEnvelope({ usage: { input_tokens: 1000, output_tokens: 100, ...extra } }),
    );
    const reviewer = makeReviewer({ transport: fake });
    expect(reviewer.reviewSupport(request).outcome).toBe('supports');
    expect(reviewer.spending).toMatchObject({
      inputTokens: 1000,
      outputTokens: 100,
      incomplete: false,
    });
    expect(reviewer.spending.estimatedCostUsd).toBeCloseTo((1000 * 2 + 100 * 10) / 1_000_000, 8);
  });

  it('still counts cache tokens when they are numbers', () => {
    const fake = transport(
      rawEnvelope({
        usage: {
          input_tokens: 1000,
          output_tokens: 100,
          cache_creation_input_tokens: 200,
          cache_read_input_tokens: 300,
          server_tool_use: { web_search_requests: 0 },
        },
      }),
    );
    const reviewer = makeReviewer({ transport: fake });
    reviewer.reviewSupport(request);
    expect(reviewer.spending.inputTokens).toBe(1500);
  });
});

describe('PB-051 hardening: a failed call is charged to the shared run budget', () => {
  const sharedBudget = (): BudgetController =>
    new BudgetController(resolveBudgetLimits({ maxEstimatedCostUsd: 25 }));

  it('charges the reservation when the provider reported no usage', () => {
    const budget = sharedBudget();
    const reviewer = makeReviewer({ transport: transport({ error: 'overloaded' }, 529), budget });
    const error = errorFrom(() => reviewer.reviewSupport(request));
    expect(error.reservedCostUsd).toBeGreaterThan(0);
    const totals = budget.snapshot();
    expect(totals.estimatedCostUsd).toBeCloseTo(error.reservedCostUsd, 6);
    expect(totals.inputTokens).toBeGreaterThan(0);
    expect(totals.outputTokens).toBe(2048);
    // The shared controller and the reviewer's own totals now agree.
    expect(totals.estimatedCostUsd).toBeCloseTo(reviewer.spending.estimatedCostUsd, 6);
  });

  it('adds the failed call on top of what the controller already held', () => {
    const budget = sharedBudget();
    const answers = [
      { status: 200, text: JSON.stringify(rawEnvelope()) },
      { status: 529, text: JSON.stringify({ error: 'overloaded' }) },
    ];
    let call = 0;
    const reviewer = makeReviewer({ budget, transport: () => answers[call++]! });
    reviewer.reviewSupport(request);
    const afterSuccess = budget.snapshot().estimatedCostUsd;
    const error = errorFrom(() => reviewer.reviewSupport(request));
    expect(budget.snapshot().estimatedCostUsd).toBeCloseTo(afterSuccess + error.reservedCostUsd, 6);
  });

  it('charges the measured usage when a rejected reply reported one', () => {
    const budget = sharedBudget();
    const reviewer = makeReviewer({
      transport: transport(
        rawEnvelope({
          stop_reason: 'max_tokens',
          usage: { input_tokens: 900, output_tokens: 2048 },
        }),
      ),
      budget,
    });
    const error = errorFrom(() => reviewer.reviewSupport(request)) as ClaudeSupportReviewError;
    expect(error.supportReviewFailure.category).toBe('reply-truncated');
    const totals = budget.snapshot();
    expect(totals.inputTokens).toBe(900);
    expect(totals.outputTokens).toBe(2048);
    expect(totals.estimatedCostUsd).toBeCloseTo((900 * 2 + 2048 * 10) / 1_000_000, 8);
  });

  it('charges nothing for a call refused before anything is sent', () => {
    const budget = sharedBudget();
    const fake = transport(rawEnvelope());
    const reviewer = makeReviewer({ transport: fake, budget, config: { maxInputBytes: 256 } });
    const large: PassageSupportRequest = { ...request, passage: 'x'.repeat(500) };
    expect(() => reviewer.reviewSupport(large)).toThrow(/maxInputBytes/);
    expect(fake.calls).toHaveLength(0);
    expect(budget.snapshot().estimatedCostUsd).toBe(0);
    expect(reviewer.spending.requests).toBe(0);
  });

  it('still reports the original failure when recording into the budget throws', () => {
    const recorded: unknown[] = [];
    const budget = {
      remaining: () => ({ maxTokens: 1e9, maxElapsedMs: 60_000, maxEstimatedCostUsd: 25 }),
      record: (delta: unknown) => {
        recorded.push(delta);
        throw new Error('BUDGET-RECORD-EXPLODED');
      },
    };
    const reviewer = new ClaudeSupportReviewer({
      apiKey: 'test-only',
      config: { model: 'claude-sonnet-5-5' },
      budget,
      transport: transport({ error: 'overloaded' }, 529),
    });
    const error = errorFrom(() => reviewer.reviewSupport(request)) as ClaudeSupportReviewError;
    expect(recorded).toHaveLength(1);
    expect(error.message).toMatch(/overloaded or unavailable \(HTTP 529\)/);
    expect(error.message).not.toContain('BUDGET-RECORD-EXPLODED');
    expect(error.supportReviewFailure.category).toBe('provider-unavailable');
    expect(error.httpStatus).toBe(529);
  });

  it('records a successful call exactly once', () => {
    const recorded: unknown[] = [];
    const budget = {
      remaining: () => ({ maxTokens: 1e9, maxElapsedMs: 60_000, maxEstimatedCostUsd: 25 }),
      record: (delta: unknown) => recorded.push(delta),
    };
    new ClaudeSupportReviewer({
      apiKey: 'test-only',
      config: { model: 'claude-sonnet-5-5' },
      budget,
      transport: transport(rawEnvelope()),
    }).reviewSupport(request);
    expect(recorded).toHaveLength(1);
  });
});

describe('PB-051 hardening: fixed failure categories and the stop rule', () => {
  const categoryOf = (run: () => void): { category: string; skipped: boolean } =>
    (errorFrom(run) as ClaudeSupportReviewError).supportReviewFailure;

  it.each([
    [401, 'credential-rejected'],
    [403, 'credential-rejected'],
    [429, 'rate-limited'],
    [500, 'provider-unavailable'],
    [529, 'provider-unavailable'],
    [404, 'http-error'],
  ])('names HTTP %i as %s', (status, category) => {
    const reviewer = makeReviewer({ transport: transport({ error: 'x' }, status) });
    expect(categoryOf(() => reviewer.reviewSupport(request))).toEqual({ category, skipped: false });
  });

  it.each([
    ['a truncated reply', rawEnvelope({ stop_reason: 'max_tokens' }), 'reply-truncated'],
    ['a refusal', rawEnvelope({ stop_reason: 'refusal' }), 'reply-refused'],
    ['a model mismatch', rawEnvelope({ model: 'claude-haiku-5-5' }), 'reply-invalid'],
    ['a body that is not JSON', '<html>bad gateway</html>', 'reply-invalid'],
    ['a reply without usage', { ...rawEnvelope(), usage: undefined }, 'reply-invalid'],
    ['a reply with no verdict', rawEnvelope({}, { outcome: 'maybe' }), 'verdict-invalid'],
  ])('names %s', (_name, raw, category) => {
    const reviewer = makeReviewer({ transport: transport(raw) });
    expect(categoryOf(() => reviewer.reviewSupport(request))).toEqual({ category, skipped: false });
  });

  it('carries a typed transport failure through with its fixed message', () => {
    const reviewer = makeReviewer({
      transport: () => {
        throw new SupportReviewTransportError('timeout');
      },
    });
    const error = errorFrom(() => reviewer.reviewSupport(request)) as ClaudeSupportReviewError;
    expect(error.supportReviewFailure).toEqual({ category: 'timeout', skipped: false });
    expect(error.message).toBe(
      'the support-review request timed out; no retry; reservation retained',
    );
  });

  it.each([401, 403])('sends no further review calls after HTTP %i', (status) => {
    const budget = new BudgetController(resolveBudgetLimits({ maxEstimatedCostUsd: 25 }));
    const fake = transport({ error: 'denied' }, status);
    const reviewer = makeReviewer({ transport: fake, budget });
    expect(categoryOf(() => reviewer.reviewSupport(request))).toEqual({
      category: 'credential-rejected',
      skipped: false,
    });
    const chargedOnce = budget.snapshot().estimatedCostUsd;
    for (let later = 0; later < 3; later += 1) {
      const error = errorFrom(() => reviewer.reviewSupport(request)) as ClaudeSupportReviewError;
      expect(error.supportReviewFailure).toEqual({
        category: 'credential-rejected',
        skipped: true,
      });
      expect(error.kind).toBe('credential-missing');
      expect(error.message).toMatch(/was not sent: review calls stopped after an earlier failure/);
      expect(error.reservedCostUsd).toBe(0);
    }
    // One request went out; the skipped ones were neither counted nor charged.
    expect(fake.calls).toHaveLength(1);
    expect(reviewer.spending.requests).toBe(1);
    expect(budget.snapshot().estimatedCostUsd).toBe(chargedOnce);
  });

  it('sends no further review calls after a budget refusal', () => {
    const fake = transport(rawEnvelope());
    const reviewer = makeReviewer({ transport: fake, config: { maxRequests: 1 } });
    reviewer.reviewSupport(request);
    expect(categoryOf(() => reviewer.reviewSupport(request))).toEqual({
      category: 'budget-refused',
      skipped: false,
    });
    expect(categoryOf(() => reviewer.reviewSupport(request))).toEqual({
      category: 'budget-refused',
      skipped: true,
    });
    expect(fake.calls).toHaveLength(1);
  });

  it('sends no further review calls once the shared run budget refuses one', () => {
    const budget = new BudgetController(
      resolveBudgetLimits({ maxTokens: 100, maxEstimatedCostUsd: 25 }),
    );
    const fake = transport(rawEnvelope());
    const reviewer = makeReviewer({ transport: fake, budget });
    expect(categoryOf(() => reviewer.reviewSupport(request)).category).toBe('budget-refused');
    expect(categoryOf(() => reviewer.reviewSupport(request)).skipped).toBe(true);
    expect(fake.calls).toHaveLength(0);
  });

  it.each([
    ['HTTP 429', { error: 'x' }, 429],
    ['HTTP 529', { error: 'x' }, 529],
    ['a malformed reply', rawEnvelope({}, { outcome: 'maybe' }), 200],
    ['a truncated reply', rawEnvelope({ stop_reason: 'max_tokens' }), 200],
  ])('keeps sending after %s', (_name, raw, status) => {
    let call = 0;
    const reviewer = makeReviewer({
      // The stop rule, with retrying off: the first call fails outright.
      retry: { maxRetries: 0 },
      transport: () =>
        call++ === 0
          ? { status, text: JSON.stringify(raw) }
          : { status: 200, text: JSON.stringify(rawEnvelope()) },
    });
    expect(() => reviewer.reviewSupport(request)).toThrow(ClaudeSupportReviewError);
    expect(reviewer.reviewSupport(request).outcome).toBe('supports');
    expect(call).toBe(2);
  });

  it('keeps sending after one passage is too large for the input bound', () => {
    const fake = transport(rawEnvelope());
    const reviewer = makeReviewer({ transport: fake, config: { maxInputBytes: 2048 } });
    const large: PassageSupportRequest = { ...request, passage: 'x'.repeat(4000) };
    expect(categoryOf(() => reviewer.reviewSupport(large))).toEqual({
      category: 'input-too-large',
      skipped: false,
    });
    expect(reviewer.reviewSupport(request).outcome).toBe('supports');
    expect(fake.calls).toHaveLength(1);
  });

  it.each([
    ['a line break in the middle', 'sk-ant-dummy-AAAA1111\nBBBB2222-CANARY'],
    ['a carriage return and line break', 'sk-ant-dummy-AAAA1111\r\nBBBB2222-CANARY'],
    ['a space in the middle', 'sk-ant-dummy-AAAA1111 BBBB2222-CANARY'],
    ['a control character', 'sk-ant-dummy-AAAA1111\u0007BBBB2222-CANARY'],
    ['a non-ASCII character', 'sk-ant-dummy-AAAA1111éBBBB2222-CANARY'],
  ])('refuses a key with %s before sending, without echoing any of it', (_name, apiKey) => {
    const fake = transport(rawEnvelope());
    const reviewer = makeReviewer({ transport: fake, apiKey });
    const error = errorFrom(() => reviewer.reviewSupport(request)) as ClaudeSupportReviewError;
    expect(error.supportReviewFailure).toEqual({
      category: 'credential-malformed',
      skipped: false,
    });
    const text = `${error.message}\n${error.stack ?? ''}\n${JSON.stringify(error)}`;
    expect(text).not.toContain('AAAA1111');
    expect(text).not.toContain('BBBB2222');
    expect(fake.calls).toHaveLength(0);
    expect(reviewer.spending.requests).toBe(0);
    // A malformed key cannot start working mid-run: the later calls are skipped.
    expect(categoryOf(() => reviewer.reviewSupport(request)).skipped).toBe(true);
  });

  it('accepts a key whose only blemish is whitespace at its ends, as fetch does', () => {
    const fake = transport(rawEnvelope());
    const reviewer = makeReviewer({ transport: fake, apiKey: ' sk-ant-dummy-clean\r\n' });
    expect(reviewer.reviewSupport(request).outcome).toBe('supports');
  });
});

describe('PB-049 support reviewer: reviewer identity is part of the seam contract', () => {
  it('satisfies the PassageSupportReviewer interface structurally', () => {
    const reviewer = makeReviewer({ transport: transport(rawEnvelope()) });
    expect(reviewer.name).toBe('claude-support-reviewer');
    expect(typeof reviewer.reviewSupport).toBe('function');
    expect(vi.isMockFunction(reviewer.reviewSupport)).toBe(false);
  });
});
