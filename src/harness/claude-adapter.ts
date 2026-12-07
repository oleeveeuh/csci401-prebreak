/** PB-045 (formerly PB-038): one text-only Messages API turn behind HarnessRuntime;
 * PB-062: the bounded tool-use loop for Claude. Two launch paths on one adapter:
 *
 * - Empty `toolAllowlist` (synthesis, review, the audit judge): exactly one
 *   text call as before — no `tools` in the request body, only `end_turn`
 *   replies accepted. Nothing about this path changed.
 * - Nonempty `toolAllowlist`: a conversation under enforced limits. Tools are
 *   advertised from the registered typed tools narrowed by the launch
 *   allowlist; a reply asking for a tool is answered from those tools, with
 *   the role policy AND the launch allowlist re-checked before every call (a
 *   denied call is recorded and returns an error tool result, never runs);
 *   and the loop continues until `end_turn` or a limit stops it. The
 *   per-launch bounds (maxRequests, maxToolCalls, maxTotalTokens,
 *   maxTotalCostUsd, maxElapsedMs) are required on this path. Every turn is
 *   reserved against the run budget over the whole conversation so far, and
 *   its measured usage is recorded afterwards; the budget's totals are the
 *   sum of the turns.
 *
 * The input cap (`maxInputBytes`) applies to every turn of the conversation —
 * system prompt, tool definitions, and the full message history — and an
 * overflowing conversation is refused, never truncated.
 *
 * No SDK retry loop, web search, filesystem access, or subprocess. Provider
 * errors are classified by HTTP status without exposing the body: 401/403 is
 * a rejected credential, 429 a rate limit, 5xx/529 overload. A 429, 529, or
 * other 5xx is retried inside the same turn request, at most twice, after
 * the provider's `retry-after` (capped at 20 s) or a 1 s / 2 s backoff, and
 * only while the wait and another attempt fit the request's deadline (its
 * timeout, clamped to the launch's and the run's remaining time); see
 * claude-retry.ts. The attempts share the request's one reservation and
 * count as one request: a refused attempt carries no usage and is not
 * billed. Nothing else is retried (a timeout or network failure may have
 * been billed), and when the last attempt fails the reservation is kept.
 *
 * Run budget (PB-014): when the caller passes a `budget`, every request is
 * checked against the budget's remaining cost and tokens before anything is
 * sent (the per-request timeout is clamped to the remaining elapsed budget),
 * and the request's usage is recorded afterwards: the provider's measured
 * usage when it reported one, otherwise the conservative reservation. Unknown
 * usage is never recorded as zero. The adapter's own caps (maxRequests,
 * maxRequestCostUsd, maxTotalCostUsd) stay in force beside the run budget.
 */
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { PrebreakToolRegistry, RuntimePermissionController } from './deepseek-adapter.js';
import {
  ClaudeConfig,
  claudeConfigFromEnv,
  claudeCostUsd,
  claudeRequestEstimate,
  claudeReservedTokens,
} from './claude-config.js';
import type { ClaudeModel } from './claude-config.js';
import {
  DEFAULT_RETRY_POLICY,
  nextRetryWait,
  retriedNote,
  sleepUnlessAborted,
  type RetryPolicy,
} from './claude-retry.js';
import {
  DelegationError,
  HarnessRuntimeError,
  ModelFacingToolError,
  RunBudgetRefusal,
  PermissionDeniedError,
  type DenialReason,
  type FailureMetadata,
  type HarnessRuntime,
  type HarnessRunResult,
  type RuntimePermissionConfig,
  type SubagentRequest,
  type SubagentResult,
  type SubagentLimits,
  type ToolMutabilityClass,
  type TypedTool,
  type UsageSnapshot,
} from './types.js';

/** Dollar amounts kept to nine decimals, so repeated sums do not drift. */
const roundUsd = (value: number): number => Math.round(value * 1e9) / 1e9;

/**
 * The run-level budget the adapter reports to. PB-014's BudgetController
 * satisfies this structurally; the adapter does not import orchestration code.
 */
export interface ClaudeUsageBudget {
  remaining(): { maxTokens: number; maxElapsedMs: number; maxEstimatedCostUsd: number };
  record(delta: {
    inputTokens: number;
    outputTokens: number;
    toolCalls: number;
    elapsedMs: number;
    estimatedCostUsd: number;
  }): unknown;
}

const TokenCount = z.number().int().nonnegative();
// The API documents the cache counts and server_tool_use as nullable; null means none.
const MessageUsage = z.object({
  input_tokens: TokenCount,
  output_tokens: TokenCount,
  cache_creation_input_tokens: TokenCount.nullish().transform((count) => count ?? 0),
  cache_read_input_tokens: TokenCount.nullish().transform((count) => count ?? 0),
  server_tool_use: z.record(z.string(), TokenCount).nullish(),
});
// Content blocks carry their tool-use identity so a tool loop can answer a
// reply as sent; text-only replies never populate the extra fields.
const ContentBlock = z.object({
  type: z.string(),
  text: z.string().optional(),
  id: z.string().optional(),
  name: z.string().optional(),
  input: z.unknown().optional(),
});
const Message = z.object({
  id: z.string().min(1),
  type: z.literal('message'),
  role: z.literal('assistant'),
  model: z.string().min(1),
  stop_reason: z.string(),
  content: z.array(ContentBlock),
  usage: MessageUsage,
});
/** One model-requested tool call, as validated before permission is checked. */
const ToolUseBlock = z.object({
  type: z.literal('tool_use'),
  id: z.string().min(1),
  name: z.string().min(1),
  input: z.unknown(),
});

