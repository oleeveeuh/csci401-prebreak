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

/**
 * How a tool can affect workspace state. The classification drives the
 * default-deny checks: read-only roles may hold only 'read-only' tools, and
 * canonical writes belong to deterministic services, never to a role policy.
 * Every tool must carry exactly one class; an unclassified tool fails
 * registration (application tools) or is unknown to policy (harness tools)
 * and is denied.
 */
export const TOOL_MUTABILITY_CLASSES = [
  /** Inspects state; never writes. */
  'read-only',
  /** Writes inside one task-scoped area (e.g. research/, verification/). */
  'task-scoped-write',
  /** Writes the canonical evidence ledger or final output. Never role-facing. */
  'canonical-write',
  /** Mutates planning/workspace state the Workspace Lead owns. */
  'planning-write',
  /** Agent/session control (delegation, task tracking, messaging). */
  'control',
  /** Privileged operations (raw filesystem, shell, process/profile changes). */
  'administrative',
] as const;
export type ToolMutabilityClass = (typeof TOOL_MUTABILITY_CLASSES)[number];

/**
 * Why an authorization check refused a tool call. Recorded verbatim in the
 * denial record; the list is deliberately closed so callers can react to
 * specific causes.
 */
export const DENIAL_REASONS = [
  'role-unknown',
  'policy-missing',
  'tool-unknown',
  'tool-not-allowlisted',
  'area-outside-scope',
  'read-only-role',
  'delegation-not-permitted',
  'recorder-unavailable',
] as const;
export type DenialReason = (typeof DENIAL_REASONS)[number];

/**
 * One refused tool call. Records who/what/why — never credentials, document
 * contents, prompts, unrestricted arguments, or environment values.
 */
export interface ToolDenialRecord {
  /** ISO-8601 timestamp of the denial. */
  recordedAt: string;
  /** Task the session was working on, when the runtime knows one. */
  taskId: string | null;
  /** Session that attempted the call, when one exists (a session-start denial has none). */
  sessionId: string | null;
  /** Role as presented, even when unknown to policy. */
  role: string;
  /** Tool identifier as presented, even when unknown to policy. */
  tool: string;
  /** The tool's mutability class, or 'unknown' when it has none. */
  category: ToolMutabilityClass | 'unknown';
  /** The structured denial reason. */
  reason: DenialReason;
  /** Every record in this file is a refusal; the field exists so records stay self-describing. */
  outcome: 'denied';
}

/** Receives one record per denied tool call. Implementations must not swallow errors. */
export interface DenialRecorder {
  record(denial: ToolDenialRecord): void;
}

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
  /** How the tool may affect workspace state; required so default-deny has data. */
  mutability: ToolMutabilityClass;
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
  /** When present, the adapter attempts to parse finalText as JSON and validate it. */
  outputSchema?: z.ZodType<unknown>;
  /**
   * PB-074: optional stable correlation tag echoed on the runtime's
   * tool-loop observations (ClaudeLoopObservation.loopTag), so a caller can
   * nest a launch's turns and tool calls under that launch's execution in a
   * trace. Never sent to the provider, never logged, never validated.
   */
  loopTag?: string;
}

/**
 * Per-delegation bounds.
 *
 * A launch with an empty `toolAllowlist` is one text request: only
 * `maxOutputTokens` and `maxElapsedMs` apply. A launch with tools (PB-062)
 * is a conversation, and the loop bounds below are REQUIRED on that path —
 * every one of them stops the loop, with the usage spent so far recorded —
 * so a spending path never runs on an unset bound.
 */
export interface SubagentLimits {
  /** Maximum output tokens for the child run. */
  maxOutputTokens?: number;
  /** Maximum wall-clock time in milliseconds for the whole launch. */
  maxElapsedMs: number;
  /** Tool loop: maximum HTTP requests (turns) across the conversation. */
  maxRequests?: number;
  /** Tool loop: maximum model-requested tool calls processed (executed or denied). */
  maxToolCalls?: number;
  /** Tool loop: maximum total tokens across the conversation. */
  maxTotalTokens?: number;
  /** Tool loop: maximum estimated cost in USD across the conversation. */
  maxTotalCostUsd?: number;
}

/** A schema-validated structured result from a subagent run. */
export interface SubagentResult<T = unknown> {
  /** The final assistant text. */
  finalText: string;
  /** Parsed structured payload when the caller can parse one. */
  structured: T | undefined;
  /** Zod or JSON parse error when outputSchema was supplied but parsing failed. */
  structuredParseError?: string;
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
  /** True when elapsedMs exceeded the SubagentLimits.maxElapsedMs bound for this run. */
  elapsedLimitExceeded?: boolean;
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
    | 'permission-denied'
    | 'internal-error';
  message: string;
  sessionId?: string;
  occurredAt: string;
}

/**
 * Thrown when the permission layer refuses a role's tool call, session
 * start, or delegation. The denial has already been recorded when this is
 * thrown; the underlying tool implementation has not run.
 */
