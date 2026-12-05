/** Content-safe diagnostics for both paid model paths used by evaluation. */
import type { PassageSupportRequest, PassageSupportReviewer } from '../evidence/verify-claims.js';
import { supportReviewFailureOf } from '../evidence/verify-claims.js';
import type { ClaudeLoopObservation } from '../harness/claude-adapter.js';
import type { SubagentRequest, SubagentResult, UsageSnapshot } from '../harness/types.js';
import {
  emitEvent,
  normalizeFailure,
  type DiagnosticRecorder,
  type GenerationContent,
} from './diagnostics.js';

export type EvaluationModelCallType = 'synthesis' | 'support-review';

export interface ModelCallObserverOptions {
  recorder: DiagnosticRecorder;
  model: string;
  getRunId: () => string | undefined;
  getTaskId?: () => string | undefined;
  redactRoots?: readonly string[];
  /**
   * Deliver each call's prompt and reply through the recorder's opt-in
   * content channel (`DiagnosticRecorder.recordGeneration`). The regular
   * diagnostic events stay content-free either way; recorders without the
   * channel receive nothing.
   */
  captureContent?: boolean;
  /** Test clock; production uses wall time for diagnostic timing only. */
  now?: () => number;
}

/** Deliver one content payload to the opt-in channel; never affects the run. */
const deliverContent = (options: ModelCallObserverOptions, content: GenerationContent): void => {
  if (options.captureContent !== true) return;
  try {
    options.recorder.recordGeneration?.(content);
  } catch {
    // Content capture is diagnostics; a broken channel never affects the run.
  }
};

type EvaluationRuntime = {
  launchSubagent(request: SubagentRequest): Promise<SubagentResult>;
};

interface ReviewerSpending {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  incomplete: boolean;
}
type SpendingReviewer = PassageSupportReviewer & { readonly spending?: ReviewerSpending };

const finite = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

function measuredUsage(value: unknown, elapsedMs: number): UsageSnapshot | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const candidate = value as Record<string, unknown>;
  const inputTokens = finite(candidate.inputTokens);
  const outputTokens = finite(candidate.outputTokens);
  const estimatedCostUsd = finite(candidate.estimatedCostUsd);
  if (inputTokens === undefined && outputTokens === undefined && estimatedCostUsd === undefined) {
    return undefined;
  }
  return {
    toolCalls: 0,
    elapsedMs,
    ...(inputTokens !== undefined ? { inputTokens: Math.floor(inputTokens) } : {}),
    ...(outputTokens !== undefined ? { outputTokens: Math.floor(outputTokens) } : {}),
    ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
  };
}

function errorUsage(error: unknown, elapsedMs: number): UsageSnapshot | undefined {
  return typeof error === 'object' && error !== null
    ? measuredUsage((error as { usage?: unknown }).usage, elapsedMs)
    : undefined;
}

function spendingOf(reviewer: SpendingReviewer): ReviewerSpending | undefined {
  const spending = reviewer.spending;
  return typeof spending === 'object' && spending !== null ? spending : undefined;
}

function spendingDelta(
  before: ReviewerSpending | undefined,
  after: ReviewerSpending | undefined,
  elapsedMs: number,
): UsageSnapshot | undefined {
  if (
    before === undefined ||
    after === undefined ||
    after.requests <= before.requests ||
    (after.incomplete && !before.incomplete)
  ) {
    return undefined;
  }
  return {
    toolCalls: 0,
    elapsedMs,
    inputTokens: Math.max(0, after.inputTokens - before.inputTokens),
    outputTokens: Math.max(0, after.outputTokens - before.outputTokens),
    estimatedCostUsd:
      Math.round(Math.max(0, after.estimatedCostUsd - before.estimatedCostUsd) * 1e6) / 1e6,
  };
}

function safeFailure(
  callType: EvaluationModelCallType,
  error: unknown,
  redactRoots: readonly string[],
) {
  const kind =
    typeof error === 'object' &&
    error !== null &&
    typeof (error as { kind?: unknown }).kind === 'string'
      ? (error as { kind: string }).kind
      : undefined;
  const reviewFailure = supportReviewFailureOf(error);
  const code =
    kind === 'credential-missing'
      ? 'credential-missing'
      : kind === 'budget-exceeded'
        ? 'budget-exhausted'
        : kind === 'validation-failed'
          ? 'schema-validation-failed'
          : 'provider-failure';
  const outcome = reviewFailure?.skipped === true ? 'refused' : 'failed';
  // Never pass the thrown object or its message: it can contain customer
  // text, provider output, absolute paths, or credentials.
  return normalizeFailure({
    code,
    cause: `${callType} model call ${outcome}${reviewFailure === undefined ? '' : ` (${reviewFailure.category})`}`,
    stage: 'evaluation-run',
    operation: callType,
    partialWorkPreserved: true,
    redactRoots,
  });
}