/** The `tools` entries sent to the Messages API (PB-062). */
export interface ClaudeToolDefinition {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

/**
 * The JSON Schema form of a registered typed tool's input, for the Messages
 * API `tools` array. Sorted by name, so the same registry produces the same
 * request bytes (and the same reservation hash) every time. Built before
 * anything is sent: a tool whose schema has no JSON Schema form fails the
 * launch rather than mid-conversation.
 */
export function claudeToolDefinitions(tools: readonly TypedTool[]): ClaudeToolDefinition[] {
  return [...tools]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((tool) => {
      let schema: unknown;
      try {
        schema = tool.inputSchema.toJSONSchema();
      } catch {
        throw new HarnessRuntimeError(
          `tool "${tool.name}" has an input schema with no JSON Schema form`,
          'validation-failed',
        );
      }
      if (schema === null || typeof schema !== 'object') {
        throw new HarnessRuntimeError(
          `tool "${tool.name}" has an input schema that is not a JSON object`,
          'validation-failed',
        );
      }
      const input_schema = { ...(schema as Record<string, unknown>) };
      // The JSON Schema meta key is noise in an API request.
      delete input_schema['$schema'];
      return { name: tool.name, description: tool.description, input_schema };
    });
}

/** The sentinel a lost deadline race rejects with. */
const DEADLINE_PASSED = 'the launch deadline passed';

/** Race work against a wall-clock deadline, so a hung tool cannot outwait
 * the per-launch `maxElapsedMs` (PB-062 review). The losing timer is cleared
 * and unref'd; the work promise itself keeps running detached. */
function raceWithDeadline<T>(work: Promise<T>, deadline: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(DEADLINE_PASSED)),
      Math.max(0, deadline - Date.now()),
    );
    (timer as unknown as { unref?: () => void }).unref?.();
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (cause: unknown) => {
        clearTimeout(timer);
        reject(cause instanceof Error ? cause : new Error(String(cause)));
      },
    );
  });
}

/** Usage remains available on rejected responses; unknown usage is never zero. */
export class ClaudeRequestError extends HarnessRuntimeError {
  constructor(
    message: string,
    readonly reservedCostUsd: number,
    readonly usage?: UsageSnapshot,
    kind: FailureMetadata['kind'] = 'subagent-failed',
    /** The provider's HTTP status when the failure was an HTTP error; never its body. */
    readonly httpStatus?: number,
  ) {
    super(message, kind);
    this.name = 'ClaudeRequestError';
  }
}

/**
 * A paid reply in a Markdown fence or with a sentence around it is still the
 * same JSON: bare JSON is tried first, then the text from the first `{` to the
 * last `}`, as the support reviewer and audit judge already read theirs. The
 * output schema stays the strict check.
 */
export function parseJsonReply(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start === -1 || end <= start) throw error;
    return JSON.parse(text.slice(start, end + 1)) as unknown;
  }
}

/** Classify a failed request by what is known about it, without any provider text. */
function describeFailure(input: {
  aborted: boolean;
  closed: boolean;
  httpStatus: number | undefined;
  /** Retries made before this failure (claude-retry.ts). */
  retries: number;
}): { message: string; kind: FailureMetadata['kind'] } {
  const kept = retriedNote(input.retries);
  if (input.aborted) {
    return input.closed
      ? { message: `Claude request was cancelled by close(); ${kept}`, kind: 'subagent-failed' }
      : { message: `Claude request timed out; ${kept}`, kind: 'subagent-failed' };
  }
  const status = input.httpStatus;
  if (status === 401 || status === 403) {
    return {
      message: `Claude rejected the API key (HTTP ${status}); check ANTHROPIC_API_KEY; ${kept}`,
      kind: 'credential-missing',
    };
  }
  if (status === 429) {
    return {
      message: `Claude rate-limited the request (HTTP 429); wait before starting a new runtime; ${kept}`,
      kind: 'harness-unavailable',
    };
  }
  if (status === 529 || (status !== undefined && status >= 500)) {
    return {
      message: `Claude is overloaded or unavailable (HTTP ${status}); ${kept}`,
      kind: 'harness-unavailable',
    };
  }
  if (status !== undefined) {
    return { message: `Claude returned HTTP ${status}; ${kept}`, kind: 'subagent-failed' };
  }
  return {
    message: `Claude request failed or returned an incomplete/invalid response; ${kept}`,
    kind: 'subagent-failed',
  };
}

export interface ClaudeAttempt {
  model: ClaudeModel;
  requestSha256: string;
  reservedCostUsd: number;
  maxOutputTokens: number;
}

/** Limits for a text-only launch: the loop bounds are accepted but ignored,
 * because a text launch makes exactly one request and has nothing to bound. */
const TextLimits = z.strictObject({
  maxOutputTokens: z.number().int().positive().optional(),
  maxElapsedMs: z.number().int().positive(),
  maxRequests: z.number().int().positive().optional(),
  maxToolCalls: z.number().int().nonnegative().optional(),
  maxTotalTokens: z.number().int().positive().optional(),
  maxTotalCostUsd: z.number().positive().optional(),
});

/** Limits for a tool launch (PB-062): every bound is REQUIRED, so a spending
 * loop never runs on an unset bound; each one stops the loop with the usage
 * spent so far recorded. */
const LoopLimits = z.strictObject({
  maxOutputTokens: z.number().int().positive().optional(),
  maxElapsedMs: z.number().int().positive(),
  maxRequests: z.number().int().positive(),
  maxToolCalls: z.number().int().nonnegative(),
  maxTotalTokens: z.number().int().positive(),
  maxTotalCostUsd: z.number().positive(),
});

/**
 * PB-074: one content-free observation of a tool-loop boundary, delivered to
 * the runtime's optional `loopObserver`. Turn observations cover each
 * Messages request of a launch (the whole conversation is one turn's input);
 * tool-call observations cover each model-requested tool call, permission
 * outcome included. Nothing here ever carries a prompt, a reply, or tool
 * input — only names, counts, bytes, timing, and measured usage.
 */
