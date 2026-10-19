/**
 * DeepSeek Harness adapter.
 *
 * The only module in the repository that imports DeepSeek Harness packages.
 * It maps the application-owned HarnessRuntime interface onto the installed
 * @deepseek-ai/dsh-sdk-client API (0.1.5-rc.2):
 *
 *   - one runtime process per project run, booted from the shipped `sdk`
 *     profile (JSON-RPC over stdio, dsh-base tool set),
 *   - workspace pinning by launching the runtime process with the project
 *     workspace as its working directory (the sandbox policy confine writes
 *     to the process cwd; see dsh-base `sandbox-policy`),
 *   - system prompts composed into the run input (profile-level persona is
 *     a profile-patch concern, not a per-run wire parameter),
 *   - typed tools registered application-side (see docs/adding-a-tool.md),
 *   - "subagent" = a dedicated bounded session; delegation depth is
 *     enforced here, and observed child sessions are recorded.
 *
 * If the harness API changes, only this module (and profile-config.ts)
 * should need to change.
 */
import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client';
import type { HarnessNotification } from '@deepseek-ai/dsh-sdk-client';
import {
  DelegationError,
  HarnessRuntimeError,
  type FailureMetadata,
  type HarnessRunResult,
  type HarnessRuntime,
  type HarnessRuntimeInfo,
  type SubagentLimits,
  type SubagentRequest,
  type SubagentResult,
  type ToolRegistry,
  type TypedTool,
  type UsageSnapshot,
} from './types.js';
import {
  HARNESS_PACKAGE_NAME,
  HARNESS_PINNED_VERSION,
  HARNESS_PROFILE,
  buildChildEnv,
  parseProfileConfig,
  type HarnessProfileConfig,
  type HarnessProfileConfigInput,
} from './profile-config.js';
import { type NoDelegationPatchFile, writeNoDelegationPatch } from './no-delegation-patch.js';

/** Delegation is capped at one level beneath the Workspace Lead. */
export const ONE_LEVEL_DELEGATION_DEPTH = 1;

/** Simple typed-tool registry shared by all runtime implementations. */
export class PrebreakToolRegistry implements ToolRegistry {
  private readonly byName = new Map<string, TypedTool>();

  register(tool: TypedTool): void {
    if (this.byName.has(tool.name)) {
      throw new HarnessRuntimeError(
        `tool "${tool.name}" is already registered`,
        'validation-failed',
      );
    }
    // Sanity-check that both schemas behave like Zod schemas now, so a
    // malformed tool fails at registration rather than mid-run. Full schema
    // correctness is pinned by each tool's own tests.
    for (const schema of [tool.inputSchema, tool.outputSchema]) {
      if (typeof schema.safeParse !== 'function') {
        throw new HarnessRuntimeError(
          `tool "${tool.name}" has a schema without safeParse (expected a Zod schema)`,
          'validation-failed',
        );
      }
    }
    this.byName.set(tool.name, tool);
  }

  get(name: string): TypedTool | undefined {
    return this.byName.get(name);
  }

  list(): readonly TypedTool[] {
    return [...this.byName.values()];
  }
}

interface RuntimeSessionInfo {
  sessionId: string;
  role: string;
  delegationDepth: number;
  startedAt: string;
}

/**
 * Extract observable usage from a run: elapsed time, tool-call count, and
 * token totals when the runtime reports them on session events. Token
 * accounting is best-effort in 0.1.5-rc.2 and stays optional everywhere
 * downstream.
 */
export function extractUsage(
  events: ReadonlyArray<Record<string, unknown>>,
  startedAtMs: number,
): UsageSnapshot {
  let toolCalls = 0;
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  for (const event of events) {
    const type = event['type'];
    if (typeof type === 'string' && type.includes('tool')) {
      toolCalls += 1;
    }
    const usage = event['usage'];
    if (usage !== null && typeof usage === 'object') {
      const u = usage as Record<string, unknown>;
      for (const [key, target] of [
        ['input_tokens', 'in'],
        ['inputTokens', 'in'],
        ['output_tokens', 'out'],
        ['outputTokens', 'out'],
      ] as const) {
        const value = u[key];
        if (typeof value === 'number' && Number.isFinite(value)) {
          if (target === 'in') {
            inputTokens = Math.max(inputTokens ?? 0, value);
          } else {
            outputTokens = Math.max(outputTokens ?? 0, value);
          }
        }
      }
    }
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    toolCalls,
    elapsedMs: Math.max(0, Math.round(Date.now() - startedAtMs)),
  };
}

