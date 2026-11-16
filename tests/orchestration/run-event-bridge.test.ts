/**
 * PB-048/evaluation bridge: the runner's RunEvent stream maps onto the
 * DiagnosticEvent schema so an export sink can observe a run. Stage progress
 * must never use the `provider` category — that category means "model call"
 * to the Langfuse exporter (generation spans), and bridged progress is not
 * one.
 */
import { describe, expect, it } from 'vitest';
import { RunEvent } from '../../src/schemas/evaluation-run.js';
import { runEventToDiagnostic } from '../../src/orchestration/run-event-bridge.js';

const base = {
  at: '2026-11-15T12:00:00.000Z',
  runId: '20261115T120000Z-abcdef01',
  detail: {},
} as const;

describe('runEventToDiagnostic', () => {
  it('maps run-level lifecycle events with a run execution id', () => {
    const diagnostic = runEventToDiagnostic(
      RunEvent.parse({ ...base, event: 'run-started', taskId: null, detail: { mode: 'dry-run' } }),
    );
    expect(diagnostic.category).toBe('lifecycle');
    expect(diagnostic.code).toBe('run.run-started');
    expect(diagnostic.status).toBe('started');
    expect(diagnostic.severity).toBe('info');
    expect(diagnostic.runId).toBe(base.runId);
    expect(diagnostic.executionId).toBeUndefined();
    expect(diagnostic.detail).toEqual({ mode: 'dry-run' });
  });

  it('maps task events under a task execution id', () => {
    const diagnostic = runEventToDiagnostic(
      RunEvent.parse({ ...base, event: 'task-completed', taskId: 'task-a', detail: {} }),
    );
    expect(diagnostic.category).toBe('lifecycle');
    expect(diagnostic.code).toBe('run.task-completed');
    expect(diagnostic.status).toBe('completed');
    expect(diagnostic.taskId).toBe('task-a');
    expect(diagnostic.executionId).toBe('task:task-a');
  });

  it.each(['stage-failed', 'synthesis-failed', 'task-failed', 'run-interrupted'] as const)(
    'maps %s to an error-severity failure',
    (kind) => {
      const diagnostic = runEventToDiagnostic(
        RunEvent.parse({ ...base, event: kind, taskId: null, detail: { error: 'boom' } }),
      );
      expect(diagnostic.severity).toBe('error');
      expect(diagnostic.status).toBe('failed');
    },
  );

  it.each([
    'stage-completed',
    'synthesis-completed',
    'case-loaded',
    'extraction-completed',
  ] as const)('keeps %s out of the provider (generation) category', (kind) => {
    const diagnostic = runEventToDiagnostic(
      RunEvent.parse({ ...base, event: kind, taskId: 'task-a', detail: { card: 'PB-024' } }),
    );
    expect(diagnostic.category).not.toBe('provider');
    expect(['lifecycle', 'artifact']).toContain(diagnostic.category);
  });

  it('nests stage and synthesis activity beneath the task execution', () => {
    const stage = runEventToDiagnostic(
      RunEvent.parse({
        ...base,
        event: 'stage-completed',
        taskId: 'task-a',
        detail: { card: 'PB-024', outcome: 'complete', stored: 1 },
      }),
    );
    expect(stage.executionId).toBe('stage:task-a:PB-024');
    expect(stage.parentExecutionId).toBe('task:task-a');

    const synthesis = runEventToDiagnostic(
      RunEvent.parse({
        ...base,
        event: 'synthesis-completed',
        taskId: 'task-a',
        detail: { step: 'assemble', status: 'completed' },
      }),
    );
    expect(synthesis.executionId).toBe('synthesis:task-a:assemble');
    expect(synthesis.parentExecutionId).toBe('task:task-a');
  });
});
