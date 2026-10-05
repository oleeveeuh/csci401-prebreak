/**
 * Credential-free mock implementation of the application-owned
 * HarnessRuntime interface. It exists so tests and demos never need a live
 * model: it records every call, enforces the same delegation rules as the
 * real adapter, and returns a canned structured payload for each run.
 */
import {
  DelegationError,
  HarnessRuntimeError,
  type HarnessRunResult,
  type HarnessRuntimeInfo,
  type SubagentRequest,
  type SubagentResult,
  type TypedTool,
} from './types.js';
import { ONE_LEVEL_DELEGATION_DEPTH, PrebreakToolRegistry } from './deepseek-adapter.js';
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
  private readonly runs: MockRunRecord[] = [];
  private sessionCounter = 0;
  private started = false;
  private closed = false;
  private readonly startedAtMs = Date.now();

  constructor(readonly workspaceRoot: string) {}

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

  /** Every run launched against this mock, in order. */
  get launchedRuns(): readonly MockRunRecord[] {
    return this.runs;
  }

  registerTool(tool: TypedTool): void {
    this.registry.register(tool);
  }

  async start(): Promise<void> {
    if (this.closed) {
      throw new HarnessRuntimeError('mock runtime is closed', 'harness-unavailable');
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
    this.runs.push({
      role: request.role,
      delegationDepth: request.delegationDepth,
      systemPrompt: request.systemPrompt,
      task: request.task,
    });
    const sessionId = `mock-subagent-${(this.sessionCounter += 1)}`;
    const structured: MockRunPayload = {
      echo: { role: request.role, task: request.task, systemPrompt: request.systemPrompt },
      delegationDepth: request.delegationDepth,
    };
    return {
      finalText: JSON.stringify(structured),
      structured,
      sessionId,
      childSessionIds: [],
      usage: { toolCalls: 0, elapsedMs: Math.max(0, Date.now() - this.startedAtMs) },
    };
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}
