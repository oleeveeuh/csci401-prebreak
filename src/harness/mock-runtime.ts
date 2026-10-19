/**
 * Credential-free mock implementation of the application-owned
 * HarnessRuntime interface. It exists so tests and demos never need a live
 * model: it records every call, enforces the same delegation and
 * permission rules as the real adapter (shared RuntimePermissionController),
 * and returns a canned structured payload for each run.
 */
import {
  DelegationError,
  HarnessRuntimeError,
  type HarnessRunResult,
  type HarnessRuntimeInfo,
  type RuntimePermissionConfig,
  type SubagentRequest,
  type SubagentResult,
  type ToolDenialRecord,
  type TypedTool,
} from './types.js';
import {
  ONE_LEVEL_DELEGATION_DEPTH,
  PrebreakToolRegistry,
  RuntimePermissionController,
} from './deepseek-adapter.js';
import { HARNESS_PROFILE, HARNESS_PINNED_VERSION, HARNESS_PACKAGE_NAME } from './profile-config.js';

/** The canned payload run()/launchSubagent() return as structured output. */
export interface MockRunPayload {
  echo: {
    role: string;
    task: string;
    systemPrompt: string;
  };
  delegationDepth: number;
}

/** Bookkeeping of every run launched against the mock. */
export interface MockRunRecord {
  role: string;
  delegationDepth: number;
  systemPrompt: string;
  task: string;
}

export class MockHarnessRuntime {
  private readonly registry = new PrebreakToolRegistry();
  private readonly permissions: RuntimePermissionController;
  private readonly runs: MockRunRecord[] = [];
  private sessionCounter = 0;
  private started = false;
  private closed = false;
  private readonly startedAtMs = Date.now();

  constructor(
    readonly workspaceRoot: string,
    /** Permission wiring; defaults to the shipped role policy table. */
    permissionConfig: RuntimePermissionConfig = {},
  ) {
    this.permissions = new RuntimePermissionController(permissionConfig.roleToolPolicies);
    this.permissions.configure(permissionConfig);
  }

  get info(): HarnessRuntimeInfo {
    return {
      packageName: HARNESS_PACKAGE_NAME,
      packageVersion: HARNESS_PINNED_VERSION,
      profile: HARNESS_PROFILE,
    };
  }

  get tools(): readonly TypedTool[] {
    return this.registry.list();
  }

  get denials(): readonly ToolDenialRecord[] {
    return this.permissions.denials;
  }

  /** Every run launched against this mock, in order. */
  get launchedRuns(): readonly MockRunRecord[] {
    return this.runs;
  }

  registerTool(tool: TypedTool): void {
    this.registry.register(tool);
    this.permissions.registerApplicationTool(tool);
  }

  configurePermissions(config: RuntimePermissionConfig): void {
    this.permissions.configure(config);
  }

  async start(options?: { taskId?: string }): Promise<void> {
    if (this.closed) {
      throw new HarnessRuntimeError('mock runtime is closed', 'harness-unavailable');
    }
    if (options?.taskId !== undefined) {
      this.permissions.configure({ taskId: options.taskId });
    }
    this.started = true;
  }

  private requireStarted(): void {
    if (!this.started || this.closed) {
      throw new HarnessRuntimeError(
        'mock runtime is not started; call start() first',
        'harness-unavailable',
      );
    }
  }

  async run(request: {
    role: string;
    systemPrompt: string;
    task: string;
    limits: { maxElapsedMs: number };
  }): Promise<HarnessRunResult> {
    this.requireStarted();
    // Same session gate as the adapter: an unknown or policy-less role is
    // denied before any session is recorded.
    this.permissions.authorizeSession(request.role);
    this.runs.push({
      role: request.role,
      delegationDepth: 0,
      systemPrompt: request.systemPrompt,
      task: request.task,
    });
    const sessionId = `mock-session-${(this.sessionCounter += 1)}`;
    return {
      finalText: `mock response for role ${request.role}`,
      sessionId,
      childSessionIds: [],
      usage: { toolCalls: 0, elapsedMs: Math.max(0, Date.now() - this.startedAtMs) },
      metadata: {
        sessionId,
        role: request.role,
        delegationDepth: 0,
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
      },
    };
  }

  async launchSubagent(request: SubagentRequest): Promise<SubagentResult> {
    this.requireStarted();
    if (request.delegationDepth !== ONE_LEVEL_DELEGATION_DEPTH) {
      throw new DelegationError(
        `mock enforces the same rule as the adapter: depth must be ${ONE_LEVEL_DELEGATION_DEPTH}`,
      );
    }
    // Same delegation gate as the adapter: child role known, not a lead,
    // allowlist narrows the role policy.
    this.permissions.authorizeDelegation(request);
    this.runs.push({
      role: request.role,
      delegationDepth: request.delegationDepth,
      systemPrompt: request.systemPrompt,
      task: request.task,
    });
    const sessionId = `mock-subagent-${(this.sessionCounter += 1)}`;
    const payload: MockRunPayload = {
      echo: { role: request.role, task: request.task, systemPrompt: request.systemPrompt },
      delegationDepth: request.delegationDepth,
    };
    const finalText = JSON.stringify(payload);
    const usage = { toolCalls: 0, elapsedMs: Math.max(0, Date.now() - this.startedAtMs) };
    if (request.outputSchema !== undefined) {
      // Validate the canned payload directly (no JSON round-trip): the real
      // adapter parses finalText from a live model response; the mock skips
      // that step since the payload is already a known object.
      const parsed = request.outputSchema.safeParse(payload);
      return {
        finalText,
        structured: parsed.success ? parsed.data : undefined,
        ...(parsed.success ? {} : { structuredParseError: parsed.error.message }),
        sessionId,
        childSessionIds: [],
        usage,
      };
    }
    return {
      finalText,
      structured: payload,
      sessionId,
      childSessionIds: [],
      usage,
    };
  }

  async callTool(request: {
    role: string;
    tool: string;
    input: unknown;
    sessionId?: string;
  }): Promise<unknown> {
    this.requireStarted();
    return await this.permissions.executeAuthorized(this.registry, request);
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}
