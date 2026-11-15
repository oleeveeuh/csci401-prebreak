/**
 * The diagnostic-event and checkpoint contracts (PB-048): validation,
 * bounds, stable code catalog, and the honesty refinements.
 */
import { describe, expect, it } from 'vitest';
import {
  DIAGNOSTIC_EVENT_CODES,
  DIAGNOSTIC_EVENT_FORMAT_VERSION,
  DiagnosticEvent,
  NormalizedError,
} from '../../src/schemas/diagnostics.js';
import { sanitizeText } from '../../src/orchestration/diagnostics.js';
import {
  CHECKPOINT_STAGES,
  Checkpoint,
  checkpointIsCompatible,
} from '../../src/schemas/checkpoint.js';

const AT = '2026-11-11T00:00:00.000Z';

const validEvent = () => ({
  formatVersion: DIAGNOSTIC_EVENT_FORMAT_VERSION,
  at: AT,
  severity: 'info',
  category: 'delegation',
  code: 'lead.step.delegation-started',
  status: 'started',
});

const budget = () => ({
  limits: {
    maxResearchRounds: 3,
    maxDelegationDepth: 1,
    maxTokens: 1000,
    maxToolCalls: 10,
    maxElapsedMs: 60_000,
    maxEstimatedCostUsd: 5,
  },
  totals: {
    researchRounds: 1,
    inputTokens: 10,
    outputTokens: 5,
    toolCalls: 2,
    elapsedMs: 100,
    estimatedCostUsd: 0.5,
  },
  remaining: {
    maxResearchRounds: 2,
    maxTokens: 985,
    maxToolCalls: 8,
    maxElapsedMs: 59_900,
    maxEstimatedCostUsd: 4.5,
  },
});

const validCheckpoint = () => ({
  formatVersion: 'checkpoint-1',
  checkpointId: `checkpoint-${'a'.repeat(64)}`,
  taskId: 'task-1',
  createdAt: AT,
  sequence: 1,
  status: 'resumable',
  stage: 'child-result-validated',
  completedStages: ['child-launch-accepted', 'child-result-received'],
  pendingStages: ['evidence-transaction-committed'],
  artifactRefs: [{ path: 'research/packets/x.json', sha256: 'b'.repeat(64) }],
  budget: budget(),
});

