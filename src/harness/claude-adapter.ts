/** PB-045 (formerly PB-038): one text-only Messages API turn behind HarnessRuntime.
 * No SDK retry loop, tool execution, web search, filesystem access, or subprocess.
 * Tools requested by a specialist fail before sending; model-driven tool loops
 * must be implemented separately before using PB-035/PB-037 live workflows.
 *
 * Run budget (PB-014): when the caller passes a `budget`, every request is
 * checked against the budget's remaining cost and tokens before anything is
 * sent (the per-request timeout is clamped to the remaining elapsed budget),
 * and the request's usage is recorded afterwards: the provider's measured
 * usage when it reported one, otherwise the conservative reservation. Unknown
 * usage is never recorded as zero. The adapter's own caps (maxRequests,
 * maxRequestCostUsd, maxTotalCostUsd) stay in force beside the run budget.
 *
 * Provider errors are classified by HTTP status without exposing the body:
 * 401/403 is a rejected credential, 429 a rate limit, 5xx/529 overload. None
 * is retried, and the reservation is kept in every case.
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
  DelegationError,
  HarnessRuntimeError,
  type FailureMetadata,
  type HarnessRuntime,
  type HarnessRunResult,
  type RuntimePermissionConfig,
  type SubagentRequest,
  type SubagentResult,
  type SubagentLimits,
  type TypedTool,
  type UsageSnapshot,
} from './types.js';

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
const Message = z.object({
  id: z.string().min(1),
  type: z.literal('message'),
  role: z.literal('assistant'),
  model: z.string().min(1),
  stop_reason: z.string(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  usage: MessageUsage,
});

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
}): { message: string; kind: FailureMetadata['kind'] } {
  const kept = 'no retry; reservation retained';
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
    if (request.toolAllowlist.length > 0) {
      throw new HarnessRuntimeError(
        'Claude text-only adapter requires an empty toolAllowlist',
        'validation-failed',
      );
    }
    const result = await this.execute(request, 1);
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
    const limits = z
      .strictObject({
        maxOutputTokens: z.number().int().positive().optional(),
        maxElapsedMs: z.number().int().positive(),
      })
      .parse(request.limits);
    const model = this.config.roleModels[request.role] ?? this.config.defaultModel;
    const maxTokens = Math.min(
      limits.maxOutputTokens ?? this.config.maxOutputTokens,
      this.config.maxOutputTokens,
    );
    let elapsedLimit = Math.min(limits.maxElapsedMs, this.config.maxElapsedMs);
    if (
      Buffer.byteLength(request.systemPrompt + request.task, 'utf8') > this.config.maxInputBytes
    ) {
      throw new HarnessRuntimeError('Claude input exceeds maxInputBytes', 'budget-exceeded');
    }
    const reserved = claudeReservedTokens(request.systemPrompt, request.task, maxTokens);
    const reserve = claudeRequestEstimate(model, request.systemPrompt, request.task, maxTokens);
    if (
      this.requests >= this.config.maxRequests ||
      reserve > this.config.maxRequestCostUsd ||
      this.reservedUsd + reserve > this.config.maxTotalCostUsd
    ) {
      throw new HarnessRuntimeError(
        'Claude request exceeds configured request/cost budget',
        'budget-exceeded',
      );
    }
    // The run budget (PB-014) is checked before anything is sent: the reservation
    // must fit its remaining cost and tokens, and the timeout is clamped to its
    // remaining time so one request cannot overrun the run.
    if (this.options.budget !== undefined) {
      const remaining = this.options.budget.remaining();
      elapsedLimit = Math.min(elapsedLimit, Math.floor(remaining.maxElapsedMs));
      if (
        remaining.maxEstimatedCostUsd < reserve ||
        remaining.maxTokens < reserved.inputTokens + reserved.outputTokens ||
        elapsedLimit <= 0
      ) {
        throw new HarnessRuntimeError(
          'Claude request exceeds the remaining run budget (PB-014); nothing was sent',
          'budget-exceeded',
        );
      }
    }
    const body = JSON.stringify({
      model,
      max_tokens: maxTokens,
      system: request.systemPrompt,
      messages: [{ role: 'user', content: request.task }],
      // Omitted, the model thinks at effort high, and thinking tokens count toward
      // max_tokens, so a reply could be cut off after it is paid for.
      output_config: { effort: 'low' },
      stream: false,
    });
    // Synchronous reservation prevents concurrent callers spending the same allowance.
    this.options.beforeRequest?.({
      model,
      requestSha256: createHash('sha256').update(body).digest('hex'),
      reservedCostUsd: reserve,
      maxOutputTokens: maxTokens,
    });
    this.requests += 1;
    this.reservedUsd += reserve;
    const startedAt = Date.now();
    const controller = new AbortController();
    this.active.add(controller);
    const timeout = setTimeout(() => controller.abort(), elapsedLimit);
    let usage: UsageSnapshot | undefined;
    let httpStatus: number | undefined;
    let outcome: HarnessRunResult | undefined;
    let failure: ClaudeRequestError | undefined;
    try {
      const response = await (this.options.fetch ?? globalThis.fetch)(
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
      if (!response.ok) {
        httpStatus = response.status;
        throw new Error('http');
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
        usage = {
          inputTokens,
          outputTokens: measured.output_tokens,
          toolCalls: 0,
          elapsedMs: Math.max(0, Date.now() - startedAt),
          // Conservatively cost unexpected cache writes at the 1h rate, reads at base rate.
          estimatedCostUsd: claudeCostUsd(
            model,
            inputTokens + measured.cache_creation_input_tokens,
            measured.output_tokens,
          ),
        };
        if (usage.estimatedCostUsd! > reserve)
          this.reservedUsd += usage.estimatedCostUsd! - reserve;
      }
      const parsed = Message.safeParse(raw);
      if (!parsed.success) throw new Error('envelope');
      const message = parsed.data;
      if (
        message.model !== model ||
        message.stop_reason !== 'end_turn' ||
        controller.signal.aborted ||
        Date.now() - startedAt > elapsedLimit ||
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
      if (!finalText.trim() || usage === undefined || usage.estimatedCostUsd! > reserve)
        throw new Error('output');
      const sessionId = `claude-${randomUUID()}`;
      outcome = {
        finalText,
        sessionId,
        childSessionIds: [],
        usage,
        metadata: {
          sessionId,
          role: request.role,
          delegationDepth,
          startedAt: new Date(startedAt).toISOString(),
          finishedAt: new Date().toISOString(),
        },
      };
    } catch {
      // No retry, no refund of an uncertain reservation, no credentials/body in errors.
      const described = describeFailure({
        aborted: controller.signal.aborted,
        closed: this.closed,
        httpStatus,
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
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
  }
}
