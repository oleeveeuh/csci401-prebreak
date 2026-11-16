/**
 * The diagnostic recorder (PB-048): sanitization at the write boundary,
 * size-bounded rotation, fail-open emission, and trace summarization.
 */
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DiagnosticEvent, DIAGNOSTIC_EVENT_FORMAT_VERSION } from '../../src/schemas/diagnostics.js';
import {
  containsPath,
  InMemoryDiagnosticRecorder,
  JsonlFileDiagnosticRecorder,
  makeDiagnosticEmitter,
  normalizeFailure,
  readDiagnosticEvents,
  redactAbsolutePaths,
  safeRecord,
  sanitizeEvent,
  summarizeTrace,
  type DiagnosticRecorder,
} from '../../src/orchestration/diagnostics.js';
import { readArtifactBytes } from '../../src/orchestration/task-artifacts.js';
import { DelegationRejectedError } from '../../src/orchestration/delegation-guard.js';
import { PermissionDeniedError } from '../../src/harness/types.js';
import { z } from 'zod';

const AT = '2026-11-11T00:00:00.000Z';

const roots: string[] = [];
const newRoot = () => {
  const path = mkdtempSync(join(tmpdir(), 'prebreak-diag-'));
  roots.push(path);
  return path;
};
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

const event = (overrides: Partial<DiagnosticEvent> = {}): DiagnosticEvent =>
  DiagnosticEvent.parse({
    formatVersion: DIAGNOSTIC_EVENT_FORMAT_VERSION,
    at: AT,
    severity: 'info',
    category: 'delegation',
    code: 'lead.step.started',
    status: 'started',
    ...overrides,
  });

const failingRecorder = (): DiagnosticRecorder => ({
  record: () => {
    throw new Error('disk full');
  },
});

describe('sanitizeEvent / redaction', () => {
  it('strips control characters from every string field and detail value', () => {
    const sanitized = sanitizeEvent(
      event({
        detail: {
          note: 'bad\u001b[31mcolor\u0007here',
          nested: { deeper: ['still\u0000bad'] },
        },
      }),
    );
    expect(JSON.stringify(sanitized)).not.toMatch(/\\u001b|\\u0007|\\u0000/);
    expect((sanitized.detail?.note as string | undefined) ?? '').not.toMatch(
      // eslint-disable-next-line no-control-regex
      /[\u0000-\u001f\u007f-\u009f]/,
    );
  });

  it('replaces known absolute workspace roots everywhere, including error text', () => {
    const root = newRoot();
    const sanitized = sanitizeEvent(
      event({
        error: normalizeFailure({
          code: 'publication-failed',
          cause: `could not write ${root}/plan/lead-plan.json (ENOENT)`,
          stage: 'lead-step',
          redactRoots: [root],
        }),
      }),
      { redactRoots: [root] },
    );
    expect(JSON.stringify(sanitized)).not.toContain(root);
    expect(sanitized.error?.message).toContain('<workspace>');
  });

  it('replaces a detail object that exceeds the byte bound with an explicit marker', () => {
    const blob: Record<string, string> = {};
    for (let index = 0; index < 30; index += 1) blob[`k${index}`] = 'x'.repeat(1024);
    const sanitized = sanitizeEvent(event({ detail: blob }));
    expect(sanitized.detail).toEqual({
      truncated: true,
      reason: 'detail exceeded the diagnostic byte bound',
    });
  });

  it('redactAbsolutePaths ignores non-absolute roots', () => {
    expect(redactAbsolutePaths('keep relative/paths and /abs/one', ['relative', '/abs'])).toBe(
      'keep relative/paths and <workspace>/one',
    );
  });

  // Fixed Windows-style roots, so these run the same on every platform.
  const WIN_ROOT = 'C:\\Users\\student\\AppData\\Local\\Temp\\prebreak-ws';

  it.each([
    ['backslashes', `failed at ${WIN_ROOT}\\plan\\lead-plan.json`],
    ['forward slashes', 'failed at C:/Users/student/AppData/Local/Temp/prebreak-ws/plan'],
    ['mixed separators', `failed at ${WIN_ROOT}/plan/lead-plan.json`],
    ['JSON-doubled backslashes', `failed at ${JSON.stringify(WIN_ROOT).slice(1, -1)}\\\\plan`],
    ['another letter case', 'failed at c:\\users\\STUDENT\\appdata\\local\\temp\\prebreak-ws'],
  ])('redacts a Windows root written with %s', (_label, text) => {
    const redacted = redactAbsolutePaths(text, [WIN_ROOT]);
    expect(redacted).toMatch(/^failed at <workspace>/);
    expect(redacted.toLowerCase()).not.toContain('student');
  });

  it('redacts UNC roots and treats path characters literally, not as patterns', () => {
    expect(redactAbsolutePaths('at \\\\server\\share\\ws/x', ['\\\\server\\share\\ws'])).toBe(
      'at <workspace>/x',
    );
    const dotted = 'D:\\work\\a.b (1)';
    expect(redactAbsolutePaths(`at ${dotted}\\x`, [dotted])).toBe('at <workspace>\\x');
    expect(redactAbsolutePaths('at D:\\work\\aXb (1)\\x', [dotted])).toBe(
      'at D:\\work\\aXb (1)\\x',
    );
  });

  it('redacts a Windows root inside a nested detail value and the error text', () => {
    const sanitized = sanitizeEvent(
      event({
        detail: { nested: { file: `${WIN_ROOT}\\evidence\\store.json` } },
        error: normalizeFailure({
          code: 'publication-failed',
          cause: `could not write ${WIN_ROOT}\\plan\\lead-plan.json (ENOENT)`,
          stage: 'lead-step',
          redactRoots: [WIN_ROOT],
        }),
      }),
      { redactRoots: [WIN_ROOT] },
    );
    expect(JSON.stringify(sanitized).toLowerCase()).not.toContain('student');
    expect(sanitized.error?.message).toContain('<workspace>');
  });

  it('containsPath finds a Windows root in any separator spelling, and a POSIX root as written', () => {
    expect(containsPath(JSON.stringify({ value: `${WIN_ROOT}\\x` }), WIN_ROOT)).toBe(true);
    expect(containsPath('C:/Users/student/AppData/Local/Temp/prebreak-ws', WIN_ROOT)).toBe(true);
    expect(containsPath('C:\\Users\\student\\other', WIN_ROOT)).toBe(false);
    expect(containsPath('under /tmp/ws/a', '/tmp/ws')).toBe(true);
    expect(containsPath('under /TMP/ws/a', '/tmp/ws')).toBe(false);
  });
});