function createObserver(options: ModelCallObserverOptions) {
  let sequence = 0;
  const now = options.now ?? Date.now;
  return {
    now,
    nextId(callType: EvaluationModelCallType, role: string) {
      sequence += 1;
      return `model:${callType}:${sequence}:${role}`;
    },
    emit(
      callType: EvaluationModelCallType,
      phase: 'started' | 'completed' | 'failed' | 'refused',
      input: {
        executionId: string;
        role: string;
        requestBytes: number;
        elapsedMs: number;
        usage?: UsageSnapshot;
        failureCategory?: string;
        error?: ReturnType<typeof safeFailure>;
      },
    ) {
      const taskId = options.getTaskId?.();
      const runId = options.getRunId();
      emitEvent(
        options.recorder,
        {
          severity:
            phase === 'failed' || phase === 'refused'
              ? 'error'
              : phase === 'started'
                ? 'debug'
                : 'info',
          category: 'provider',
          code: `model.${callType}.${phase}`,
          status: phase,
          executionId: input.executionId,
          ...(taskId !== undefined ? { taskId, parentExecutionId: `task:${taskId}` } : {}),
          ...(runId !== undefined ? { runId } : {}),
          role: input.role,
          elapsedMs: input.elapsedMs,
          detail: {
            callType,
            model: options.model,
            requestBytes: input.requestBytes,
            ...(input.failureCategory !== undefined
              ? { failureCategory: input.failureCategory }
              : {}),
          },
          usage: input.usage ?? { toolCalls: 0, elapsedMs: input.elapsedMs },
          ...(input.error !== undefined ? { error: input.error } : {}),
          redactRoots: options.redactRoots ?? [],
        },
        () => new Date(now()),
      );
    },
  };
}

/** Wrap the evaluation synthesis runtime without changing its result. */
export function observeEvaluationRuntime(
  runtime: EvaluationRuntime,
  options: ModelCallObserverOptions,
): EvaluationRuntime {
  const observer = createObserver(options);
  return {
    async launchSubagent(request) {
      const callType = 'synthesis' as const;
      const executionId = observer.nextId(callType, request.role);
      const requestBytes = Buffer.byteLength(request.systemPrompt + request.task, 'utf8');
      const startedAt = observer.now();
      observer.emit(callType, 'started', {
        executionId,
        role: request.role,
        requestBytes,
        elapsedMs: 0,
      });
      deliverContent(options, {
        executionId,
        side: 'input',
        content: {
          role: request.role,
          callType,
          systemPrompt: request.systemPrompt,
          task: request.task,
        },
      });
      try {
        const result = await runtime.launchSubagent(request);
        const elapsedMs = Math.max(0, observer.now() - startedAt);
        const usage = measuredUsage(result.usage, elapsedMs);
        deliverContent(options, {
          executionId,
          side: 'output',
          content: { status: 'completed', finalText: result.finalText },
        });
        observer.emit(callType, 'completed', {
          executionId,
          role: request.role,
          requestBytes,
          elapsedMs,
          ...(usage !== undefined ? { usage } : {}),
        });
        return result;
      } catch (error) {
        const elapsedMs = Math.max(0, observer.now() - startedAt);
        const usage = errorUsage(error, elapsedMs);
        const failure = safeFailure(callType, error, options.redactRoots ?? []);
        deliverContent(options, {
          executionId,
          side: 'output',
          content: { status: 'failed', error: failure },
        });
        observer.emit(callType, 'failed', {
          executionId,
          role: request.role,
          requestBytes,
          elapsedMs,
          ...(usage !== undefined ? { usage } : {}),
          error: failure,
        });
        throw error;
      }
    },
  };
}

/**
 * PB-074: map the Claude runtime's content-free tool-loop observations onto
 * diagnostic events, so an exported sink (the Langfuse recorder) can show
 * every launch, turn, tool call, and review of a Lead run. Turns export as
 * `provider` executions (one generation span per turn in Langfuse, model and
 * measured usage included); tool calls export as `tool` executions under the
 * launch's execution (`loopTag`), which the Lead step's own delegation
 * events created. Like every emit path, this is fail-open diagnostics: the
 * runtime already swallows observer failures.
 */
export interface LeadLoopObserverOptions {
  recorder: DiagnosticRecorder;
  /** The model every turn runs on (named on the generation). */
  model: string;
  /** The run identity carried on events, so they land on the run's one trace. */
  runId?: string;
  taskId?: string;
  redactRoots?: readonly string[];
  /** Test clock; production uses wall time for diagnostic timing only. */
  now?: () => number;
}

