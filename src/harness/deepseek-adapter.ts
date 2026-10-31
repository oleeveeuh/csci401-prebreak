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
import type { z } from 'zod';
import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client';
import type { HarnessNotification } from '@deepseek-ai/dsh-sdk-client';
import {
  DelegationError,
  HarnessRuntimeError,
  PermissionDeniedError,
  TOOL_MUTABILITY_CLASSES,
  type DenialReason,
  type FailureMetadata,
  type HarnessRunResult,
  type HarnessRuntime,
  type HarnessRuntimeInfo,
  type RuntimePermissionConfig,
  type SubagentLimits,
  type SubagentRequest,
  type SubagentResult,
  type ToolDenialRecord,
  type ToolMutabilityClass,
  type ToolRegistry,
  type TypedTool,
  type UsageSnapshot,
} from './types.js';
import {
  KnownRoles,
  LEAD_ROLE,
  PermissionPolicy,
  defaultRoleToolPolicies,
} from './tool-permissions.js';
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
import { type AnthropicRoutePatchFile, writeAnthropicRoutePatch } from './anthropic-route-patch.js';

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
    // Fail closed on a missing mutability class: an unclassified tool would
    // be invisible to the default-deny checks. TypeScript rejects it at
    // compile time; this re-check covers callers building tools dynamically.
    if (!TOOL_MUTABILITY_CLASSES.includes(tool.mutability)) {
      throw new HarnessRuntimeError(
        `tool "${tool.name}" has no valid mutability classification; ` +
          `expected one of ${TOOL_MUTABILITY_CLASSES.join(', ')}`,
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

/**
 * The permission engine both runtime implementations share: one parsed
 * policy, one denial log, one optional mirror recorder. All fail-closed
 * paths end here — a denial is always recorded first (the mirror recorder
 * failing escalates to 'recorder-unavailable'), and only then thrown.
 */
export class RuntimePermissionController {
  private policy: PermissionPolicy;
  private recorder: RuntimePermissionConfig['denialRecorder'];
  private taskId: string | null;
  private readonly denialLog: ToolDenialRecord[] = [];
  /** Live-mutated map so tools registered after construction are classifiable. */
  private readonly applicationToolClasses: Record<string, ToolMutabilityClass> = {};

  constructor(roleToolPolicies?: unknown, taskId?: string) {
    // The class map is shared by reference: tools registered later become
    // classifiable without rebuilding the policy.
    this.policy = PermissionPolicy.create(
      roleToolPolicies ?? defaultRoleToolPolicies(),
      this.applicationToolClasses,
    );
    this.recorder = undefined;
    this.taskId = taskId ?? null;
  }

  /** Apply new wiring; a policy replacement re-validates the whole table. */
  configure(config: RuntimePermissionConfig): void {
    if (config.roleToolPolicies !== undefined) {
      this.policy = PermissionPolicy.create(config.roleToolPolicies, this.applicationToolClasses);
    }
    if (config.denialRecorder !== undefined) {
      this.recorder = config.denialRecorder;
    }
    if (config.taskId !== undefined) {
      this.taskId = config.taskId;
    }
  }

  /** Called on every tool registration so policy can classify the tool. */
  registerApplicationTool(tool: TypedTool): void {
    this.applicationToolClasses[tool.name] = tool.mutability;
  }

  /** Every denial recorded so far, in order (always populated). */
  get denials(): readonly ToolDenialRecord[] {
    return this.denialLog;
  }

  /** The parsed policy, for read-only inspection by callers. */
  get activePolicy(): PermissionPolicy {
    return this.policy;
  }

  /** Record a denial, then mirror it. A failing mirror escalates (fail closed). */
  record(denial: ToolDenialRecord): void {
    this.denialLog.push(denial);
    if (this.recorder !== undefined) {
      try {
        this.recorder.record(denial);
      } catch (cause) {
        throw new PermissionDeniedError(
          `denial of tool "${denial.tool}" for role "${denial.role}" could not be recorded: ` +
            `${cause instanceof Error ? cause.message : String(cause)}`,
          'recorder-unavailable',
          denial,
        );
      }
    }
  }

  /** Build, record, and throw a denial. The recorder-failure reason wins when the mirror fails. */
  deny(
    role: string,
    tool: string,
    reason: DenialReason,
    category: ToolMutabilityClass | 'unknown',
    sessionId?: string,
  ): never {
    const denial: ToolDenialRecord = {
      recordedAt: new Date().toISOString(),
      taskId: this.taskId,
      sessionId: sessionId ?? null,
      role,
      tool,
      category,
      reason,
      outcome: 'denied',
    };
    this.record(denial);
    throw new PermissionDeniedError(
      `role "${role}" is not permitted to use tool "${tool}" (${reason})`,
      reason,
      denial,
    );
  }

  /**
   * Session-start gate: the role must be known and have a policy. Returns
   * the session's filtered tool allowlist (exactly the role's policy allowlist).
   */
  authorizeSession(role: string, sessionId?: string): readonly string[] {
    if (!KnownRoles.safeParse(role).success) {
      this.deny(role, '(session)', 'role-unknown', 'unknown', sessionId);
    }
    if (!this.policy.knowsRole(role)) {
      this.deny(role, '(session)', 'policy-missing', 'unknown', sessionId);
    }
    return this.policy.toolsFor(role);
  }

  /**
   * Delegation gate for a requested child: the child role must be known, a
   * non-lead role (there is exactly one lead per run), and its requested
   * allowlist may narrow — never exceed — the role's policy allowlist.
   */
  authorizeDelegation(request: SubagentRequest): readonly string[] {
    const allowed = this.authorizeSession(request.role);
    if (request.role === LEAD_ROLE) {
      this.deny(request.role, 'subagent', 'delegation-not-permitted', 'control');
    }
    for (const tool of request.toolAllowlist) {
      const decision = this.policy.check(request.role, tool);
      if (!decision.allowed) {
        this.deny(request.role, tool, decision.reason, decision.category);
      }
    }
    return allowed;
  }

  /**
   * The tool-execution gate: check permission first, then execute. A denied
   * call never reaches the handler; an unknown tool is refused before lookup.
   */
  async executeAuthorized(
    registry: ToolRegistry,
    request: { role: string; tool: string; input: unknown; sessionId?: string },
  ): Promise<unknown> {
    const decision = this.policy.check(request.role, request.tool);
    if (!decision.allowed) {
      this.deny(request.role, request.tool, decision.reason, decision.category, request.sessionId);
    }
    const registered = registry.get(request.tool);
    if (registered === undefined) {
      // Permission allowed it, so this is a wiring error, not a denial:
      // harness-native tools are not executable in-process.
      throw new HarnessRuntimeError(
        `tool "${request.tool}" is not an application-executable tool ` +
          '(harness-native tools run inside sessions)',
        'validation-failed',
      );
    }
    if (registered.execute === undefined) {
      throw new HarnessRuntimeError(
        `tool "${request.tool}" has no in-process implementation`,
        'validation-failed',
      );
    }
    return await registered.execute(request.input);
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
  private readonly permissions: RuntimePermissionController;
  private readonly sessions: RuntimeSessionInfo[] = [];
  private startedOnce = false;
  private closed = false;
  /** The no-delegation profile patch this runtime launched with (PB-017). */
  private delegationPatch: NoDelegationPatchFile | undefined;
  /** The Anthropic llm-pi-ai route patch; config-only, inert unless selected. */
  private anthropicRoutePatch: AnthropicRoutePatchFile | undefined;

  constructor(
    config: HarnessProfileConfigInput,
    /** Injectable for tests; production resolves the installed CLI. */
    clientFactory?: (config: HarnessProfileConfig) => DeepSeekHarness,
    /** Permission wiring; defaults to the shipped role policy table. */
    permissionConfig?: RuntimePermissionConfig,
  ) {
    this.config = parseProfileConfig(config);
    this.permissions = new RuntimePermissionController(permissionConfig?.roleToolPolicies);
    this.permissions.configure(permissionConfig ?? {});
    this.clientFactory = clientFactory ?? ((c) => this.defaultClientFactory(c));
  }

  private readonly clientFactory: (config: HarnessProfileConfig) => DeepSeekHarness;

  private defaultClientFactory(config: HarnessProfileConfig): DeepSeekHarness {
    // PB-017: sessions in this runtime get no tool that starts another agent.
    // The Workspace Lead launches each specialist as its own session, so
    // nothing here needs them; see no-delegation-patch.ts.
    this.delegationPatch ??= writeNoDelegationPatch();
    // The Anthropic route for the multi-provider adapter is mounted only when
    // this run selects provider 'anthropic': config-only, and it names
    // ANTHROPIC_API_KEY as a credential reference — the secret itself reaches
    // the child only through the profile-config env allowlist, never through
    // this file. DeepSeek-route runs carry only the delegation patch.
    const patches: string[] = [this.delegationPatch.path];
    if (config.provider === 'anthropic') {
      this.anthropicRoutePatch ??= writeAnthropicRoutePatch();
      patches.push(this.anthropicRoutePatch.path);
    }
    return new DeepSeekHarness({
      profile: HARNESS_PROFILE,
      patches,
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

  get denials(): readonly ToolDenialRecord[] {
    return this.permissions.denials;
  }

  configurePermissions(config: RuntimePermissionConfig): void {
    this.permissions.configure(config);
  }

  registerTool(tool: TypedTool): void {
    this.registry.register(tool);
    this.permissions.registerApplicationTool(tool);
  }

  async start(options?: { taskId?: string }): Promise<void> {
    if (this.closed) {
      throw new HarnessRuntimeError('runtime is closed', 'harness-unavailable');
    }
    if (options?.taskId !== undefined) {
      this.permissions.configure({ taskId: options.taskId });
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
        const keyHint =
          this.config.provider === 'anthropic'
            ? `an ANTHROPIC_API_KEY for the selected provider 'anthropic'`
            : 'a DeepSeek API key';
        throw new HarnessRuntimeError(
          `harness runtime failed to initialize: ${message}. ` +
            `Live runs need ${keyHint} (see .env.example). Tests use the mock runtime instead.`,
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
    // Fail closed before any session exists: an unknown or policy-less role
    // never reaches the harness. The gate returns the role's filtered tool
    // allowlist; exposing it per-session inside the model loop is a harness
    // capability this adapter documents as a residual risk (see
    // docs/tool-permissions.md).
    this.permissions.authorizeSession(request.role);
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
    // Delegation permission gate: child role known, not a lead itself, and
    // its allowlist narrows the role policy. Denied before any session starts.
    this.permissions.authorizeDelegation(request);
    const startedAtMs = Date.now();
    const harnessSession = harness.session();
    this.sessions.push({
      sessionId: harnessSession.id,
      role: request.role,
      delegationDepth: request.delegationDepth,
      startedAt: new Date(startedAtMs).toISOString(),
    });
    try {
      // request.limits.maxOutputTokens and request.toolAllowlist are accepted by the
      // interface but neither enforced nor forwarded: HarnessSession.run() accepts only
      // onNotification (see node_modules/@deepseek-ai/dsh-sdk-client api.d.ts RunOptions).
      const result = await harnessSession.run(composePrompt(request.systemPrompt, request.task));
      return {
        finalText: result.finalResponse,
        ...parseStructured(result.finalResponse, request.outputSchema),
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

  async callTool(request: {
    role: string;
    tool: string;
    input: unknown;
    sessionId?: string;
  }): Promise<unknown> {
    this.requireClient();
    return await this.permissions.executeAuthorized(this.registry, request);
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
      this.anthropicRoutePatch?.remove();
      this.anthropicRoutePatch = undefined;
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

export function clampElapsed(usage: UsageSnapshot, limits: SubagentLimits): UsageSnapshot {
  if (limits.maxElapsedMs > 0 && usage.elapsedMs > limits.maxElapsedMs) {
    return { ...usage, elapsedLimitExceeded: true };
  }
  return usage;
}

/** Regex matching a complete ```json or ``` fence block, no prose before or after. */
const CODE_FENCE_RE = /^```(?:json)?\r?\n([\s\S]*)\r?\n```\s*$/;

/**
 * Parse finalText as JSON and validate it against schema.
 * Strips at most one leading ```json or ``` fence before parsing.
 * Prose before or after the fence counts as a parse failure.
 * Never throws.
 */
function parseStructured<T>(
  text: string,
  schema: z.ZodType<T> | undefined,
): { structured: T | undefined; structuredParseError?: string } {
  if (schema === undefined) return { structured: undefined };
  const trimmed = text.trim();
  const fenceMatch = CODE_FENCE_RE.exec(trimmed);
  const candidate = fenceMatch?.[1] ?? trimmed;
  let raw: unknown;
  try {
    raw = JSON.parse(candidate);
  } catch (err) {
    return {
      structured: undefined,
      structuredParseError: `JSON parse failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const result = schema.safeParse(raw);
  if (result.success) return { structured: result.data };
  return { structured: undefined, structuredParseError: result.error.message };
}