export class PermissionDeniedError extends Error {
  constructor(
    message: string,
    readonly reason: DenialReason,
    readonly denial: ToolDenialRecord,
  ) {
    super(message);
    this.name = 'PermissionDeniedError';
  }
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

/** Runtime permission wiring. All fields optional; secure defaults apply. */
export interface RuntimePermissionConfig {
  /** Role policy table; defaults to the shipped table in tool-permissions.ts. */
  roleToolPolicies?: unknown;
  /**
   * Mirror target for denial records. The runtime always keeps its own
   * in-memory log (see `denials`); when a recorder is set here, every denial
   * is forwarded to it too, and a recorder failure escalates to a
   * PermissionDeniedError with reason 'recorder-unavailable' — the denied
   * call never proceeds unrecorded.
   */
  denialRecorder?: DenialRecorder;
  /** Task identity stamped on every denial record. */
  taskId?: string;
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
   * workspace root. Must be called before run, launchSubagent, or callTool.
   * The optional task identity is stamped on permission-denial records.
   */
  start(options?: { taskId?: string }): Promise<void>;

  /**
   * Install the permission configuration. When called after start(), the
   * given policy replaces the one the runtime was built with; tools already
   * registered stay registered but keep their default-deny status until the
   * new policy allows them.
   */
  configurePermissions(config: RuntimePermissionConfig): void;

  /** The workspace root the runtime is pinned to. */
  readonly workspaceRoot: string;

  /** Register an application-owned typed tool. */
  registerTool(tool: TypedTool): void;

  /** List registered tools. */
  readonly tools: readonly TypedTool[];

  /** Every denial recorded by this runtime, in order. */
  readonly denials: readonly ToolDenialRecord[];

  /**
   * Run one agent turn with the given system prompt and task, bounded by
   * the provided limits. Returns the collected structured result.
   *
   * The role must be known to the permission policy; an unknown role or a
   * role without a policy is denied before any session starts.
   */
  run(request: {
    role: string;
    systemPrompt: string;
    task: string;
    limits: SubagentLimits;
  }): Promise<HarnessRunResult>;

  /**
   * Launch one bounded subagent. Only the Workspace Lead may call this;
   * implementations must enforce the one-level delegation limit. The child's
   * requested toolAllowlist is re-checked against the child role's policy and
   * may narrow, never exceed, it.
   */
  launchSubagent(request: SubagentRequest): Promise<SubagentResult>;

  /**
   * Execute an application-owned typed tool on behalf of a role — the
   * application-owned tool-execution boundary. Permission is re-checked
   * immediately before the tool implementation runs; a denied call never
   * reaches it. Harness-native tools (read, bash, …) are not executable
   * here; they run inside sessions.
   */
  callTool(request: {
    role: string;
    tool: string;
    input: unknown;
    sessionId?: string;
  }): Promise<unknown>;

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

/**
 * A launch the caller stopped before sending anything, because the run was
 * interrupted (Ctrl+C). A loop over fields stops at it instead of recording
 * the field as failed and counting a request that was never sent.
 */
export class LaunchInterrupted extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LaunchInterrupted';
  }
}

/**
 * True when a launch error means nothing was sent: an interrupt, or a run
 * budget refusal before the launch's first request. Such a launch is not a
 * model request and has no usage to count (code review fix).
 */
export function launchSentNothing(error: unknown): boolean {
  return (
    error instanceof LaunchInterrupted ||
    (error instanceof RunBudgetRefusal && error.usageSoFar === undefined)
  );
}

/**
 * A request refused BEFORE it was sent because the run cannot pay for it:
 * its reservation does not fit the run's remaining budget or the adapter's
 * configured request and cost caps. Unlike a per-launch limit or an oversized
 * conversation, it is the run's money that ran out, so a driver stops the run
 * as budget-exhausted rather than retrying the field (PB-071).
 */
export class RunBudgetRefusal extends HarnessRuntimeError {
  /**
   * What the launch had already sent and spent when a later request was
   * refused; absent when the refusal came before anything was sent.
   */
  readonly usageSoFar: UsageSnapshot | undefined;

  constructor(message: string, sessionId?: string, usageSoFar?: UsageSnapshot) {
    super(message, 'budget-exceeded', sessionId);
    this.name = 'RunBudgetRefusal';
    this.usageSoFar = usageSoFar;
  }
}

/**
 * A tool failure whose message is written for the model: application text
 * (never a remote site's or a library's), bounded, and saying what to do.
 * The adapter returns a tool's error as fixed text ("execution failed"),
 * because an arbitrary error message is not model-facing; this one is, so
 * the agent learns WHY (a run limit was reached) instead of retrying blind.
 */
export class ModelFacingToolError extends Error {
  /** The longest message an adapter hands the model. */
  static readonly MAX_LENGTH = 400;
  constructor(message: string) {
    super(message.slice(0, ModelFacingToolError.MAX_LENGTH));
    this.name = 'ModelFacingToolError';
  }
}