/** The adapter's failure kinds, mapped onto the normalized-error codes. */
function leadTurnFailureCode(failureKind: string | undefined): {
  code: 'credential-missing' | 'budget-exhausted' | 'timeout' | 'provider-failure';
} {
  if (failureKind === 'credential-missing') return { code: 'credential-missing' };
  if (failureKind === 'budget-exceeded') return { code: 'budget-exhausted' };
  if (failureKind === 'timeout') return { code: 'timeout' };
  return { code: 'provider-failure' };
}

export function observeLeadToolLoop(
  options: LeadLoopObserverOptions,
): (observation: ClaudeLoopObservation) => void {
  const now = options.now ?? Date.now;
  const executionFor = (
    observation: ClaudeLoopObservation,
  ): {
    executionId: string | undefined;
    parentExecutionId: string | undefined;
  } => {
    if (observation.loopTag === undefined)
      return { executionId: undefined, parentExecutionId: undefined };
    return {
      executionId:
        observation.kind === 'turn'
          ? `${observation.loopTag}:turn-${observation.index}`
          : `${observation.loopTag}:tool-${observation.index}`,
      parentExecutionId: observation.loopTag,
    };
  };
  return (observation) => {
    const { executionId, parentExecutionId } = executionFor(observation);
    if (observation.kind === 'turn') {
      const detail = {
        turn: observation.index,
        callType: 'lead-turn',
        model: observation.model ?? options.model,
        ...(observation.requestBytes !== undefined
          ? { requestBytes: observation.requestBytes }
          : {}),
        ...(observation.failureKind !== undefined ? { failureKind: observation.failureKind } : {}),
        // (code review fix) A failed turn's event usage is that turn's own,
        // so the generation is costed once; what the launch measured so far
        // rides in the detail instead. Unknown fields stay absent, never zero.
        ...(observation.launchUsage !== undefined
          ? {
              launchUsage: {
                toolCalls: observation.launchUsage.toolCalls,
                elapsedMs: observation.launchUsage.elapsedMs,
                ...(observation.launchUsage.inputTokens !== undefined
                  ? { inputTokens: observation.launchUsage.inputTokens }
                  : {}),
                ...(observation.launchUsage.outputTokens !== undefined
                  ? { outputTokens: observation.launchUsage.outputTokens }
                  : {}),
                ...(observation.launchUsage.estimatedCostUsd !== undefined
                  ? { estimatedCostUsd: observation.launchUsage.estimatedCostUsd }
                  : {}),
              },
            }
          : {}),
      };
      if (observation.phase === 'started') {
        emitEvent(
          options.recorder,
          {
            severity: 'debug',
            category: 'provider',
            code: 'lead.launch.turn-started',
            status: 'started',
            role: observation.role,
            sessionId: observation.sessionId,
            ...(options.runId !== undefined ? { runId: options.runId } : {}),
            ...(options.taskId !== undefined ? { taskId: options.taskId } : {}),
            ...(executionId !== undefined ? { executionId } : {}),
            ...(parentExecutionId !== undefined ? { parentExecutionId } : {}),
            detail,
            redactRoots: options.redactRoots ?? [],
          },
          () => new Date(now()),
        );
        return;
      }
      const failed = observation.phase === 'failed';
      emitEvent(
        options.recorder,
        {
          severity: failed ? 'error' : 'info',
          category: 'provider',
          code: failed ? 'lead.launch.turn-failed' : 'lead.launch.turn-completed',
          status: failed ? 'failed' : 'completed',
          role: observation.role,
          sessionId: observation.sessionId,
          ...(options.runId !== undefined ? { runId: options.runId } : {}),
          ...(options.taskId !== undefined ? { taskId: options.taskId } : {}),
          ...(executionId !== undefined ? { executionId } : {}),
          ...(parentExecutionId !== undefined ? { parentExecutionId } : {}),
          ...(observation.usage?.elapsedMs !== undefined
            ? { elapsedMs: observation.usage.elapsedMs }
            : {}),
          ...(observation.usage !== undefined
            ? {
                usage: {
                  toolCalls: 0,
                  elapsedMs: observation.usage.elapsedMs,
                  ...(observation.usage.inputTokens !== undefined
                    ? { inputTokens: observation.usage.inputTokens }
                    : {}),
                  ...(observation.usage.outputTokens !== undefined
                    ? { outputTokens: observation.usage.outputTokens }
                    : {}),
                  ...(observation.usage.estimatedCostUsd !== undefined
                    ? { estimatedCostUsd: observation.usage.estimatedCostUsd }
                    : {}),
                },
              }
            : {}),
          detail,
          ...(failed
            ? {
                error: normalizeFailure({
                  ...leadTurnFailureCode(observation.failureKind),
                  cause: `lead turn ${observation.index} failed (${observation.failureKind ?? 'subagent-failed'})`,
                  stage: 'lead-command',
                  operation: 'tool-loop-turn',
                  retryable: false,
                  // A failed turn's earlier turns are on disk (the run budget
                  // and the saved plan); the launch itself stops.
                  partialWorkPreserved: true,
                  redactRoots: options.redactRoots ?? [],
                }),
              }
            : {}),
          redactRoots: options.redactRoots ?? [],
        },
        () => new Date(now()),
      );
      return;
    }
    // Tool calls: permission outcome included; input and result never are.
    const denied = observation.phase === 'denied';
    const failed = observation.phase === 'failed';
    const started = observation.phase === 'started';
    emitEvent(
      options.recorder,
      {
        severity: started ? 'debug' : failed ? 'error' : denied ? 'warning' : 'info',
        category: 'tool',
        code: started ? 'lead.launch.tool-call-started' : 'lead.launch.tool-call-completed',
        status: started ? 'started' : observation.phase,
        role: observation.role,
        sessionId: observation.sessionId,
        tool: observation.tool,
        ...(options.runId !== undefined ? { runId: options.runId } : {}),
        ...(options.taskId !== undefined ? { taskId: options.taskId } : {}),
        ...(executionId !== undefined ? { executionId } : {}),
        ...(parentExecutionId !== undefined ? { parentExecutionId } : {}),
        ...(observation.elapsedMs !== undefined ? { elapsedMs: observation.elapsedMs } : {}),
        ...(denied
          ? {
              error: normalizeFailure({
                code: 'permission-denied',
                cause: `tool "${observation.tool}" was denied (${observation.denialReason ?? 'policy'})`,
                stage: 'lead-command',
                operation: 'model-tool-call',
                retryable: false,
                partialWorkPreserved: true,
                redactRoots: options.redactRoots ?? [],
              }),
            }
          : failed
            ? {
                error: normalizeFailure({
                  code: 'tool-failure',
                  cause: `tool "${observation.tool}" failed, was not executable, or was not valid for its schema`,
                  stage: 'lead-command',
                  operation: 'model-tool-call',
                  retryable: false,
                  partialWorkPreserved: true,
                  redactRoots: options.redactRoots ?? [],
                }),
              }
            : {}),
        detail: { toolCall: observation.index, phase: observation.phase },
        redactRoots: options.redactRoots ?? [],
      },
      () => new Date(now()),
    );
  };
}

