/** PB-049 part A: the model-backed `PassageSupportReviewer` (PB-038 seam).
 *
 * PB-038 poses one semantic-support question per claim — "does the cited
 * passage support THIS catalog field's proposed value?" — to an injected
 * reviewer, and refuses to verify without one. This adapter answers it with
 * Claude, in the PB-045 pattern: one bounded, text-only Messages API call
 * per claim. No tools, no retry, no delegation; the reviewer sees only the
 * passage, the field metadata, and the proposed value — never tools, the
 * filesystem, or the network on its own behalf.
 *
 * The verification service is synchronous, so the default transport bridges
 * one request over `spawnSync` to a child node process that performs the
 * fetch and prints the raw response. The API key reaches the child only
 * through the inherited environment — never argv, never the request body,
 * never an error message. Tests inject a synchronous transport instead and
 * never touch the network; one offline test exercises the child bridge
 * against a loopback server.
 *
 * Budgets (PB-014): before anything is sent the reservation must fit the
 * run budget's remaining cost, tokens, and time, and the per-request timeout
 * is clamped to the remaining time; after the response the measured usage is
 * recorded, with the conservative reservation kept when the provider reported
 * none — unknown usage is never recorded as zero, and a failed call keeps
 * its reservation. The adapter's own caps (maxRequests, per-request and
 * total cost) stay in force beside a run budget.
 *
 * A failed call throws and is NEVER converted into a claim verdict: an
 * infrastructure failure must not silently become `unsupported`, and a
 * truncated or malformed reply must not silently become `insufficient`.
 *
 * The reviewer's `name` and `version` are hashed into the PB-038
 * verification identity (see `claimVerificationId`), so verification
 * records made under this reviewer are reproducible and distinguishable
 * from records made under a deterministic test stub.
 */
import { spawnSync } from 'node:child_process';
import { z } from 'zod';
import { ClaudeRequestError, type ClaudeUsageBudget } from './claude-adapter.js';
import {
  ClaudeModel,
  claudeCostUsd,
  claudeRequestEstimate,
  claudeReservedTokens,
} from './claude-config.js';
import type { FailureMetadata, UsageSnapshot } from './types.js';
import type {
  PassageSupportRequest,
  PassageSupportReview,
  PassageSupportReviewer,
} from '../evidence/verify-claims.js';

/** Identity hashed into every verification record this reviewer touches. */
export const CLAUDE_SUPPORT_REVIEWER_NAME = 'claude-support-reviewer';
export const CLAUDE_SUPPORT_REVIEWER_VERSION = '2026-11-15';

/** Strict bounds for one review call. The defaults mirror the PB-045 runtime. */
export const ClaudeSupportReviewerConfig = z.strictObject({
  model: ClaudeModel,
  maxInputBytes: z.number().int().positive().max(32_768).default(16_384),
  maxOutputTokens: z.number().int().positive().max(1024).default(512),
  maxElapsedMs: z.number().int().positive().max(120_000).default(30_000),
  maxRequestCostUsd: z.number().positive().max(1).default(1),
  maxTotalCostUsd: z.number().positive().max(5).default(5),
  maxRequests: z.number().int().positive().max(100).default(100),
  /** Production default; tests may point this at a loopback server. */
  endpoint: z.string().url().default('https://api.anthropic.com/v1/messages'),
});
export type ClaudeSupportReviewerConfig = z.infer<typeof ClaudeSupportReviewerConfig>;

/** The structured verdict the prompt demands; anything else fails the call. */
const SupportVerdict = z.strictObject({
  outcome: z.enum(['supports', 'contradicts', 'insufficient']),
  rationale: z.string().trim().min(1).max(4096),
});

