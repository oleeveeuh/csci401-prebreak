/** Bridge the evaluation runner's RunEvent stream onto PB-048's DiagnosticEvent
 * schema, so an exported sink (e.g. the Langfuse recorder) can observe an
 * evaluation run without the runner importing an observability backend.
 *
 * Pure mapping, no side effects: the caller records the returned event (or
 * not). Model calls are NOT bridged here — per-launch generation events are
 * the composition root's job (the CLI wraps the runtime), because only it
 * knows the model id and the request bytes; bridged stage/synthesis progress
 * uses the `lifecycle` category, never `provider`, so an exported stream
 * cannot mistake stage progress for a model generation.
 */
import { DiagnosticEvent, DIAGNOSTIC_EVENT_FORMAT_VERSION } from '../schemas/diagnostics.js';
import type { RunEvent } from '../schemas/evaluation-run.js';

const FAILED_EVENTS: ReadonlySet<string> = new Set([
  'stage-failed',
  'synthesis-failed',
  'task-failed',
  'run-interrupted',
]);
const STARTED_EVENTS: ReadonlySet<string> = new Set(['run-started', 'task-started']);

function executionFor(event: RunEvent): {
  executionId?: string;
  parentExecutionId?: string;
} {
  if (event.taskId === null) return {};
  const taskExecution = `task:${event.taskId}`;
  if (event.event.startsWith('stage-')) {
    const detail = event.detail as Record<string, unknown>;
    const stage = typeof detail.card === 'string' ? detail.card : 'unknown';
    return { executionId: `stage:${event.taskId}:${stage}`, parentExecutionId: taskExecution };
  }
  if (event.event.startsWith('synthesis-')) {
    const detail = event.detail as Record<string, unknown>;
    const step = typeof detail.step === 'string' ? detail.step : 'unknown';
    return { executionId: `synthesis:${event.taskId}:${step}`, parentExecutionId: taskExecution };
  }
  if (event.event === 'extraction-completed') {
    return { executionId: `extraction:${event.taskId}`, parentExecutionId: taskExecution };
  }
  return { executionId: taskExecution };
}

export function runEventToDiagnostic(event: RunEvent): DiagnosticEvent {
  const execution = executionFor(event);
  return DiagnosticEvent.parse({
    formatVersion: DIAGNOSTIC_EVENT_FORMAT_VERSION,
    at: event.at,
    severity: FAILED_EVENTS.has(event.event) ? 'error' : 'info',
    category: event.event === 'extraction-completed' ? 'artifact' : 'lifecycle',
    code: `run.${event.event}`,
    status: STARTED_EVENTS.has(event.event)
      ? 'started'
      : FAILED_EVENTS.has(event.event)
        ? 'failed'
        : 'completed',
    runId: event.runId,
    ...(event.taskId !== null ? { taskId: event.taskId } : {}),
    ...execution,
    detail: event.detail,
  });
}