/** Wrap PB-049's independent synchronous transport as model generations. */
export function observeSupportReviewer(
  reviewer: SpendingReviewer,
  options: ModelCallObserverOptions,
): PassageSupportReviewer & { readonly spending: ReviewerSpending | undefined } {
  const observer = createObserver(options);
  return {
    name: reviewer.name,
    version: reviewer.version,
    get spending() {
      return spendingOf(reviewer);
    },
    reviewSupport(request: PassageSupportRequest) {
      const callType = 'support-review' as const;
      const role = reviewer.name;
      const executionId = observer.nextId(callType, role);
      const requestBytes = Buffer.byteLength(JSON.stringify(request), 'utf8');
      const before = spendingOf(reviewer);
      const startedAt = observer.now();
      observer.emit(callType, 'started', {
        executionId,
        role,
        requestBytes,
        elapsedMs: 0,
      });
      deliverContent(options, { executionId, side: 'input', content: request });
      try {
        const result = reviewer.reviewSupport(request);
        const elapsedMs = Math.max(0, observer.now() - startedAt);
        const usage = spendingDelta(before, spendingOf(reviewer), elapsedMs);
        deliverContent(options, {
          executionId,
          side: 'output',
          content: { status: 'completed', outcome: result.outcome, rationale: result.rationale },
        });
        observer.emit(callType, 'completed', {
          executionId,
          role,
          requestBytes,
          elapsedMs,
          ...(usage !== undefined ? { usage } : {}),
        });
        return result;
      } catch (error) {
        const elapsedMs = Math.max(0, observer.now() - startedAt);
        const after = spendingOf(reviewer);
        const failure = supportReviewFailureOf(error);
        const sent =
          before !== undefined && after !== undefined && after.requests > before.requests;
        const phase = failure?.skipped === true || !sent ? 'refused' : 'failed';
        // Failed reviewer calls expose measured provider usage on the error
        // when it was available. The reviewer's cumulative spending may use
        // a conservative reservation, which must not be exported as measured.
        const usage = errorUsage(error, elapsedMs);
        const normalized = safeFailure(callType, error, options.redactRoots ?? []);
        deliverContent(options, {
          executionId,
          side: 'output',
          content: { status: phase, error: normalized },
        });
        observer.emit(callType, phase, {
          executionId,
          role,
          requestBytes,
          elapsedMs,
          ...(usage !== undefined ? { usage } : {}),
          ...(failure !== undefined ? { failureCategory: failure.category } : {}),
          error: normalized,
        });
        throw error;
      }
    },
  };
}