const TokenCount = z.number().int().nonnegative();
const MessageUsage = z.object({
  input_tokens: TokenCount,
  output_tokens: TokenCount,
  cache_creation_input_tokens: TokenCount.default(0),
  cache_read_input_tokens: TokenCount.default(0),
  server_tool_use: z.record(z.string(), TokenCount).optional(),
});
const Message = z.object({
  id: z.string().min(1),
  type: z.literal('message'),
  role: z.literal('assistant'),
  model: z.string().min(1),
  stop_reason: z.string(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  usage: MessageUsage,
});

/**
 * The synchronous transport a review call goes through. The default spawns
 * the child bridge; tests substitute a fake that returns a canned HTTP
 * response without any network.
 */
export type SupportReviewTransport = (request: {
  /** The exact Messages API request body. */
  body: string;
  /** Hard timeout for the call; the transport must not exceed it. */
  timeoutMs: number;
}) => { status: number; text: string };

/**
 * The child bridge source, run once per review call. It reads the request
 * body from stdin, calls the Messages API, and prints `{status, body}` as
 * JSON on stdout. The API key comes from the inherited environment. Any
 * failure exits nonzero with the reason on stderr, never a response body.
 */
const CHILD_BRIDGE = [
  "import { readFileSync } from 'node:fs';",
  "import process from 'node:process';",
  '// With --eval there is no script-path slot: extra args start at argv[1].',
  'const endpoint = process.argv[1];',
  'const timeoutMs = Number(process.argv[2]);',
  "const apiKey = process.env['ANTHROPIC_API_KEY'] ?? '';",
  "if (!apiKey.trim()) { process.stderr.write('ANTHROPIC_API_KEY is not set'); process.exit(3); }",
  'const payload = readFileSync(0, "utf8");',
  'try {',
  '  const response = await fetch(endpoint, {',
  "    method: 'POST',",
  "    redirect: 'error',",
  '    signal: AbortSignal.timeout(timeoutMs),',
  '    headers: {',
  "      'content-type': 'application/json',",
  "      'anthropic-version': '2026-10-21',",
  "      'x-api-key': apiKey,",
  '    },',
  '    body: payload,',
  '  });',
  '  process.stdout.write(JSON.stringify({ status: response.status, body: await response.text() }));',
  '  // AbortSignal.timeout leaves a pending timer that would keep this process',
  '  // alive for the full window; exit explicitly once the response is written.',
  '  process.exit(0);',
  '} catch (error) {',
  '  process.stderr.write(error instanceof Error ? error.message : String(error));',
  '  process.exit(1);',
  '}',
].join('\n');

/** The fixed reviewer role: judge the passage, answer with JSON only. */
const SYSTEM_PROMPT = [
  'You are a passage-support reviewer for municipal entitlement research.',
  'You receive one catalog field, one verbatim passage quoted from a public record, and one proposed value for that field.',
  'Decide exactly one outcome:',
  '- "supports": the passage itself states enough to establish the proposed value as this field\'s answer.',
  '- "contradicts": the passage states something incompatible with the proposed value.',
  '- "insufficient": the passage does not settle the question either way (too vague, about something else, or answerable only with outside knowledge).',
  'Judge only what the passage says. Do not use outside knowledge or plausibility; a value merely appearing in the passage is not support unless the passage asserts it for this field.',
  'Reply with ONLY a JSON object and no other text:',
  '{"outcome":"supports|contradicts|insufficient","rationale":"<one or two sentences quoting the decisive words>"}',
].join('\n');

/** One review request, rendered as compact JSON so the boundary is unambiguous. */
function buildReviewTask(request: PassageSupportRequest): string {
  return JSON.stringify({
    field: { id: request.fieldId, label: request.fieldLabel, valueKind: request.valueKind },
    question: request.question,
    resolutionStatus: request.resolutionStatus,
    typedValue: request.typedValue,
    passage: request.passage,
    proposedValue: request.proposedValue,
  });
}

/**
 * Classify a failed transport call by what is known about it, without
 * exposing any provider text (shared wording with the PB-045 runtime).
 */
function describeFailure(httpStatus: number | undefined): {
  message: string;
  kind: FailureMetadata['kind'];
} {
  const kept = 'no retry; reservation retained';
  if (httpStatus === 401 || httpStatus === 403) {
    return {
      message: `Claude rejected the API key (HTTP ${httpStatus}); check ANTHROPIC_API_KEY; ${kept}`,
      kind: 'credential-missing',
    };
  }
  if (httpStatus === 429) {
    return {
      message: `Claude rate-limited the review request (HTTP 429); ${kept}`,
      kind: 'harness-unavailable',
    };
  }
  if (httpStatus !== undefined && (httpStatus === 529 || httpStatus >= 500)) {
    return {
      message: `Claude is overloaded or unavailable (HTTP ${httpStatus}); ${kept}`,
      kind: 'harness-unavailable',
    };
  }
  if (httpStatus !== undefined) {
    return {
      message: `Claude returned HTTP ${httpStatus} for the review request; ${kept}`,
      kind: 'subagent-failed',
    };
  }
  return {
    message: `The support-review transport failed before an HTTP status was known; ${kept}`,
    kind: 'subagent-failed',
  };
}

/** The default transport: one child node process per call, payload on stdin. */
const childBridgeTransport =
  (endpoint: string): SupportReviewTransport =>
  (input) => {
    const child = spawnSync(
      process.execPath,
      ['--input-type=module', '--eval', CHILD_BRIDGE, endpoint, String(input.timeoutMs)],
      {
        input: input.body,
        timeout: input.timeoutMs,
        killSignal: 'SIGTERM',
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      },
    );
    if (child.error !== undefined || child.status !== 0 || child.stdout === null) {
      const reason =
        child.stderr?.toString('utf8').trim() ||
        child.error?.message ||
        `exit status ${child.status}`;
      throw new Error(`the support-review child bridge failed: ${reason}`);
    }
    const parsed = z
      .strictObject({ status: z.number().int(), body: z.string() })
      .parse(JSON.parse(child.stdout.toString('utf8')));
    return { status: parsed.status, text: parsed.body };
  };

/**
 * The model-backed support reviewer. One bounded Claude call per claim;
 * budgeted, never retried, and failing loudly rather than producing a
 * fabricated verdict.
 */
export class ClaudeSupportReviewer implements PassageSupportReviewer {
  readonly name = CLAUDE_SUPPORT_REVIEWER_NAME;
  readonly version = CLAUDE_SUPPORT_REVIEWER_VERSION;

  private readonly config: ClaudeSupportReviewerConfig;
  private requests = 0;
  private inputTokens = 0;
  private outputTokens = 0;
  private estimatedCostUsd = 0;
  /** True when a call ended without measured usage and its reservation was counted instead. */
  private underreported = false;

  constructor(
    private readonly options: {
      apiKey: string;
      config: z.input<typeof ClaudeSupportReviewerConfig>;
      /** The PB-014 run budget; the same controller the synthesis runtime reports to. */
      budget?: ClaudeUsageBudget;
      /** Tests MUST inject a fake transport; the default spawns the child bridge. */
      transport?: SupportReviewTransport;
    },
  ) {
    this.config = ClaudeSupportReviewerConfig.parse(options.config);
  }

  /** What this reviewer has spent so far: measured usage, or reservations. */
  get spending(): {
    requests: number;
    inputTokens: number;
    outputTokens: number;
    estimatedCostUsd: number;
    incomplete: boolean;
  } {
    return {
      requests: this.requests,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      estimatedCostUsd: this.estimatedCostUsd,
      incomplete: this.underreported,
    };
  }

  reviewSupport(request: PassageSupportRequest): PassageSupportReview {
    const system = SYSTEM_PROMPT;
    const task = buildReviewTask(request);
    if (Buffer.byteLength(system + task, 'utf8') > this.config.maxInputBytes) {
      // The passage is too large to review within the input bound; refusing is
      // honest, shrinking it silently is not.
      throw new ClaudeRequestError(
        'the supporting passage exceeds the support reviewer maxInputBytes',
        0,
        undefined,
        'budget-exceeded',
      );
    }
    const maxTokens = this.config.maxOutputTokens;
    const reserved = claudeReservedTokens(system, task, maxTokens);
    const reserve = claudeRequestEstimate(this.config.model, system, task, maxTokens);
    if (
      this.requests >= this.config.maxRequests ||
      reserve > this.config.maxRequestCostUsd ||
      this.estimatedCostUsd + reserve > this.config.maxTotalCostUsd
    ) {
      throw new ClaudeRequestError(
        'the support review exceeds the configured request/cost budget',
        reserve,
        undefined,
        'budget-exceeded',
      );
    }
    let elapsedLimit = this.config.maxElapsedMs;
    if (this.options.budget !== undefined) {
      const remaining = this.options.budget.remaining();
      elapsedLimit = Math.min(elapsedLimit, Math.floor(remaining.maxElapsedMs));
      if (
        remaining.maxEstimatedCostUsd < reserve ||
        remaining.maxTokens < reserved.inputTokens + reserved.outputTokens ||
        elapsedLimit <= 0
      ) {
        throw new ClaudeRequestError(
          'the support review exceeds the remaining run budget (PB-014); nothing was sent',
          reserve,
          undefined,
          'budget-exceeded',
        );
      }
    }
    const body = JSON.stringify({
      model: this.config.model,
      max_tokens: maxTokens,
      system,
      messages: [{ role: 'user', content: task }],
      stream: false,
    });

    const settle = (measured: UsageSnapshot | undefined): void => {
      // Measured usage when the provider reported it; the conservative
      // reservation when it did not. Unknown usage is never recorded as zero.
      this.inputTokens += measured?.inputTokens ?? reserved.inputTokens;
      this.outputTokens += measured?.outputTokens ?? reserved.outputTokens;
      this.estimatedCostUsd =
        Math.round((this.estimatedCostUsd + (measured?.estimatedCostUsd ?? reserve)) * 1e6) / 1e6;
      if (measured === undefined) this.underreported = true;
    };
    this.requests += 1;

    const startedAt = Date.now();
    let usage: UsageSnapshot | undefined;
    let httpStatus: number | undefined;
    let settled = false;
    try {
      const transport = this.options.transport ?? childBridgeTransport(this.config.endpoint);
      let response: { status: number; text: string };
      try {
        response = transport({ body, timeoutMs: elapsedLimit });
      } catch (cause) {
        // Our own transport's message: infrastructure reasons only — the child
        // bridge never places a provider body on its stderr.
        throw new Error(`transport:${cause instanceof Error ? cause.message : String(cause)}`, {
          cause,
        });
      }
      httpStatus = response.status;
      if (httpStatus < 200 || httpStatus >= 300) throw new Error('http');
      let raw: unknown;
      try {
        raw = JSON.parse(response.text);
      } catch {
        // Never quote the unparseable text: it is provider output.
        throw new Error('invalid-json');
      }
      // Read usage independently: an invalid content envelope can still incur cost.
      const reported = z.object({ usage: MessageUsage }).safeParse(raw);
      if (reported.success) {
        const measured = reported.data.usage;
        const inputTokens =
          measured.input_tokens +
          measured.cache_creation_input_tokens +
          measured.cache_read_input_tokens;
        usage = {
          inputTokens,
          outputTokens: measured.output_tokens,
          toolCalls: 0,
          elapsedMs: Math.max(0, Date.now() - startedAt),
          // Conservatively cost unexpected cache writes at the input rate.
          estimatedCostUsd: claudeCostUsd(
            this.config.model,
            inputTokens + measured.cache_creation_input_tokens,
            measured.output_tokens,
          ),
        };
      }
      const parsed = Message.safeParse(raw);
      if (!parsed.success) throw new Error('envelope');
      const message = parsed.data;
      if (
        message.model !== this.config.model ||
        message.stop_reason !== 'end_turn' ||
        message.usage.output_tokens > maxTokens ||
        Object.values(message.usage.server_tool_use ?? {}).some((count) => count !== 0) ||
        message.content.some(
          (block) => !['text', 'thinking', 'redacted_thinking'].includes(block.type),
        )
      ) {
        throw new Error('incomplete-or-unexpected');
      }
      const finalText = message.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text ?? '')
        .join('');
      if (!finalText.trim() || usage === undefined) throw new Error('output');
      let verdict: z.infer<typeof SupportVerdict>;
      try {
        verdict = SupportVerdict.parse(JSON.parse(finalText));
      } catch {
        throw new ClaudeRequestError(
          'the review response failed JSON/schema validation; no retry',
          reserve,
          usage,
          'subagent-failed',
        );
      }
      settle(usage);
      settled = true;
      this.recordInBudget(usage, reserve, reserved, startedAt);
      return { outcome: verdict.outcome, rationale: verdict.rationale };
    } catch (cause) {
      if (!settled) settle(undefined);
      if (cause instanceof ClaudeRequestError) throw cause;
      const name = cause instanceof Error ? cause.message : String(cause);
      if (name === 'http') {
        const described = describeFailure(httpStatus);
        throw new ClaudeRequestError(described.message, reserve, usage, described.kind, httpStatus);
      }
      if (name.startsWith('transport:')) {
        throw new ClaudeRequestError(
          name.slice('transport:'.length),
          reserve,
          usage,
          'subagent-failed',
        );
      }
      // The remaining failures are content problems; the category is named,
      // the provider text is not quoted.
      const category =
        name === 'invalid-json'
          ? 'the review response was not valid JSON'
          : name === 'envelope'
            ? 'the review response had an invalid content envelope'
            : 'the review response was incomplete or unexpected';
      throw new ClaudeRequestError(`${category}; no retry`, reserve, usage, 'subagent-failed');
    }
  }

  /** Record measured usage into the run budget, or keep the reservation. */
  private recordInBudget(
    usage: UsageSnapshot,
    reserve: number,
    reserved: { inputTokens: number; outputTokens: number },
    startedAt: number,
  ): void {
    const budget = this.options.budget;
    if (budget === undefined) return;
    const delta =
      usage !== undefined
        ? {
            inputTokens: usage.inputTokens ?? reserved.inputTokens,
            outputTokens: usage.outputTokens ?? reserved.outputTokens,
            toolCalls: 0,
            elapsedMs: usage.elapsedMs,
            estimatedCostUsd: usage.estimatedCostUsd ?? reserve,
          }
        : {
            inputTokens: reserved.inputTokens,
            outputTokens: reserved.outputTokens,
            toolCalls: 0,
            elapsedMs: Math.max(0, Date.now() - startedAt),
            estimatedCostUsd: reserve,
          };
    try {
      budget.record(delta);
    } catch (cause) {
      throw new ClaudeRequestError(
        `the support review crossed the run budget (PB-014) after a valid response: ${
          cause instanceof Error ? cause.message : String(cause)
        }; no retry`,
        reserve,
        usage,
        'budget-exceeded',
      );
    }
  }
}