export interface ClaudeLoopObservation {
  kind: 'turn' | 'tool-call';
  phase: 'started' | 'completed' | 'failed' | 'denied';
  /** The launch role, as requested. */
  role: string;
  /** Echoed from the request's loopTag, when the caller set one. */
  loopTag: string | undefined;
  /** The launch's session id (generated before the first request). */
  sessionId: string;
  /** 1-based: the turn (kind 'turn') or the tool call (kind 'tool-call'). */
  index: number;
  /** kind 'turn' started: the whole request's UTF-8 bytes (system, tools, conversation). */
  requestBytes?: number;
  /** The model the launch runs on. */
  model?: string;
  /**
   * kind 'turn' ended: the usage measured for that turn alone. A failed turn
   * that was sent carries what the provider reported for it, and no token or
   * cost fields (unknown, never zero) when it reported none; a turn refused
   * before it was sent carries zero, since nothing was spent (code review fix).
   */
  usage?: UsageSnapshot;
  /**
   * kind 'turn' failed: everything the launch measured so far, the failed
   * turn included. Its token and cost fields are absent when the failed turn
   * was sent but reported no usage: the launch total is then unknown, as the
   * run budget (which records the reservation) also treats it (code review fix).
   */
  launchUsage?: UsageSnapshot;
  /** kind 'tool-call': the tool's registered name. */
  tool?: string;
  /** kind 'tool-call' ended: the call's wall-clock time. */
  elapsedMs?: number;
  /** kind 'tool-call' denied: the policy's denial reason. */
  denialReason?: string;
  /** kind 'turn' failed: the adapter's failure kind (never provider text). */
  failureKind?: string;
}

/** Opt-in provider selection; existing DeepSeek entry points stay unchanged. */
export function createClaudeRuntimeFromEnv(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): ClaudeHarnessRuntime {
  return new ClaudeHarnessRuntime(workspaceRoot, {
    apiKey: env['ANTHROPIC_API_KEY'] ?? '',
    config: claudeConfigFromEnv(env),
  });
}

export class ClaudeHarnessRuntime implements HarnessRuntime {
  readonly info = {
    packageName: 'anthropic-messages-api',
    packageVersion: '2026-10-21',
    profile: 'text-only',
  };
  private readonly registry = new PrebreakToolRegistry();
  private readonly permissions: RuntimePermissionController;
  private readonly config: ClaudeConfig;
  private started = false;
  private closed = false;
  private requests = 0;
  private reservedUsd = 0;
  /**
   * Reservations of requests sent but not yet charged to the run budget.
   * The budget learns a request's cost only after its reply, so requests in
   * flight together are subtracted from what the budget says remains: two
   * concurrent launches cannot both spend the same allowance.
   */
  private inFlight = { costUsd: 0, tokens: 0 };
  private readonly active = new Set<AbortController>();

  constructor(
    readonly workspaceRoot: string,
    private readonly options: {
      apiKey?: string;
      config?: z.input<typeof ClaudeConfig>;
      permissions?: RuntimePermissionConfig;
      /** Tests MUST inject a fake transport. No network happens in start(). */
      fetch?: typeof globalThis.fetch;
      /** Called synchronously before any network; failure prevents the call. */
      beforeRequest?: (attempt: ClaudeAttempt) => void;
      /** The run budget (PB-014) to check before each request and record usage into after. */
      budget?: ClaudeUsageBudget;
      /**
       * PB-074: receives one content-free observation per tool-loop turn and
       * per model-requested tool call. Unlike beforeRequest, an observer
       * failure is swallowed: diagnostics never affect a paid run.
       */
      loopObserver?: (observation: ClaudeLoopObservation) => void;
      /** The transient-failure retry (claude-retry.ts); tests shorten it. */
      retry?: Partial<RetryPolicy> & {
        /** Tests only: replaces the real wait. */
        sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
      };
    } = {},
  ) {
    this.config = ClaudeConfig.parse(options.config ?? {});
    this.permissions = new RuntimePermissionController(options.permissions?.roleToolPolicies);
    this.permissions.configure(options.permissions ?? {});
  }

  get tools() {
    return this.registry.list();
  }
  get denials() {
    return this.permissions.denials;
  }
  /** Deliver one tool-loop observation; an observer failure is swallowed. */
  private observeLoop(observation: ClaudeLoopObservation): void {
    try {
      this.options.loopObserver?.(observation);
    } catch {
      // Diagnostics are fail-open: a broken observer never affects the run.
    }
  }
  /**
   * `reservedCostUsd` is what counts against `maxTotalCostUsd`: each settled
   * request at its measured cost, and a request in flight or with no
   * reported usage at its reservation (PB-072).
   */
  get spending() {
    return { requests: this.requests, reservedCostUsd: this.reservedUsd };
  }
  configurePermissions(config: RuntimePermissionConfig): void {
    this.permissions.configure(config);
  }
  registerTool(tool: TypedTool): void {
    this.registry.register(tool);
    this.permissions.registerApplicationTool(tool);
  }
  async start(options?: { taskId?: string }): Promise<void> {
    if (this.closed)
      throw new HarnessRuntimeError('Claude runtime is closed', 'harness-unavailable');
    if (!this.options.apiKey?.trim() || this.options.apiKey.includes('example-replace-me')) {
      throw new HarnessRuntimeError(
        'Set ANTHROPIC_API_KEY in local configuration',
        'credential-missing',
      );
    }
    if (options?.taskId !== undefined) this.permissions.configure({ taskId: options.taskId });
    this.started = true;
  }
  private requireStarted(): void {
    if (!this.started || this.closed) {
      throw new HarnessRuntimeError('Claude runtime is not started', 'harness-unavailable');
    }
  }
  async run(request: {
    role: string;
    systemPrompt: string;
    task: string;
    limits: SubagentLimits;
  }): Promise<HarnessRunResult> {
    this.requireStarted();
    this.permissions.authorizeSession(request.role);
    return this.execute(request, 0);
  }
  async launchSubagent(request: SubagentRequest): Promise<SubagentResult> {
    this.requireStarted();
    if (request.delegationDepth !== 1)
      throw new DelegationError('Claude subagents must run at depth 1');
    this.permissions.authorizeDelegation(request);
    // An empty allowlist is the unchanged text-only path; a nonempty one is
    // the bounded tool loop (PB-062). The delegation gate above has already
    // checked that the allowlist narrows the role's policy.
    const result =
      request.toolAllowlist.length > 0
        ? await this.executeToolLoop(request)
        : await this.execute(request, 1);
    let structured: unknown;
    let structuredParseError: string | undefined;
    if (request.outputSchema !== undefined) {
      try {
        structured = request.outputSchema.parse(parseJsonReply(result.finalText));
      } catch {
        // Do not log model output or a validator's unrestricted error text.
        structuredParseError = 'Claude response failed JSON/schema validation';
      }
    }
    return { ...result, structured, ...(structuredParseError ? { structuredParseError } : {}) };
  }
  async callTool(request: {
    role: string;
    tool: string;
    input: unknown;
    sessionId?: string;
  }): Promise<unknown> {
    this.requireStarted();
    // This is explicit application invocation, never execution of model output.
    return this.permissions.executeAuthorized(this.registry, request);
  }
  async close(): Promise<void> {
    this.closed = true;
    for (const controller of this.active) controller.abort();
    this.active.clear();
  }

