/** PB-049 part A: the model-backed `PassageSupportReviewer` (PB-038 seam).
 *
 * PB-038 poses one semantic-support question per claim — "does the cited
 * passage support THIS catalog field's proposed value?" — to an injected
 * reviewer, and refuses to verify without one. This adapter answers it with
 * Claude, in the PB-045 pattern: one bounded, text-only Messages API call
 * per claim. No tools, no delegation; the reviewer sees only the
 * passage, the field metadata, and the proposed value — never tools, the
 * filesystem, or the network on its own behalf.
 *
 * The verification service is synchronous, so the default transport bridges
 * one request over `spawnSync` to a child node process that performs the
 * fetch and prints the raw response. The API key reaches the child only
 * through the inherited environment — never argv, never the request body,
 * never an error message. The child reports a failure as an exit code and
 * nothing else (PB-051): its stderr is not collected, and the parent maps
 * the code to a fixed category with a fixed message, so no header value or
 * provider text can travel back. Tests inject a synchronous transport
 * instead and never touch the network; offline tests exercise the child
 * bridge against a loopback server.
 *
 * Retries (claude-retry.ts): a 429, 529, or other 5xx is re-sent, at most
 * twice, after the provider's `retry-after` (capped at 20 s) or a 1 s / 2 s
 * backoff, and only while the wait and another attempt fit the call's
 * timeout. The attempts are one call under one reservation (a refused
 * attempt carries no usage and is not billed). A timeout, a transport
 * failure, or an unusable reply is never retried.
 *
 * Budgets (PB-014): before anything is sent the reservation must fit the
 * run budget's remaining cost, tokens, and time, and the per-request timeout
 * is clamped to the remaining time; after the call the run budget is charged
 * whether it succeeded or failed — the measured usage when the provider
 * reported one, the conservative reservation when it did not. Unknown usage
 * is never recorded as zero. A call refused before anything is sent charges
 * nothing. The adapter's own caps (maxRequests, per-request and total cost)
 * stay in force beside a run budget.
 *
 * A failed call throws and is NEVER converted into a claim verdict: an
 * infrastructure failure must not silently become `unsupported`, and a
 * truncated or malformed reply must not silently become `insufficient`.
 * Every failure is a `ClaudeSupportReviewError` naming one fixed category
 * (PB-051); PB-038 reads that category to leave the one claim unverifiable
 * and go on. After a credential failure or a budget refusal the reviewer
 * sends nothing further: later calls fail at once, marked as skipped.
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
import {
  DEFAULT_RETRY_POLICY,
  nextRetryWait,
  retriedNote,
  sleepSync,
  type RetryPolicy,
} from './claude-retry.js';
import type {
  PassageSupportRequest,
  PassageSupportReview,
  PassageSupportReviewer,
} from '../evidence/verify-claims.js';

/** Identity hashed into every verification record this reviewer touches. */
export const CLAUDE_SUPPORT_REVIEWER_NAME = 'claude-support-reviewer';
/** PB-057 (2026-11-27): the claim is sent as `claimedValue`, never as a null `typedValue`. */
export const CLAUDE_SUPPORT_REVIEWER_VERSION = '2026-11-27';

