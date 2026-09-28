/**
 * Application-owned harness interface.
 *
 * Everything in src/harness may import DeepSeek Harness packages; nothing
 * else in this repository may. The rest of the application depends only on
 * the interfaces in this file, which keeps a future harness replacement to a
 * single-module change.
 *
 * The interface is shaped by what the pipeline needs, not by any particular
 * harness API; concrete adapters translate. Adapters must not invent
 * harness methods that do not exist in the installed package.
 */
import type { z } from 'zod';

/** Metadata about the harness runtime backing a run. */
export interface HarnessRuntimeInfo {
  /** Runtime package name, e.g. "@deepseek-ai/dsh". */
  packageName: string;
  /** Exact runtime package version, e.g. "0.1.5-rc.2". */
  packageVersion: string;
  /** Profile the runtime booted, e.g. "sdk". */
  profile: string;
}

/**
 * A typed tool the application exposes to agents.
 *
 * Note: defining a TypedTool here registers it with the application's tool
 * inventory and validates its schemas. Exposing a brand-new *executable*
 * tool to the model requires a harness plugin row (see
 * docs/adding-a-tool.md); deterministic tools are shell-backed today.
 */
export interface TypedTool {
  /** Tool name as the model will see it (snake_case by harness convention). */
  name: string;
  /** One-paragraph description for the model. */
  description: string;
  /** Validated input schema. */
  inputSchema: z.ZodType<unknown>;
  /** Validated output schema. */
  outputSchema: z.ZodType<unknown>;
  /**
   * Deterministic implementation, when the tool is executable in-process.
   * Shell-backed tools run through the harness shell tool instead.
   */
  execute?: (input: unknown) => Promise<unknown>;
}

/** Registry of application-owned typed tools. */
export interface ToolRegistry {
  register(tool: TypedTool): void;
  get(name: string): TypedTool | undefined;
  list(): readonly TypedTool[];
}

/** A request to launch one bounded subagent. */
export interface SubagentRequest {
  /** Role label recorded in metadata (e.g. "zoning-scout"). */
  role: string;
  /** The system-prompt text for the subagent. */
  systemPrompt: string;
  /** The task text for the subagent. */
  task: string;
  /** Delegation depth of the child: 1 when launched by the Workspace Lead. */
  delegationDepth: number;
  /** Tools the child may use (policy; see tool-permissions.ts). */
  toolAllowlist: readonly string[];
  /** Hard bounds for this delegation. */
  limits: SubagentLimits;
}

/** Per-delegation bounds. */
export interface SubagentLimits {
  /** Maximum output tokens for the child run. */
  maxOutputTokens?: number;
  /** Maximum wall-clock time in milliseconds. */
  maxElapsedMs: number;
}

/** A schema-validated structured result from a subagent run. */
export interface SubagentResult<T = unknown> {
  /** The final assistant text. */
  finalText: string;
  /** Parsed structured payload when the caller can parse one. */
  structured: T | undefined;
  /** Session the child ran on. */
  sessionId: string;
  /** Observed child sessions spawned beneath this run, if any. */
  childSessionIds: string[];
  usage: UsageSnapshot;
}

/** Observable usage for a run. Token fields are present only when the runtime reports them. */
export interface UsageSnapshot {
  inputTokens?: number;
  outputTokens?: number;
  toolCalls: number;
  elapsedMs: number;
  estimatedCostUsd?: number;
}

/** Metadata for a completed or failed session. */
export interface SessionMetadata {
  sessionId: string;
  role: string;
  delegationDepth: number;
  startedAt: string;
  finishedAt: string | undefined;
}

/** Structured failure metadata. */
export interface FailureMetadata {
  kind:
    | 'harness-unavailable'
    | 'credential-missing'
    | 'budget-exceeded'
    | 'validation-failed'
    | 'workspace-error'
    | 'subagent-failed'
    | 'internal-error';
  message: string;
  sessionId?: string;
  occurredAt: string;
}

/** The result of one completed run. */
export interface HarnessRunResult {
  finalText: string;
  sessionId: string;
  /** Child sessions observed during the run (subagent delegations). */
  childSessionIds: string[];
  usage: UsageSnapshot;
  metadata: SessionMetadata;
}

/**
 * The harness-independent runtime every part of the application programs
 * against. Implemented for DeepSeek Harness in deepseek-adapter.ts and by a
 * credential-free mock in mock-runtime.ts.
 */
export interface HarnessRuntime {
  /** Information about the backing runtime implementation. */
  readonly info: HarnessRuntimeInfo;

  /**
   * Start (or attach to) the runtime for a project run pinned to the given
   * workspace root. Must be called before run or launchSubagent.
   */
  start(): Promise<void>;

  /** The workspace root the runtime is pinned to. */
  readonly workspaceRoot: string;

  /** Register an application-owned typed tool. */
  registerTool(tool: TypedTool): void;

  /** List registered tools. */
  readonly tools: readonly TypedTool[];

  /**
   * Run one agent turn with the given system prompt and task, bounded by
   * the provided limits. Returns the collected structured result.
   */
  run(request: {
    role: string;
    systemPrompt: string;
    task: string;
    limits: SubagentLimits;
  }): Promise<HarnessRunResult>;

  /**
   * Launch one bounded subagent. Only the Workspace Lead may call this;
   * implementations must enforce the one-level delegation limit.
   */
  launchSubagent(request: SubagentRequest): Promise<SubagentResult>;

  /** Shut the runtime down. Idempotent. */
  close(): Promise<void>;
}

/** Error thrown for delegation-policy violations. */
export class DelegationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DelegationError';
  }
}

/** Error thrown when the runtime cannot start or a run fails terminally. */
export class HarnessRuntimeError extends Error {
  constructor(
    message: string,
    readonly kind: FailureMetadata['kind'],
    readonly sessionId?: string,
  ) {
    super(message);
    this.name = 'HarnessRuntimeError';
  }
}