/** Collect the child sessions a run delegated to, from subagent notifications. */
export function collectChildSessionIds(
  notifications: readonly HarnessNotification[],
  sessionId: string,
): string[] {
  const children: string[] = [];
  for (const notification of notifications) {
    if (notification.method !== 'subagent.started') {
      continue;
    }
    const parent = notification.params['parentSessionId'];
    const child = notification.params['childSessionId'];
    if (parent === sessionId && typeof child === 'string') {
      children.push(child);
    }
  }
  return children;
}

/**
 * Compose the prompt sent for one run: system prompt first, then the task.
 * The profile owns the deployment persona; this composition adds the
 * role-specific instruction block for the run.
 */
export function composePrompt(systemPrompt: string, task: string): string {
  return `${systemPrompt.trim()}\n\n---\n\n${task.trim()}`;
}

/** The DeepSeek Harness implementation of HarnessRuntime. */
export class DeepSeekHarnessRuntime implements HarnessRuntime {
  private client: DeepSeekHarness | undefined;
  private readonly config: HarnessProfileConfig;
  private readonly registry: ToolRegistry = new PrebreakToolRegistry();
  private readonly sessions: RuntimeSessionInfo[] = [];
  private startedOnce = false;
  private closed = false;
  /** The no-delegation profile patch this runtime launched with (PB-017). */
  private delegationPatch: NoDelegationPatchFile | undefined;

  constructor(
    config: HarnessProfileConfigInput,
    /** Injectable for tests; production resolves the installed CLI. */
    clientFactory?: (config: HarnessProfileConfig) => DeepSeekHarness,
  ) {
    this.config = parseProfileConfig(config);
    this.clientFactory = clientFactory ?? ((c) => this.defaultClientFactory(c));
  }

  private readonly clientFactory: (config: HarnessProfileConfig) => DeepSeekHarness;

  private defaultClientFactory(config: HarnessProfileConfig): DeepSeekHarness {
    // PB-017: sessions in this runtime get no tool that starts another agent.
    // The Workspace Lead launches each specialist as its own session, so
    // nothing here needs them; see no-delegation-patch.ts.
    this.delegationPatch ??= writeNoDelegationPatch();
    return new DeepSeekHarness({
      profile: HARNESS_PROFILE,
      patches: [this.delegationPatch.path],
      ...(config.dshHome !== undefined ? { dshHome: config.dshHome } : {}),
      cwd: config.workspaceRoot,
      // The runtime process runs IN the workspace so the harness sandbox
      // (`workspaceRoot: process.cwd()`) confines writes to it.
      processCwd: config.workspaceRoot,
      provider: config.provider,
      model: config.model,
      ...(config.maxOutputTokens !== undefined ? { maxTokens: config.maxOutputTokens } : {}),
      env: buildChildEnv(config),
      initializeTimeoutMs: config.initializeTimeoutMs,
    });
  }

  get info(): HarnessRuntimeInfo {
    return {
      packageName: HARNESS_PACKAGE_NAME,
      packageVersion: HARNESS_PINNED_VERSION,
      profile: HARNESS_PROFILE,
    };
  }

  get workspaceRoot(): string {
    return this.config.workspaceRoot;
  }

  get tools(): readonly TypedTool[] {
    return this.registry.list();
  }

  registerTool(tool: TypedTool): void {
    this.registry.register(tool);
  }

  async start(): Promise<void> {
    if (this.closed) {
      throw new HarnessRuntimeError('runtime is closed', 'harness-unavailable');
    }
    if (this.client !== undefined) {
      return;
    }
    const client = this.clientFactory(this.config);
    try {
      await client.start();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      if (!this.startedOnce && /credential|api[_ ]?key|unauthorized|401/i.test(message)) {
        throw new HarnessRuntimeError(
          `harness runtime failed to initialize: ${message}. ` +
            'Live runs need a DeepSeek API key (see .env.example). Tests use the mock runtime instead.',
          'credential-missing',
        );
      }
      throw new HarnessRuntimeError(
        `harness runtime failed to initialize: ${message}`,
        'harness-unavailable',
      );
    }
    this.client = client;
    this.startedOnce = true;
  }