describe('JsonlFileDiagnosticRecorder', () => {
  it('writes schema-valid JSON lines that read back through the verified reader', () => {
    const root = newRoot();
    const recorder = new JsonlFileDiagnosticRecorder(join(root, 'diagnostics/events.jsonl'), {
      redactRoots: [root],
    });
    recorder.record(event({ code: 'scout.run.completed', status: 'published' }));
    recorder.record(event({ severity: 'error', status: 'failed' }));
    const events = readDiagnosticEvents(root, 'diagnostics/events.jsonl');
    expect(events).toHaveLength(2);
    expect(events[1]!.severity).toBe('error');
    expect(readArtifactBytes(root, 'diagnostics/events.jsonl').toString()).toMatch(/\n$/);
  });

  it('rotates by size and keeps the configured number of segments', () => {
    const root = newRoot();
    const recorder = new JsonlFileDiagnosticRecorder(join(root, 'diagnostics/events.jsonl'), {
      maxFileBytes: 400,
      maxSegments: 2,
      redactRoots: [root],
    });
    // Each event line is ~150 bytes; six events must produce segments.
    for (let index = 0; index < 6; index += 1) {
      recorder.record(event({ detail: { index } }));
    }
    expect(existsSync(join(root, 'diagnostics/events.jsonl'))).toBe(true);
    expect(existsSync(join(root, 'diagnostics/events.1.jsonl'))).toBe(true);
    // maxSegments=2 keeps events.1.jsonl and events.2.jsonl at most.
    expect(existsSync(join(root, 'diagnostics/events.3.jsonl'))).toBe(false);
    const live = readDiagnosticEvents(root, 'diagnostics/events.jsonl');
    expect(live.length).toBeGreaterThanOrEqual(1);
    expect(live.length).toBeLessThan(6);
  });

  it('a recorder failure never masks the emitting result (fail open)', () => {
    expect(safeRecord(failingRecorder(), event())).toBe(false);
    const emitter = makeDiagnosticEmitter(failingRecorder(), {
      stage: 'lead-step',
      redactRoots: [],
    });
    expect(() =>
      emitter({ severity: 'info', category: 'lifecycle', code: 'x.y.z', status: 'started' }),
    ).not.toThrow();
  });

  it('an undefined recorder records nothing and reports success', () => {
    const emitter = makeDiagnosticEmitter(undefined, { stage: 'lead-step', redactRoots: [] });
    expect(() =>
      emitter({ severity: 'info', category: 'lifecycle', code: 'x.y.z', status: 'started' }),
    ).not.toThrow();
  });
});