describe('DiagnosticEvent', () => {
  it('accepts a fully populated event', () => {
    const event = DiagnosticEvent.parse({
      ...validEvent(),
      runId: 'run-1',
      taskId: 'task-1',
      requestId: 'req-1',
      executionId: 'lead:field:a1',
      parentExecutionId: 'lead:call',
      assignmentSha256: 'c'.repeat(64),
      role: 'zoning-scout',
      delegationDepth: 1,
      stage: 'lead-step',
      operation: 'launchSpecialist',
      attempt: 1,
      elapsedMs: 25,
      usage: { toolCalls: 2, elapsedMs: 25, inputTokens: 10 },
      budgetRemaining: { maxToolCalls: 8 },
      tool: 'read',
      sessionId: 'session-1',
      childSessionIds: ['child-1'],
      artifact: { path: 'research/packets/x.json', sha256: 'b'.repeat(64) },
      checkpoint: { path: 'checkpoints/checkpoint-x.json' },
      detail: { fieldId: 'parcel.apn' },
    });
    expect(event.status).toBe('started');
  });

  it('keeps missing fields absent rather than fabricated', () => {
    const event = DiagnosticEvent.parse(validEvent());
    expect(event.runId).toBeUndefined();
    expect(event.executionId).toBeUndefined();
    expect(event.usage).toBeUndefined();
    expect(event.error).toBeUndefined();
    expect(Object.hasOwn(event, 'runId')).toBe(false);
  });

  it('rejects an unknown format version, status, severity, and category', () => {
    for (const mutate of [
      (event: Record<string, unknown>) => {
        event.formatVersion = 'diagnostic-event-2';
      },
      (event: Record<string, unknown>) => {
        event.status = 'succeeded';
      },
      (event: Record<string, unknown>) => {
        event.severity = 'fatal';
      },
      (event: Record<string, unknown>) => {
        event.category = 'networking';
      },
    ]) {
      const event = validEvent() as Record<string, unknown>;
      mutate(event);
      expect(() => DiagnosticEvent.parse(event)).toThrow();
    }
  });

  it('rejects event codes that are not stable dotted paths', () => {
    for (const code of ['started', 'LEAD.STEP', 'lead.', '.lead', 'lead step']) {
      expect(() => DiagnosticEvent.parse({ ...validEvent(), code })).toThrow();
    }
  });

  it('rejects negative usage, depth, attempt, and elapsed', () => {
    expect(() =>
      DiagnosticEvent.parse({ ...validEvent(), usage: { toolCalls: -1, elapsedMs: 1 } }),
    ).toThrow();
    expect(() => DiagnosticEvent.parse({ ...validEvent(), delegationDepth: -1 })).toThrow();
    expect(() => DiagnosticEvent.parse({ ...validEvent(), attempt: -1 })).toThrow();
    expect(() => DiagnosticEvent.parse({ ...validEvent(), elapsedMs: -1 })).toThrow();
  });

  it('rejects unknown extra fields (strictObject)', () => {
    expect(() => DiagnosticEvent.parse({ ...validEvent(), suspicious: 'x' })).toThrow();
  });

  it('rejects absolute or backslash artifact paths', () => {
    expect(() =>
      DiagnosticEvent.parse({ ...validEvent(), artifact: { path: '/etc/passwd' } }),
    ).toThrow();
    expect(() =>
      DiagnosticEvent.parse({ ...validEvent(), artifact: { path: 'C:\\tmp\\x' } }),
    ).toThrow();
  });

  it('pins the emitted-code catalog to real prefixes and owning stages', () => {
    expect(Object.keys(DIAGNOSTIC_EVENT_CODES).length).toBeGreaterThanOrEqual(30);
    for (const [code, stage] of Object.entries(DIAGNOSTIC_EVENT_CODES)) {
      // Every catalog entry must satisfy the schema's code shape.
      expect(() => DiagnosticEvent.parse({ ...validEvent(), code })).not.toThrow();
      expect(stage.length).toBeGreaterThan(0);
      // The first path segment names the emitting area consistently.
      const area = code.split('.')[0]!;
      expect([
        'lead',
        'scout',
        'specialist',
        'synthesis',
        'evidence',
        'verification',
        'release',
        'audit',
      ]).toContain(area);
    }
  });
});

describe('NormalizedError', () => {
  it('requires code, bounded message, stage, retryability, and a suggested action', () => {
    const error = NormalizedError.parse({
      code: 'provider-failure',
      message: 'the runtime failed',
      stage: 'lead-step',
      operation: 'launchSpecialist',
      retryable: true,
      partialWorkPreserved: true,
      references: [{ path: 'plan/lead-plan.json' }],
      causeChain: [{ code: 'internal-error', message: 'ECONNRESET' }],
      suggestedAction: 'retry the operation',
    });
    expect(error.retryable).toBe(true);
    expect(error.causeChain).toHaveLength(1);
  });

  it('bounds message and cause-chain depth', () => {
    expect(() =>
      NormalizedError.parse({
        code: 'internal-error',
        message: 'x'.repeat(2000),
        stage: 's',
        retryable: false,
        partialWorkPreserved: false,
        suggestedAction: 'a',
      }),
    ).toThrow();
    expect(() =>
      NormalizedError.parse({
        code: 'internal-error',
        message: 'm',
        stage: 's',
        retryable: false,
        partialWorkPreserved: false,
        causeChain: [
          { code: 'internal-error', message: '1' },
          { code: 'internal-error', message: '2' },
          { code: 'internal-error', message: '3' },
          { code: 'internal-error', message: '4' },
        ],
        suggestedAction: 'a',
      }),
    ).toThrow();
  });

  it('only accepts codes from the closed taxonomy', () => {
    expect(() =>
      NormalizedError.parse({
        code: 'bad-luck',
        message: 'm',
        stage: 's',
        retryable: false,
        partialWorkPreserved: false,
        suggestedAction: 'a',
      }),
    ).toThrow();
  });
});