  async run(request: {
    role: string;
    systemPrompt: string;
    task: string;
    limits: SubagentLimits;
  }): Promise<HarnessRunResult> {
    const harness = this.requireClient();
    const startedAtMs = Date.now();
    const startedAt = new Date(startedAtMs).toISOString();
    const harnessSession = harness.session();
    const info: RuntimeSessionInfo = {
      sessionId: harnessSession.id,
      role: request.role,
      delegationDepth: 0,
      startedAt,
    };
    this.sessions.push(info);
    try {
      const result = await harnessSession.run(composePrompt(request.systemPrompt, request.task));
      const usage = extractUsage(
        result.events as unknown as Record<string, unknown>[],
        startedAtMs,
      );
      return {
        finalText: result.finalResponse,
        sessionId: result.sessionId,
        childSessionIds: collectChildSessionIds(result.notifications, result.sessionId),
        usage: clampElapsed(usage, request.limits),
        metadata: {
          sessionId: result.sessionId,
          role: request.role,
          delegationDepth: 0,
          startedAt,
          finishedAt: new Date().toISOString(),
        },
      };
    } catch (cause) {
      const failure: FailureMetadata = {
        kind: /credential|api[_ ]?key|unauthorized|401/i.test(String(cause))
          ? 'credential-missing'
          : 'harness-unavailable',
        message: cause instanceof Error ? cause.message : String(cause),
        sessionId: harnessSession.id,
        occurredAt: new Date().toISOString(),
      };
      throw new HarnessRuntimeError(
        `run failed on session ${failure.sessionId}: ${failure.message}`,
        failure.kind,
        failure.sessionId,
      );
    }
  }

  async launchSubagent(request: SubagentRequest): Promise<SubagentResult> {
    if (request.delegationDepth !== ONE_LEVEL_DELEGATION_DEPTH) {
      throw new DelegationError(
        `delegation depth ${request.delegationDepth} is not permitted: subagents run at ` +
          `exactly depth ${ONE_LEVEL_DELEGATION_DEPTH} (one level beneath the Workspace Lead)`,
      );
    }
    const harness = this.requireClient();
    const startedAtMs = Date.now();
    const harnessSession = harness.session();
    this.sessions.push({
      sessionId: harnessSession.id,
      role: request.role,
      delegationDepth: request.delegationDepth,
      startedAt: new Date(startedAtMs).toISOString(),
    });
    try {
      const result = await harnessSession.run(composePrompt(request.systemPrompt, request.task));
      return {
        finalText: result.finalResponse,
        structured: undefined,
        sessionId: result.sessionId,
        childSessionIds: collectChildSessionIds(result.notifications, result.sessionId),
        usage: clampElapsed(
          extractUsage(result.events as unknown as Record<string, unknown>[], startedAtMs),
          request.limits,
        ),
      };
    } catch (cause) {
      throw new HarnessRuntimeError(
        `subagent "${request.role}" failed: ${cause instanceof Error ? cause.message : String(cause)}`,
        'subagent-failed',
        harnessSession.id,
      );
    }
  }

  /** Sessions observed by this runtime, for run records and auditing. */
  observedSessions(): readonly RuntimeSessionInfo[] {
    return this.sessions;
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    const client = this.client;
    this.client = undefined;
    try {
      if (client !== undefined) {
        await client.close();
      }
    } finally {
      this.delegationPatch?.remove();
      this.delegationPatch = undefined;
    }
  }

  private requireClient(): DeepSeekHarness {
    if (this.closed || this.client === undefined) {
      throw new HarnessRuntimeError(
        'runtime is not started; call start() before running agents',
        'harness-unavailable',
      );
    }
    return this.client;
  }
}

function clampElapsed(usage: UsageSnapshot, limits: SubagentLimits): UsageSnapshot {
  if (limits.maxElapsedMs > 0 && usage.elapsedMs > limits.maxElapsedMs) {
    // Record, do not truncate: the fact that a bound was exceeded is audit data.
    return { ...usage, elapsedMs: usage.elapsedMs };
  }
  return usage;
}