/** Strict bounds for one review call. The defaults mirror the PB-045 runtime. */
export const ClaudeSupportReviewerConfig = z.strictObject({
  model: ClaudeModel,
  maxInputBytes: z.number().int().positive().max(32_768).default(16_384),
  /** Thinking tokens count against this cap, so it leaves room beside the short verdict. */
  maxOutputTokens: z.number().int().positive().max(2048).default(2048),
  maxElapsedMs: z.number().int().positive().max(120_000).default(30_000),
  maxRequestCostUsd: z.number().positive().max(1).default(1),
  maxTotalCostUsd: z.number().positive().max(5).default(5),
  maxRequests: z.number().int().positive().max(160).default(100),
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
/**
 * The Messages API documents the two cache counts and `server_tool_use` as
 * nullable; `null` and a missing field both mean zero here.
 */
const MessageUsage = z.object({
  input_tokens: TokenCount,
  output_tokens: TokenCount,
  cache_creation_input_tokens: TokenCount.nullish(),
  cache_read_input_tokens: TokenCount.nullish(),
  server_tool_use: z.record(z.string(), TokenCount).nullish(),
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
 * Why a review call produced no verdict (PB-051). The set is fixed: a
 * category, never free text, is what reaches a verification record.
 */
export const SUPPORT_REVIEW_FAILURE_CATEGORIES = [
  'credential-rejected',
  'credential-missing',
  'credential-malformed',
  'budget-refused',
  'budget-crossed',
  'input-too-large',
  'rate-limited',
  'provider-unavailable',
  'http-error',
  'timeout',
  'transport-failed',
  'bridge-failed',
  'reply-truncated',
  'reply-refused',
  'reply-invalid',
  'verdict-invalid',
] as const;
export type SupportReviewFailureCategory = (typeof SUPPORT_REVIEW_FAILURE_CATEGORIES)[number];

/**
 * Failures no later call in the same run can get past: once one happens the
 * reviewer sends nothing more. Everything else (429, 5xx, a timeout, a bad
 * reply, one oversized passage) is specific to its call, so later calls go on.
 */
const STOPS_FURTHER_REVIEWS: ReadonlySet<SupportReviewFailureCategory> = new Set([
  'credential-rejected',
  'credential-missing',
  'credential-malformed',
  'budget-refused',
  'budget-crossed',
]);

/**
 * Every failure of `reviewSupport`. It stays a `ClaudeRequestError`, and
 * adds the `supportReviewFailure` field PB-038 looks for: with it, the
 * failure costs one claim its review instead of the task its record.
 */
export class ClaudeSupportReviewError extends ClaudeRequestError {
  readonly supportReviewFailure: {
    category: SupportReviewFailureCategory;
    /** True when nothing was sent because an earlier failure stopped the reviewer. */
    skipped: boolean;
  };

  constructor(
    category: SupportReviewFailureCategory,
    message: string,
    details: {
      reservedCostUsd: number;
      usage?: UsageSnapshot | undefined;
      kind: FailureMetadata['kind'];
      httpStatus?: number | undefined;
      skipped?: boolean;
    },
  ) {
    super(message, details.reservedCostUsd, details.usage, details.kind, details.httpStatus);
    this.name = 'ClaudeSupportReviewError';
    this.supportReviewFailure = { category, skipped: details.skipped ?? false };
  }
}

/** The fixed ways a transport can fail before an HTTP status is known. */
const TRANSPORT_FAILURES = {
  'credential-missing':
    'ANTHROPIC_API_KEY is not set in the support-review environment; nothing was sent',
  timeout: 'the support-review request timed out; no retry; reservation retained',
  'transport-failed':
    'the support-review request could not be completed (a network failure, or a request the HTTP client refused to send); no retry; reservation retained',
  'bridge-failed':
    'the support-review child bridge did not return a usable response; no retry; reservation retained',
} as const satisfies Partial<Record<SupportReviewFailureCategory, string>>;
export type SupportReviewTransportFailure = keyof typeof TRANSPORT_FAILURES;

/**
 * How a transport reports a failure: a category from the fixed set, with
 * the fixed message that goes with it. The child bridge throws nothing else.
 */
export class SupportReviewTransportError extends Error {
  constructor(readonly category: SupportReviewTransportFailure) {
    super(TRANSPORT_FAILURES[category]);
    this.name = 'SupportReviewTransportError';
  }
}

/**
 * The synchronous transport a review call goes through. The default spawns
 * the child bridge; tests substitute a fake that returns a canned HTTP
 * response without any network. A transport reports failure by throwing a
 * `SupportReviewTransportError`.
 */
export type SupportReviewTransport = (request: {
  /** The exact Messages API request body. */
  body: string;
  /** Hard timeout for the call; the transport must not exceed it. */
  timeoutMs: number;
}) => {
  status: number;
  text: string;
  /** The provider's `retry-after` header, when it sent one. */
  retryAfter?: string | null;
};

/** The child's exit codes, clear of the codes node itself exits with. */
const CHILD_EXIT_NO_KEY = 64;
const CHILD_EXIT_TIMEOUT = 65;
const CHILD_EXIT_REQUEST_FAILED = 66;

/**
 * The child bridge source, run once per review call. It reads the request
 * body from stdin, calls the Messages API, and prints `{status, body}` as
 * JSON on stdout. The API key comes from the inherited environment. A
 * failure is reported by exit code alone: the child writes no error text
 * anywhere, because fetch's own message can quote a request header.
 */
const CHILD_BRIDGE = [
  "import { readFileSync } from 'node:fs';",
  "import process from 'node:process';",
  '// With --eval there is no script-path slot: extra args start at argv[1].',
  'const endpoint = process.argv[1];',
  'const timeoutMs = Number(process.argv[2]);',
  "const apiKey = process.env['ANTHROPIC_API_KEY'] ?? '';",
  `if (!apiKey.trim()) process.exit(${CHILD_EXIT_NO_KEY});`,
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
  '  const result = JSON.stringify({',
  '    status: response.status,',
  "    retryAfter: response.headers.get('retry-after'),",
  '    body: await response.text(),',
  '  });',
  '  // AbortSignal.timeout leaves a pending timer that would keep this process',
  '  // alive for the full window; exit explicitly once the response is flushed.',
  '  process.stdout.write(result, () => process.exit(0));',
  '} catch (error) {',
  '  // The category only. The message is never written: it can quote the key.',
  "  const name = typeof error === 'object' && error !== null ? error.name : '';",
  `  process.exit(name === 'TimeoutError' || name === 'AbortError' ? ${CHILD_EXIT_TIMEOUT} : ${CHILD_EXIT_REQUEST_FAILED});`,
  '}',
].join('\n');

/** The fixed reviewer role: judge the passage, answer with JSON only. */
const SYSTEM_PROMPT = [
  'You are a passage-support reviewer for municipal entitlement research.',
  'You receive one catalog field, one verbatim passage quoted from a public record, and one claimed value for that field.',
  'Decide exactly one outcome:',
  '- "supports": the passage itself states enough to establish the claimed value as this field\'s answer.',
  '- "contradicts": the passage states something incompatible with the claimed value.',
  '- "insufficient": the passage does not settle the question either way (too vague, about something else, or answerable only with outside knowledge).',
  'claimedValue is the value claimed for this field; it is never null. Decide whether the passage establishes claimedValue as the answer.',
  '- When claimedValue.form is "typed", code typed claimedValue.value (of kind claimedValue.kind) from proposedValue, the stored text it was read from (for a quotation, the whole quoted passage).',
  '- When claimedValue.form is "as-proposed", claimedValue.value is proposedValue itself, exactly as stored.',
  'Judge only what the passage says. Do not use outside knowledge or plausibility; a value merely appearing in the passage is not support unless the passage asserts it for this field.',
  'Reply with ONLY a JSON object and no other text:',
  '{"outcome":"supports|contradicts|insufficient","rationale":"<one or two sentences quoting the decisive words>"}',
].join('\n');

/**
 * One review request, rendered as compact JSON so the boundary is
 * unambiguous. PB-057: the claim is always stated as `claimedValue`, never
 * as a null the reviewer could read as "nothing is claimed".
 */
function buildReviewTask(request: PassageSupportRequest): string {
  return JSON.stringify({
    field: { id: request.fieldId, label: request.fieldLabel, valueKind: request.valueKind },
    question: request.question,
    resolutionStatus: request.resolutionStatus,
    claimedValue:
      request.typedValue === null
        ? { form: 'as-proposed', value: request.proposedValue }
        : { form: 'typed', kind: request.typedValue.kind, value: request.typedValue.value },
    passage: request.passage,
    proposedValue: request.proposedValue,
  });
}

/**
 * Classify a failed transport call by what is known about it, without
 * exposing any provider text (shared wording with the PB-045 runtime).
 */
function describeFailure(
  httpStatus: number,
  retries: number,
): {
  category: SupportReviewFailureCategory;
  message: string;
  kind: FailureMetadata['kind'];
} {
  const kept = retriedNote(retries);
  if (httpStatus === 401 || httpStatus === 403) {
    return {
      category: 'credential-rejected',
      message: `Claude rejected the API key (HTTP ${httpStatus}); check ANTHROPIC_API_KEY; ${kept}`,
      kind: 'credential-missing',
    };
  }
  if (httpStatus === 429) {
    return {
      category: 'rate-limited',
      message: `Claude rate-limited the review request (HTTP 429); ${kept}`,
      kind: 'harness-unavailable',
    };
  }
  if (httpStatus === 529 || httpStatus >= 500) {
    return {
      category: 'provider-unavailable',
      message: `Claude is overloaded or unavailable (HTTP ${httpStatus}); ${kept}`,
      kind: 'harness-unavailable',
    };
  }
  return {
    category: 'http-error',
    message: `Claude returned HTTP ${httpStatus} for the review request; ${kept}`,
    kind: 'subagent-failed',
  };
}

/** One failed call, on its way to becoming a `ClaudeSupportReviewError`. */
class ReviewFailure {
  constructor(
    readonly category: SupportReviewFailureCategory,
    readonly message: string,
    readonly kind: FailureMetadata['kind'] = 'subagent-failed',
    readonly httpStatus?: number,
  ) {}
}

/**
 * The verdict inside a reply. The prompt asks for a bare JSON object, but a
 * reply that wraps it in a Markdown fence or leads with a sentence is still
 * a paid, usable answer: the text from the first `{` to the last `}` must
 * parse and pass the strict verdict schema. Anything else is no verdict.
 */
function parseVerdict(text: string): z.infer<typeof SupportVerdict> | undefined {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end < start) return undefined;
  try {
    const verdict = SupportVerdict.safeParse(JSON.parse(text.slice(start, end + 1)));
    return verdict.success ? verdict.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * True for a key that cannot be sent as one header line: anything but
 * printable ASCII once the edge whitespace fetch itself strips is set aside.
 * An empty key is not this function's business.
 */
function isMalformedKey(key: string): boolean {
  const core = key.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, '');
  return /[^\x21-\x7e]/.test(core);
}

/**
 * The default transport: one child node process per call, payload on stdin.
 * Exported so a test can drive the bridge itself. Every failure it throws is
 * a `SupportReviewTransportError`, built from the exit code or the spawn
 * error's code and never from text the child or the OS produced.
 */
export const supportReviewChildBridgeTransport =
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
        // The child's stderr is discarded, not read: nothing it prints is relayed.
        stdio: ['pipe', 'pipe', 'ignore'],
      },
    );
    if (child.error !== undefined) {
      const code = (child.error as NodeJS.ErrnoException).code;
      throw new SupportReviewTransportError(code === 'ETIMEDOUT' ? 'timeout' : 'bridge-failed');
    }
    if (child.status !== 0 || child.stdout === null) {
      throw new SupportReviewTransportError(
        child.status === CHILD_EXIT_NO_KEY
          ? 'credential-missing'
          : child.status === CHILD_EXIT_TIMEOUT
            ? 'timeout'
            : child.status === CHILD_EXIT_REQUEST_FAILED
              ? 'transport-failed'
              : 'bridge-failed',
      );
    }
    try {
      const parsed = z
        .strictObject({
          status: z.number().int(),
          retryAfter: z.string().max(256).nullable().optional(),
          body: z.string(),
        })
        .parse(JSON.parse(child.stdout.toString('utf8')));
      return { status: parsed.status, text: parsed.body, retryAfter: parsed.retryAfter ?? null };
    } catch {
      // A parse error can quote the text it choked on, which is provider output.
      throw new SupportReviewTransportError('bridge-failed');
    }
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
  /** Set by the first failure no later call can get past; from then on nothing is sent. */
  private stopped:
    { category: SupportReviewFailureCategory; kind: FailureMetadata['kind'] } | undefined;

  constructor(
    private readonly options: {
      apiKey: string;
      config: z.input<typeof ClaudeSupportReviewerConfig>;
      /** The PB-014 run budget; the same controller the synthesis runtime reports to. */
      budget?: ClaudeUsageBudget;
      /** Tests MUST inject a fake transport; the default spawns the child bridge. */
      transport?: SupportReviewTransport;
      /** The transient-failure retry (claude-retry.ts); tests shorten it. */
      retry?: Partial<RetryPolicy> & {
        /** Tests only: replaces the real (blocking) wait. */
        sleep?: (ms: number) => void;
      };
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
    if (this.stopped !== undefined) {
      // An earlier call hit a failure no later call can get past. Nothing is
      // sent, counted, or charged; the claim is reported as skipped.
      throw new ClaudeSupportReviewError(
        this.stopped.category,
        `the support review was not sent: review calls stopped after an earlier failure (${this.stopped.category}); nothing was charged`,
        { reservedCostUsd: 0, kind: this.stopped.kind, skipped: true },
      );
    }
    // The key the request would carry: the child bridge reads the inherited
    // environment. A key that is not one clean header line is refused here,
    // before anything is spawned, and is never echoed.
    const keys = [
      this.options.apiKey,
      ...(this.options.transport === undefined ? [process.env['ANTHROPIC_API_KEY'] ?? ''] : []),
    ];
    if (keys.some(isMalformedKey)) {
      throw this.refuse(
        'credential-malformed',
        'ANTHROPIC_API_KEY contains whitespace, control, or non-ASCII characters; nothing was sent',
        'credential-missing',
        0,
      );
    }
    const system = SYSTEM_PROMPT;
    const task = buildReviewTask(request);
    if (Buffer.byteLength(system + task, 'utf8') > this.config.maxInputBytes) {
      // The passage is too large to review within the input bound; refusing is
      // honest, shrinking it silently is not.
      throw this.refuse(
        'input-too-large',
        'the supporting passage exceeds the support reviewer maxInputBytes',
        'budget-exceeded',
        0,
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
      throw this.refuse(
        'budget-refused',
        'the support review exceeds the configured request/cost budget',
        'budget-exceeded',
        reserve,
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
        throw this.refuse(
          'budget-refused',
          'the support review exceeds the remaining run budget (PB-014); nothing was sent',
          'budget-exceeded',
          reserve,
        );
      }
    }
    const body = JSON.stringify({
      model: this.config.model,
      max_tokens: maxTokens,
      // A one-passage judgment needs little deliberation. Without this the
      // model thinks at its default effort, and thinking counts against
      // max_tokens. No `thinking` field is sent.
      output_config: { effort: 'low' },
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
    let settled = false;
    let chargedToBudget = false;
    let retries = 0;
    try {
      const transport =
        this.options.transport ?? supportReviewChildBridgeTransport(this.config.endpoint);
      let response: ReturnType<SupportReviewTransport>;
      try {
        // A transient refusal is re-sent under this one reservation, each
        // attempt with what is left of the call's timeout.
        const deadlineAt = startedAt + elapsedLimit;
        const policy: RetryPolicy = { ...DEFAULT_RETRY_POLICY, ...this.options.retry };
        for (;;) {
          response = transport({
            body,
            timeoutMs: Math.max(1, deadlineAt - Date.now()),
          });
          const wait =
            response.status >= 200 && response.status < 300
              ? null
              : nextRetryWait({
                  status: response.status,
                  retryAfter: response.retryAfter,
                  retries,
                  deadlineAt,
                  policy,
                });
          if (wait === null) break;
          (this.options.retry?.sleep ?? sleepSync)(wait);
          retries += 1;
        }
      } catch (cause) {
        if (cause instanceof SupportReviewTransportError) {
          throw new ReviewFailure(
            cause.category,
            cause.message,
            cause.category === 'credential-missing' ? 'credential-missing' : 'subagent-failed',
          );
        }
        // Only an injected transport can land here: the child bridge throws the
        // typed error above and nothing else. The message is the injector's own.
        throw new ReviewFailure(
          'transport-failed',
          cause instanceof Error ? cause.message : String(cause),
        );
      }
      const httpStatus = response.status;
      if (httpStatus < 200 || httpStatus >= 300) {
        const described = describeFailure(httpStatus, retries);
        throw new ReviewFailure(described.category, described.message, described.kind, httpStatus);
      }
      let raw: unknown;
      try {
        raw = JSON.parse(response.text);
      } catch {
        // Never quote the unparseable text: it is provider output.
        throw new ReviewFailure(
          'reply-invalid',
          'the review response was not valid JSON; no retry',
        );
      }
      // Read usage independently: an invalid content envelope can still incur cost.
      const reported = z.object({ usage: MessageUsage }).safeParse(raw);
      if (reported.success) {
        const measured = reported.data.usage;
        const cacheWrites = measured.cache_creation_input_tokens ?? 0;
        const inputTokens =
          measured.input_tokens + cacheWrites + (measured.cache_read_input_tokens ?? 0);
        usage = {
          inputTokens,
          outputTokens: measured.output_tokens,
          toolCalls: 0,
          elapsedMs: Math.max(0, Date.now() - startedAt),
          // Conservatively cost unexpected cache writes at the input rate.
          estimatedCostUsd: claudeCostUsd(
            this.config.model,
            inputTokens + cacheWrites,
            measured.output_tokens,
          ),
        };
      }
      const parsed = Message.safeParse(raw);
      if (!parsed.success) {
        throw new ReviewFailure(
          'reply-invalid',
          'the review response had an invalid content envelope; no retry',
        );
      }
      const message = parsed.data;
      if (message.stop_reason === 'max_tokens') {
        throw new ReviewFailure(
          'reply-truncated',
          'the review response was cut off at max_tokens before a verdict; no retry',
        );
      }
      if (message.stop_reason === 'refusal') {
        throw new ReviewFailure(
          'reply-refused',
          'the model declined the review request (stop_reason refusal); no retry',
        );
      }
      const finalText = message.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text ?? '')
        .join('');
      if (
        message.model !== this.config.model ||
        message.stop_reason !== 'end_turn' ||
        message.usage.output_tokens > maxTokens ||
        Object.values(message.usage.server_tool_use ?? {}).some((count) => count !== 0) ||
        message.content.some(
          (block) => !['text', 'thinking', 'redacted_thinking'].includes(block.type),
        ) ||
        !finalText.trim() ||
        usage === undefined
      ) {
        throw new ReviewFailure(
          'reply-invalid',
          'the review response was incomplete or unexpected; no retry',
        );
      }
      const verdict = parseVerdict(finalText);
      if (verdict === undefined) {
        throw new ReviewFailure(
          'verdict-invalid',
          'the review response failed JSON/schema validation; no retry',
        );
      }
      settle(usage);
      settled = true;
      chargedToBudget = true;
      const crossed = this.recordInBudget(usage, reserve, reserved, startedAt);
      if (crossed !== undefined) {
        throw new ReviewFailure(
          'budget-crossed',
          `the support review crossed the run budget (PB-014) after a valid response: ${crossed.message}; no retry`,
          'budget-exceeded',
        );
      }
      return { outcome: verdict.outcome, rationale: verdict.rationale };
    } catch (cause) {
      if (!settled) settle(undefined);
      // A failed call is charged to the run budget too, so the run has one
      // ceiling and not two. If the budget objects to the charge, the failure
      // that brought us here is still the one reported.
      if (!chargedToBudget) this.recordInBudget(usage, reserve, reserved, startedAt);
      const failure =
        cause instanceof ReviewFailure
          ? cause
          : new ReviewFailure(
              'reply-invalid',
              'the review response was incomplete or unexpected; no retry',
            );
      if (STOPS_FURTHER_REVIEWS.has(failure.category)) {
        this.stopped = { category: failure.category, kind: failure.kind };
      }
      throw new ClaudeSupportReviewError(failure.category, failure.message, {
        reservedCostUsd: reserve,
        usage,
        kind: failure.kind,
        httpStatus: failure.httpStatus,
      });
    }
  }

  /** A call refused before anything was sent: nothing is counted or charged. */
  private refuse(
    category: SupportReviewFailureCategory,
    message: string,
    kind: FailureMetadata['kind'],
    reservedCostUsd: number,
  ): ClaudeSupportReviewError {
    if (STOPS_FURTHER_REVIEWS.has(category)) this.stopped = { category, kind };
    return new ClaudeSupportReviewError(category, message, { reservedCostUsd, kind });
  }

  /**
   * Charge one call to the run budget: its measured usage, or the
   * reservation when the provider reported none. Returns the budget's
   * objection instead of throwing it, so the caller decides what surfaces.
   */
  private recordInBudget(
    usage: UsageSnapshot | undefined,
    reserve: number,
    reserved: { inputTokens: number; outputTokens: number },
    startedAt: number,
  ): Error | undefined {
    const budget = this.options.budget;
    if (budget === undefined) return undefined;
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
      return undefined;
    } catch (cause) {
      return cause instanceof Error ? cause : new Error(String(cause));
    }
  }
}