describe('sanitizeText', () => {
  it('strips control characters that could inject into logs or terminals', () => {
    const hostile = 'ok\u001b[31mRED\u0000still\nhere\u2028too';
    const clean = sanitizeText(hostile);
    // eslint-disable-next-line no-control-regex
    expect(clean).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(clean).toContain('RED');
    expect(clean).toContain('here');
  });

  it('flattens thrown values without stacks', () => {
    const error = new Error('boom');
    const clean = sanitizeText(error);
    expect(clean).toContain('boom');
    expect(clean).not.toContain('at ');
  });

  it('caps length with an explicit marker', () => {
    const clean = sanitizeText('x'.repeat(5000));
    expect(clean.length).toBeLessThanOrEqual(1024);
    expect(clean.endsWith('[truncated]')).toBe(true);
  });

  it('survives exotic thrown values', () => {
    expect(sanitizeText(undefined)).toBe('undefined');
    expect(sanitizeText(42)).toBe('42');
    expect(sanitizeText({ evil: Symbol('x') })).toContain('evil');
  });
});

describe('Checkpoint', () => {
  it('accepts a resumable checkpoint with hash-bound references and budget state', () => {
    const checkpoint = Checkpoint.parse(validCheckpoint());
    expect(checkpoint.completedStages).toEqual(['child-launch-accepted', 'child-result-received']);
  });

  it('rejects a stage that is both completed and pending', () => {
    const checkpoint = {
      ...validCheckpoint(),
      pendingStages: ['child-launch-accepted'],
    } as Record<string, unknown>;
    expect(() => Checkpoint.parse(checkpoint)).toThrow(/both completed and pending/);
  });

  it('rejects a failed checkpoint without an error or a failed stage', () => {
    expect(() => Checkpoint.parse({ ...validCheckpoint(), status: 'failed' })).toThrow(
      /normalized error/,
    );
    expect(() =>
      Checkpoint.parse({
        ...validCheckpoint(),
        status: 'failed',
        error: {
          code: 'budget-exhausted',
          message: 'm',
          stage: 'lead-step',
          retryable: false,
          partialWorkPreserved: true,
          suggestedAction: 'a',
        },
      }),
    ).toThrow(/failed stage/);
  });

  it('rejects an error on a non-failed checkpoint and a complete checkpoint with no completed stages', () => {
    expect(() =>
      Checkpoint.parse({
        ...validCheckpoint(),
        error: {
          code: 'internal-error',
          message: 'm',
          stage: 's',
          retryable: false,
          partialWorkPreserved: false,
          suggestedAction: 'a',
        },
      }),
    ).toThrow(/only a failed checkpoint/);
    expect(() =>
      Checkpoint.parse({ ...validCheckpoint(), status: 'complete', completedStages: [] }),
    ).toThrow(/at least one completed stage/);
  });

  it('rejects unknown stage names and sequence below one', () => {
    expect(() => Checkpoint.parse({ ...validCheckpoint(), stage: 'not-a-stage' })).toThrow();
    expect(() => Checkpoint.parse({ ...validCheckpoint(), sequence: 0 })).toThrow();
    expect(CHECKPOINT_STAGES.length).toBeGreaterThanOrEqual(12);
  });

  it('compatibility is keyed on task and format version, never runId or timestamps', () => {
    const checkpoint = Checkpoint.parse(validCheckpoint());
    expect(checkpointIsCompatible(checkpoint, { taskId: 'task-1' })).toBe(true);
    expect(checkpointIsCompatible(checkpoint, { taskId: 'task-2' })).toBe(false);
  });
});