  private async execute(
    request: { role: string; systemPrompt: string; task: string; limits: SubagentLimits },
    delegationDepth: number,
  ): Promise<HarnessRunResult> {
    const limits = TextLimits.parse(request.limits);
    const model = this.config.roleModels[request.role] ?? this.config.defaultModel;
    const maxTokens = Math.min(
      limits.maxOutputTokens ?? this.config.maxOutputTokens,
      this.config.maxOutputTokens,
    );
    const { message, usage, startedAt } = await this.requestTurn({
      model,
      maxTokens,
      elapsedLimit: Math.min(limits.maxElapsedMs, this.config.maxElapsedMs),
      systemPrompt: request.systemPrompt,
      // The reservation and input cap are sized on the caller's own text,
      // exactly as the text-only adapter has always sized them (the system
      // prompt is counted once, by requestTurn).
      inputBasis: request.task,
      messages: [{ role: 'user', content: request.task }],
      accept: (reply, ctx) => {
        if (ctx.aborted || ctx.overTime) return 'incomplete-or-unexpected';
        if (
          reply.stop_reason !== 'end_turn' ||
          reply.content.some(
            (block) => !['text', 'thinking', 'redacted_thinking'].includes(block.type),
          )
        )
          return 'incomplete-or-unexpected';
        const finalText = reply.content
          .filter((block) => block.type === 'text')
          .map((block) => block.text ?? '')
          .join('');
        if (!finalText.trim()) return 'output';
        return undefined;
      },
    });
    const finalText = message.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text ?? '')
      .join('');
    const sessionId = `claude-${randomUUID()}`;
    return {
      finalText,
      sessionId,
      childSessionIds: [],
      usage: usage!,
      metadata: {
        sessionId,
        role: request.role,
        delegationDepth,
        startedAt: new Date(startedAt).toISOString(),
        finishedAt: new Date().toISOString(),
      },
    };
  }

  /**
   * PB-062: the bounded tool loop for a launch with a nonempty allowlist.
   * Every turn is one Messages request carrying the whole conversation and
   * the tool definitions; a reply that asks for a tool is answered under
   * both permission layers and the loop continues until `end_turn` or a
   * per-launch bound stops it with the usage spent so far recorded.
   */
  private async executeToolLoop(request: SubagentRequest): Promise<HarnessRunResult> {
    // Fail with the runtime's own taxonomy, not a raw ZodError: callers
    // classify launch refusals by `kind` (PB-062 review).
    const parsedLimits = LoopLimits.safeParse(request.limits);
    if (!parsedLimits.success) {
      const invalid = [...new Set(parsedLimits.error.issues.map((issue) => issue.path[0]))]
        .filter((name): name is string => typeof name === 'string')
        .join(', ');
      throw new HarnessRuntimeError(
        `a Claude tool launch requires every loop bound; missing or invalid: ${invalid}`,
        'validation-failed',
      );
    }
    const limits = parsedLimits.data;
    const model = this.config.roleModels[request.role] ?? this.config.defaultModel;
    const maxTokens = Math.min(
      limits.maxOutputTokens ?? this.config.maxOutputTokens,
      this.config.maxOutputTokens,
    );
    const startedAt = Date.now();
    const deadline = startedAt + Math.min(limits.maxElapsedMs, this.config.maxElapsedMs);
    // The session id exists before the first request so every denial record
    // names the session that asked for the tool.
    const sessionId = `claude-${randomUUID()}`;
    // Advertise exactly the registered typed tools the launch allowlists.
    // Harness-native names (read, web_search, …) are not executable in this
    // runtime, are never advertised, and stay denied at the tool-call checks.
    const tools = claudeToolDefinitions(
      this.registry.list().filter((tool) => request.toolAllowlist.includes(tool.name)),
    );
    if (tools.length === 0) {
      throw new HarnessRuntimeError(
        'no registered executable tool matches the launch toolAllowlist; ' +
          'the Claude runtime advertises application-owned typed tools only',
        'validation-failed',
      );
    }
    const byName = new Map(this.registry.list().map((tool) => [tool.name, tool]));
    const allowlisted = new Set(request.toolAllowlist);
    const messages: unknown[] = [{ role: 'user', content: request.task }];
    const totals = { inputTokens: 0, outputTokens: 0, toolCalls: 0, estimatedCostUsd: 0 };
    let turns = 0;
    const usageSoFar = (): UsageSnapshot => ({
      inputTokens: totals.inputTokens,
      outputTokens: totals.outputTokens,
      toolCalls: totals.toolCalls,
      elapsedMs: Math.max(0, Date.now() - startedAt),
      estimatedCostUsd: totals.estimatedCostUsd,
    });
    // (code review fix) What the launch has measured once a failed turn's own
    // usage is added. A turn sent without reported usage leaves the launch's
    // tokens and cost unknown: they are omitted rather than reported as the
    // earlier turns alone, which would count the failed turn as zero.
    const launchUsageWith = (failedTurn: UsageSnapshot | undefined): UsageSnapshot => {
      const soFar = usageSoFar();
      if (
        failedTurn?.inputTokens === undefined ||
        failedTurn.outputTokens === undefined ||
        failedTurn.estimatedCostUsd === undefined
      ) {
        return { toolCalls: soFar.toolCalls, elapsedMs: soFar.elapsedMs };
      }
      return {
        ...soFar,
        inputTokens: soFar.inputTokens! + failedTurn.inputTokens,
        outputTokens: soFar.outputTokens! + failedTurn.outputTokens,
        estimatedCostUsd: soFar.estimatedCostUsd! + failedTurn.estimatedCostUsd,
      };
    };
    const stopForLimit = (what: string): ClaudeRequestError =>
      new ClaudeRequestError(
        `Claude tool loop stopped at its per-launch ${what}; the usage spent so far is recorded; no retry`,
        0,
        usageSoFar(),
        'budget-exceeded',
      );
    const stopForDeadline = () =>
      stopForLimit(
        `wall-clock deadline of ${Math.min(limits.maxElapsedMs, this.config.maxElapsedMs)} ms`,
      );

    for (;;) {
      if (turns >= limits.maxRequests) throw stopForLimit(`request limit of ${limits.maxRequests}`);
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) throw stopForDeadline();
      if (totals.inputTokens + totals.outputTokens >= limits.maxTotalTokens)
        throw stopForLimit(`total-token limit of ${limits.maxTotalTokens}`);
      if (totals.estimatedCostUsd >= limits.maxTotalCostUsd)
        throw stopForLimit(`cost limit of $${limits.maxTotalCostUsd}`);
      // The next turn must fit what the launch has left at its reservation,
      // not only start under the limit: a turn may cost up to its reservation.
      const inputBasis = JSON.stringify(messages) + JSON.stringify(tools);
      const nextReserve = claudeRequestEstimate(model, request.systemPrompt, inputBasis, maxTokens);
      const nextTokens = claudeReservedTokens(request.systemPrompt, inputBasis, maxTokens);
      if (totals.estimatedCostUsd + nextReserve > limits.maxTotalCostUsd)
        throw stopForLimit(
          `cost limit of $${limits.maxTotalCostUsd}: the next turn reserves $${roundUsd(nextReserve)} and $${roundUsd(totals.estimatedCostUsd)} is spent`,
        );
      if (
        totals.inputTokens +
          totals.outputTokens +
          nextTokens.inputTokens +
          nextTokens.outputTokens >
        limits.maxTotalTokens
      )
        throw stopForLimit(
          `total-token limit of ${limits.maxTotalTokens}: the next turn reserves ${nextTokens.inputTokens + nextTokens.outputTokens} tokens`,
        );

      // PB-074: the turn's input bytes, computed only for the observer (the
      // same three strings requestTurn caps and reserves on).
      if (this.options.loopObserver !== undefined) {
        this.observeLoop({
          kind: 'turn',
          phase: 'started',
          role: request.role,
          loopTag: request.loopTag,
          sessionId,
          index: turns + 1,
          requestBytes: Buffer.byteLength(
            request.systemPrompt + JSON.stringify(messages) + JSON.stringify(tools),
            'utf8',
          ),
          model,
        });
      }
      let turnUsage: UsageSnapshot | undefined;
      let message: z.infer<typeof Message>;
      let rawContent: unknown;
      const turnStartedAt = Date.now();
      try {
        const turn = await this.requestTurn({
          model,
          maxTokens,
          elapsedLimit: remainingMs,
          systemPrompt: request.systemPrompt,
          // The input cap is checked before EVERY turn over the whole
          // conversation (system, tools, and all messages so far); an
          // overflowing conversation is refused, never truncated (PB-062).
          // The system prompt itself is counted once, by requestTurn.
          inputBasis,
          messages,
          tools,
          accept: (reply, ctx) => {
            if (ctx.aborted || ctx.overTime) return 'incomplete-or-unexpected';
            if (
              !reply.content.every((block) =>
                ['text', 'thinking', 'redacted_thinking', 'tool_use'].includes(block.type),
              )
            )
              return 'incomplete-or-unexpected';
            if (reply.stop_reason === 'end_turn') {
              if (reply.content.some((block) => block.type === 'tool_use'))
                return 'incomplete-or-unexpected';
              const finalText = reply.content
                .filter((block) => block.type === 'text')
                .map((block) => block.text ?? '')
                .join('');
              if (!finalText.trim()) return 'output';
              return undefined;
            }
            if (reply.stop_reason === 'tool_use') {
              if (!reply.content.some((block) => block.type === 'tool_use'))
                return 'incomplete-or-unexpected';
              return undefined;
            }
            return 'incomplete-or-unexpected';
          },
        });
        message = turn.message;
        rawContent = turn.rawContent;
        turnUsage = turn.usage;
        turns += 1;
        // requestTurn only returns a turn whose measured usage is complete, so
        // the totals are exactly the sum of the turns.
        totals.inputTokens += turnUsage!.inputTokens ?? 0;
        totals.outputTokens += turnUsage!.outputTokens ?? 0;
        totals.estimatedCostUsd += turnUsage!.estimatedCostUsd ?? 0;
      } catch (cause) {
        // (code review fix) requestTurn wraps every failure after the request
        // was sent in a ClaudeRequestError carrying the provider's measured
        // usage, if any. Anything else (closed runtime, input cap, budget
        // refusal, beforeRequest) was refused before sending: nothing spent.
        const sent = cause instanceof ClaudeRequestError;
        const turnElapsedMs = Math.max(0, Date.now() - turnStartedAt);
        const failedTurnUsage: UsageSnapshot = sent
          ? (cause.usage ?? { toolCalls: 0, elapsedMs: turnElapsedMs })
          : {
              inputTokens: 0,
              outputTokens: 0,
              toolCalls: 0,
              elapsedMs: turnElapsedMs,
              estimatedCostUsd: 0,
            };
        const launchUsage = launchUsageWith(failedTurnUsage);
        // PB-074: the turn failed; the observation carries the failure kind,
        // the turn's own usage (as a completed turn does, so a per-turn sink
        // never counts earlier turns twice), and the launch's usage so far;
        // never the provider's text.
        this.observeLoop({
          kind: 'turn',
          phase: 'failed',
          role: request.role,
          loopTag: request.loopTag,
          sessionId,
          index: turns + 1,
          model,
          failureKind:
            cause instanceof HarnessRuntimeError
              ? cause.kind
              : cause instanceof Error && cause.message === DEADLINE_PASSED
                ? 'timeout'
                : 'subagent-failed',
          usage: failedTurnUsage,
          launchUsage,
        });
        // A run-budget refusal after earlier turns were sent is not a launch
        // that sent nothing: it carries what the launch already spent, so the
        // caller counts the attempt instead of undoing it.
        if (cause instanceof RunBudgetRefusal && turns > 0 && cause.usageSoFar === undefined) {
          throw new RunBudgetRefusal(
            `${cause.message}; ${turns} earlier ${turns === 1 ? 'turn was' : 'turns were'} already sent in this launch`,
            sessionId,
            usageSoFar(),
          );
        }
        // (code review fix) A failed launch reports the launch's usage, not
        // only the failed request's: the earlier turns were spent too.
        if (sent) {
          throw new ClaudeRequestError(
            cause.message,
            cause.reservedCostUsd,
            launchUsage,
            cause.kind,
            cause.httpStatus,
          );
        }
        throw cause;
      }
      this.observeLoop({
        kind: 'turn',
        phase: 'completed',
        role: request.role,
        loopTag: request.loopTag,
        sessionId,
        index: turns,
        model,
        ...(turnUsage !== undefined ? { usage: turnUsage } : {}),
      });

      if (message.stop_reason === 'end_turn') {
        const finalText = message.content
          .filter((block) => block.type === 'text')
          .map((block) => block.text ?? '')
          .join('');
        return {
          finalText,
          sessionId,
          childSessionIds: [],
          usage: usageSoFar(),
          metadata: {
            sessionId,
            role: request.role,
            delegationDepth: 1,
            startedAt: new Date(startedAt).toISOString(),
            finishedAt: new Date().toISOString(),
          },
        };
      }

      // stop_reason tool_use: answer every block as sent, then continue.
      const rawBlocks = Array.isArray(rawContent) ? (rawContent as unknown[]) : [];
      const toolUses: z.infer<typeof ToolUseBlock>[] = [];
      for (const block of rawBlocks) {
        const parsedBlock = ToolUseBlock.safeParse(block);
        if (parsedBlock.success) {
          toolUses.push(parsedBlock.data);
        } else if ((block as { type?: unknown } | null)?.type === 'tool_use') {
          // Without a usable id the block cannot be answered, so the
          // conversation cannot continue validly; nothing further is sent.
          throw new ClaudeRequestError(
            'Claude reply carried a tool_use block without an id, name, or input; no retry',
            0,
            usageSoFar(),
            'subagent-failed',
          );
        }
      }
      const results: unknown[] = [];
      for (const call of toolUses) {
        if (totals.toolCalls >= limits.maxToolCalls)
          throw stopForLimit(`tool-call limit of ${limits.maxToolCalls}`);
        totals.toolCalls += 1;
        results.push(
          await this.runModelToolCall({
            role: request.role,
            sessionId,
            call,
            byName,
            allowlisted,
            deadline,
            stopForDeadline,
            index: totals.toolCalls,
            loopTag: request.loopTag,
          }),
        );
      }
      // The assistant content is kept exactly as sent, thinking blocks and all.
      messages.push({ role: 'assistant', content: rawBlocks });
      messages.push({ role: 'user', content: results });
    }
  }

  /**
   * Answer ONE model-requested tool call: the role policy AND the launch
   * allowlist are re-checked before anything runs, and a denied call is
   * recorded and returns an error tool result — it is never executed. Model
   * input is validated against the tool's schema first; an unexecutable or
   * invalid call is an error result, not a denial (permission allowed it).
   */
  private async runModelToolCall(args: {
    role: string;
    sessionId: string;
    call: z.infer<typeof ToolUseBlock>;
    byName: Map<string, TypedTool>;
    allowlisted: ReadonlySet<string>;
    /** The launch's absolute wall-clock deadline, for the execution race. */
    deadline: number;
    /** Builds the deadline-stop error with the usage spent so far. */
    stopForDeadline: () => ClaudeRequestError;
    /** PB-074: the 1-based tool-call index within the launch. */
    index: number;
    loopTag: string | undefined;
  }): Promise<unknown> {
    const { role, sessionId, call } = args;
    const observedAt = Date.now();
    /** One ending observation; never carries the tool's input or result. */
    const observed = (phase: 'completed' | 'failed' | 'denied', denialReason?: string): void => {
      this.observeLoop({
        kind: 'tool-call',
        phase,
        role,
        loopTag: args.loopTag,
        sessionId,
        index: args.index,
        tool: call.name,
        elapsedMs: Math.max(0, Date.now() - observedAt),
        ...(denialReason !== undefined ? { denialReason } : {}),
      });
    };
    this.observeLoop({
      kind: 'tool-call',
      phase: 'started',
      role,
      loopTag: args.loopTag,
      sessionId,
      index: args.index,
      tool: call.name,
    });
    const errorResult = (text: string): unknown => ({
      type: 'tool_result',
      tool_use_id: call.id,
      content: text,
      is_error: true,
    });
    /** Record the denial and report it to the model; a denial that cannot be
     * recorded (recorder failure) aborts the launch, fail closed. */
    const deniedOrThrow = (
      reason: DenialReason,
      category: ToolMutabilityClass | 'unknown',
    ): string => {
      observed('denied', reason);
      try {
        this.permissions.deny(role, call.name, reason, category, sessionId);
      } catch (error) {
        if (error instanceof PermissionDeniedError && error.reason !== 'recorder-unavailable') {
          return `denied: ${error.reason}`;
        }
        throw error;
      }
      return `denied: ${reason}`;
    };
    const decision = this.permissions.activePolicy.check(role, call.name);
    if (!decision.allowed) return errorResult(deniedOrThrow(decision.reason, decision.category));
    if (!args.allowlisted.has(call.name)) {
      const category = this.permissions.activePolicy.classify(call.name) ?? 'unknown';
      return errorResult(deniedOrThrow('tool-not-allowlisted', category));
    }
    const tool = args.byName.get(call.name);
    if (tool?.execute === undefined) {
      observed('failed');
      return errorResult(`tool "${call.name}" is not executable in this runtime`);
    }
    const parsedInput = tool.inputSchema.safeParse(call.input);
    if (!parsedInput.success) {
      observed('failed');
      return errorResult(`tool "${call.name}" input failed schema validation`);
    }
    let output: unknown;
    try {
      // Executed under the launch's remaining wall clock: a hung tool stops
      // the launch at the deadline instead of hanging it forever.
      output = await raceWithDeadline(
        Promise.resolve().then(() => tool.execute!(parsedInput.data)),
        args.deadline,
      );
    } catch (cause) {
      observed('failed');
      if (cause instanceof Error && cause.message === DEADLINE_PASSED) throw args.stopForDeadline();
      // An application-written, bounded reason (a run limit reached) is
      // model-facing, so the agent learns why instead of retrying blind.
      if (cause instanceof ModelFacingToolError) {
        return errorResult(`tool "${call.name}" failed: ${cause.message}`);
      }
      // Fixed text otherwise: a tool's error text is not model-facing.
      return errorResult(`tool "${call.name}" execution failed`);
    }
    let content: string;
    try {
      content = JSON.stringify(output ?? null);
    } catch {
      observed('failed');
      return errorResult(`tool "${call.name}" returned a result that cannot be serialized`);
    }
    observed('completed');
    return { type: 'tool_result', tool_use_id: call.id, content };
  }

  /**
   * One Messages API request and its whole cost lifecycle: input cap,
   * reservation against the runtime caps and the run budget (PB-014), the
   * synchronous reservation, the bounded fetch, measured usage, and the
   * budget record. Shared by the text-only path and the tool loop.
   */
  private async requestTurn(args: {
    model: ClaudeModel;
    systemPrompt: string;
    /** The rest of the caller-visible input text (task, or the conversation
     * and tools); the cap and reservation are sized on systemPrompt plus this. */
    inputBasis: string;
    messages: unknown[];
    maxTokens: number;
    /** Per-request ceiling before the runtime config and run budget clamp it. */
    elapsedLimit: number;
    /** Tool definitions; omitted on the text-only path (no `tools` key is sent). */
    tools?: ClaudeToolDefinition[];
    /** Post-envelope acceptance; a returned string is the fixed failure reason. */
    accept: (
      reply: z.infer<typeof Message>,
      ctx: { aborted: boolean; overTime: boolean },
    ) => string | undefined;
  }): Promise<{
    message: z.infer<typeof Message>;
    usage: UsageSnapshot | undefined;
    rawContent: unknown;
    startedAt: number;
  }> {
    // A close() between turns must not let the loop open a fresh request
    // nothing will ever abort (PB-062 review).
    if (this.closed) {
      throw new HarnessRuntimeError('Claude runtime is closed', 'harness-unavailable');
    }
    if (
      Buffer.byteLength(args.systemPrompt + args.inputBasis, 'utf8') > this.config.maxInputBytes
    ) {
      throw new HarnessRuntimeError('Claude input exceeds maxInputBytes', 'budget-exceeded');
    }
    const reserved = claudeReservedTokens(args.systemPrompt, args.inputBasis, args.maxTokens);
    const reserve = claudeRequestEstimate(
      args.model,
      args.systemPrompt,
      args.inputBasis,
      args.maxTokens,
    );
    if (
      this.requests >= this.config.maxRequests ||
      reserve > this.config.maxRequestCostUsd ||
      this.reservedUsd + reserve > this.config.maxTotalCostUsd
    ) {
      throw new RunBudgetRefusal('Claude request exceeds configured request/cost budget');
    }
    // The run budget (PB-014) is checked before anything is sent: the reservation
    // must fit its remaining cost and tokens, and the timeout is clamped to its
    // remaining time so one request cannot overrun the run.
    let elapsedLimit = Math.min(args.elapsedLimit, this.config.maxElapsedMs);
    if (this.options.budget !== undefined) {
      const remaining = this.options.budget.remaining();
      elapsedLimit = Math.min(elapsedLimit, Math.floor(remaining.maxElapsedMs));
      if (
        remaining.maxEstimatedCostUsd - this.inFlight.costUsd < reserve ||
        remaining.maxTokens - this.inFlight.tokens < reserved.inputTokens + reserved.outputTokens ||
        elapsedLimit <= 0
      ) {
        throw new RunBudgetRefusal(
          'Claude request exceeds the remaining run budget (PB-014); nothing was sent',
        );
      }
    }
    const body = JSON.stringify({
      model: args.model,
      max_tokens: args.maxTokens,
      system: args.systemPrompt,
      messages: args.messages,
      // Omitted, the model thinks at effort high, and thinking tokens count toward
      // max_tokens, so a reply could be cut off after it is paid for.
      output_config: { effort: 'low' },
      stream: false,
      ...(args.tools !== undefined ? { tools: args.tools } : {}),
    });
    // Synchronous reservation prevents concurrent callers spending the same allowance.
    this.options.beforeRequest?.({
      model: args.model,
      requestSha256: createHash('sha256').update(body).digest('hex'),
      reservedCostUsd: reserve,
      maxOutputTokens: args.maxTokens,
    });
    this.requests += 1;
    this.reservedUsd += reserve;
    const inFlightTokens = reserved.inputTokens + reserved.outputTokens;
    this.inFlight = {
      costUsd: roundUsd(this.inFlight.costUsd + reserve),
      tokens: this.inFlight.tokens + inFlightTokens,
    };
    const startedAt = Date.now();
    const controller = new AbortController();
    this.active.add(controller);
    const timeout = setTimeout(() => controller.abort(), elapsedLimit);
    let usage: UsageSnapshot | undefined;
    let httpStatus: number | undefined;
    let outcome:
      | {
          message: z.infer<typeof Message>;
          usage: UsageSnapshot;
          rawContent: unknown;
          startedAt: number;
        }
      | undefined;
    let failure: ClaudeRequestError | undefined;
    let retries = 0;
    const policy: RetryPolicy = { ...DEFAULT_RETRY_POLICY, ...this.options.retry };
    const sleep = this.options.retry?.sleep ?? sleepUnlessAborted;
    try {
      let response: Response;
      // The same body is re-sent after a transient refusal (claude-retry.ts),
      // under this one reservation and this one abort timer.
      for (;;) {
        response = await (this.options.fetch ?? globalThis.fetch)(
          'https://api.anthropic.com/v1/messages',
          {
            method: 'POST',
            redirect: 'error',
            signal: controller.signal,
            headers: {
              'content-type': 'application/json',
              'anthropic-version': '2026-10-21',
              'x-api-key': this.options.apiKey!,
            },
            body,
          },
        );
        if (response.ok) {
          httpStatus = undefined;
          break;
        }
        httpStatus = response.status;
        const wait = nextRetryWait({
          status: response.status,
          retryAfter: response.headers.get('retry-after'),
          retries,
          deadlineAt: startedAt + elapsedLimit,
          policy,
        });
        if (wait === null) throw new Error('http');
        // The refused reply's body is never read (it is provider text).
        try {
          await response.body?.cancel();
        } catch {
          // Already released.
        }
        await sleep(wait, controller.signal);
        if (controller.signal.aborted) throw new Error('aborted');
        retries += 1;
      }
      const raw: unknown = await response.json();
      // Read usage independently: an invalid content envelope can still incur cost.
      const reported = z.object({ usage: MessageUsage }).safeParse(raw);
      if (reported.success) {
        const measured = reported.data.usage;
        const inputTokens =
          measured.input_tokens +
          measured.cache_creation_input_tokens +
          measured.cache_read_input_tokens;
        // Tool calls are counted from the reply: every tool_use block is one
        // call the loop must answer (a text-only reply has none). Read from
        // the raw envelope so an unusable content shape still records usage.
        const rawBlocks = (raw as { content?: unknown } | null)?.content;
        const toolCalls = Array.isArray(rawBlocks)
          ? rawBlocks.filter((block) => (block as { type?: unknown } | null)?.type === 'tool_use')
              .length
          : 0;
        usage = {
          inputTokens,
          outputTokens: measured.output_tokens,
          toolCalls,
          elapsedMs: Math.max(0, Date.now() - startedAt),
          // Conservatively cost unexpected cache writes at the 1h rate, reads at base rate.
          estimatedCostUsd: claudeCostUsd(
            args.model,
            inputTokens + measured.cache_creation_input_tokens,
            measured.output_tokens,
          ),
        };
        // PB-072: once the provider reports usage, the request counts against
        // the ceiling at its measured cost, not its reservation, so a run of
        // cheap requests is not stopped by what they might have cost. A
        // request with no reported usage keeps its reservation.
        this.reservedUsd = Math.max(
          0,
          Math.round((this.reservedUsd + usage.estimatedCostUsd! - reserve) * 1e9) / 1e9,
        );
      }
      const parsed = Message.safeParse(raw);
      if (!parsed.success) throw new Error('envelope');
      const message = parsed.data;
      if (
        message.model !== args.model ||
        message.usage.output_tokens > args.maxTokens ||
        Object.values(message.usage.server_tool_use ?? {}).some((count) => count !== 0)
      ) {
        throw new Error('incomplete-or-unexpected');
      }
      if (usage === undefined || usage.estimatedCostUsd! > reserve) throw new Error('output');
      const acceptReason = args.accept(message, {
        aborted: controller.signal.aborted,
        overTime: Date.now() - startedAt > elapsedLimit,
      });
      if (acceptReason !== undefined) throw new Error(acceptReason);
      outcome = {
        message,
        usage: usage!,
        rawContent: (raw as { content?: unknown } | null)?.content,
        startedAt,
      };
    } catch {
      // No retry, no refund of an uncertain reservation, no credentials/body in errors.
      const described = describeFailure({
        aborted: controller.signal.aborted,
        closed: this.closed,
        httpStatus,
        retries,
      });
      failure = new ClaudeRequestError(
        described.message,
        reserve,
        usage,
        described.kind,
        httpStatus,
      );
    } finally {
      clearTimeout(timeout);
      this.active.delete(controller);
      // Released as the budget is charged, just below.
      this.inFlight = {
        costUsd: Math.max(0, roundUsd(this.inFlight.costUsd - reserve)),
        tokens: Math.max(0, this.inFlight.tokens - inFlightTokens),
      };
    }
    // Whatever happened, the run budget learns what this request cost.
    const budgetError = this.recordInBudget(usage, reserve, reserved, startedAt);
    if (failure !== undefined) throw failure;
    if (budgetError !== undefined) {
      throw new ClaudeRequestError(
        `Claude response was valid but its usage crossed the run budget (PB-014): ${budgetError.message}; no retry`,
        reserve,
        usage,
        'budget-exceeded',
      );
    }
    return outcome!;
  }

  /** Record measured usage, or the reservation when the provider reported none. */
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
            // The reply's tool_use blocks, counted by requestTurn; a
            // text-only reply carries none.
            toolCalls: usage.toolCalls ?? 0,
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
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
  }
}