describe('normalizeFailure', () => {
  it('classifies the repository typed errors into stable codes', () => {
    const rejection = new DelegationRejectedError({
      kind: 'child-agent',
      launcherRole: 'workspace-lead',
      role: 'analyst',
      delegationDepth: 1,
      sessionIds: ['s'],
      message: 'the child launched an agent',
    });
    expect(normalizeFailure({ cause: rejection, stage: 'lead-step' }).code).toBe(
      'delegation-violated',
    );
    expect(
      normalizeFailure({
        cause: new PermissionDeniedError('denied', 'tool-not-allowlisted', {
          recordedAt: AT,
          taskId: null,
          sessionId: null,
          role: 'analyst',
          tool: 'bash',
          category: 'administrative',
          reason: 'tool-not-allowlisted',
          outcome: 'denied',
        }),
        stage: 'x',
      }).code,
    ).toBe('permission-denied');
    const failed = z.string().safeParse(42);
    if (!failed.success) {
      expect(normalizeFailure({ cause: failed.error, stage: 'x' }).code).toBe(
        'schema-validation-failed',
      );
    } else {
      throw new Error('expected the parse to fail');
    }
    expect(normalizeFailure({ cause: 'just text', stage: 'x' }).code).toBe('internal-error');
  });

  it('redacts absolute roots from the normalized message', () => {
    const root = newRoot();
    const error = normalizeFailure({
      cause: new Error(`ENOENT: ${root}/evidence missing`),
      stage: 'x',
      redactRoots: [root],
    });
    expect(error.message).not.toContain(root);
    expect(error.message).toContain('<workspace>');
  });

  it('keeps the cause chain bounded and sanitized', () => {
    const error = normalizeFailure({
      cause: new Error('outer'),
      stage: 'x',
      causeChain: [
        { code: 'source-access-failure', message: 'inner\u0000text' },
        { code: 'timeout', message: 'c'.repeat(3000) },
        { code: 'timeout', message: 'extra link beyond the bound' },
      ],
    });
    expect(error.causeChain.length).toBeLessThanOrEqual(3);
    // eslint-disable-next-line no-control-regex
    expect(error.causeChain[0]!.message).not.toMatch(/[\u0000]/);
  });
});

describe('summarizeTrace', () => {
  it('counts outcomes, lists failures with recovery actions, and collects checkpoints', () => {
    const checkpointRef = { path: 'checkpoints/checkpoint-a.json', sha256: 'a'.repeat(64) };
    const failure = normalizeFailure({
      code: 'provider-failure',
      cause: 'the adapter timed out',
      stage: 'lead-step',
      suggestedAction: 'retry the operation',
    });
    const summary = summarizeTrace([
      event({ status: 'started', category: 'delegation' }),
      event({
        status: 'checkpointed',
        category: 'checkpoint',
        checkpoint: checkpointRef,
        code: 'lead.checkpoint.published',
      }),
      event({
        severity: 'error',
        status: 'failed',
        category: 'delegation',
        code: 'lead.step.delegation-failed',
        executionId: 'lead:f:a1',
        error: failure,
      }),
      event({ status: 'completed', category: 'lifecycle', code: 'lead.step.finished' }),
    ]);
    expect(summary.total).toBe(4);
    expect(summary.byStatus.started).toBe(1);
    expect(summary.byStatus.failed).toBe(1);
    expect(summary.byStatus.completed).toBe(1);
    expect(summary.checkpoints).toEqual([checkpointRef]);
    expect(summary.failures).toHaveLength(1);
    expect(summary.failures[0]!.code).toBe('provider-failure');
    expect(summary.failures[0]!.executionId).toBe('lead:f:a1');
    expect(summary.recoveryAction).toBe('retry the operation');
  });

  it('is empty for an empty trace and flags degradation events', () => {
    const empty = summarizeTrace([]);
    expect(empty.total).toBe(0);
    expect(empty.recoveryAction).toBeUndefined();
    expect(
      summarizeTrace([
        event({ code: 'diagnostics.recorder-degraded', status: 'failed', severity: 'warning' }),
      ]).degraded,
    ).toBe(true);
  });
});

describe('InMemoryDiagnosticRecorder', () => {
  it('keeps every event in order', () => {
    const recorder = new InMemoryDiagnosticRecorder();
    recorder.record(event({ code: 'a.b.c' }));
    recorder.record(event({ code: 'd.e.f' }));
    expect(recorder.all.map((e) => e.code)).toEqual(['a.b.c', 'd.e.f']);
  });
});

describe('readDiagnosticEvents', () => {
  it('fails loudly on a malformed line instead of silently skipping it', async () => {
    const root = newRoot();
    const { mkdirSync, writeFileSync } = await import('node:fs');
    mkdirSync(join(root, 'diagnostics'), { recursive: true });
    writeFileSync(join(root, 'diagnostics/events.jsonl'), `${JSON.stringify({ garbage: true })}\n`);
    expect(() => readDiagnosticEvents(root, 'diagnostics/events.jsonl')).toThrow(
      /not a valid diagnostic-event-1 record/,
    );
  });
});
