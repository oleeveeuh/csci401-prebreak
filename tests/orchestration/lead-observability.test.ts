/**
 * Workspace Lead observability (PB-048): parent-to-child trace correlation,
 * failure normalization at every boundary, checkpoints at the Lead's
 * boundaries, resume/recovery events, and the property that diagnostics
 * never change a run's outcome or its artifacts' identities.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ToolDenialRecord } from '../../src/harness/types.js';
import { MockHarnessRuntime } from '../../src/harness/mock-runtime.js';
import { defaultRoleToolPolicies } from '../../src/harness/tool-permissions.js';
import {
  delegatedField,
  packetFor,
  ScriptedRuntime,
  stakeholderWorkspace,
  tempRoots,
  type ScriptedReply,
} from '../helpers/lead-fixtures.js';
import {
  InMemoryDiagnosticRecorder,
  JsonlFileDiagnosticRecorder,
  readDiagnosticEvents,
  summarizeTrace,
} from '../../src/orchestration/diagnostics.js';
import { readTaskCheckpoints } from '../../src/orchestration/checkpoints.js';
import { runLeadStep } from '../../src/orchestration/lead-step.js';
import { LEAD_PLAN_FILE } from '../../src/orchestration/lead-plan.js';

const { newRoot, cleanupRoots } = tempRoots('prebreak-lead-obs-');
afterEach(cleanupRoots);

const RUN_ID = 'run-obs-1';

/** One successful delegation, then stop (only one field in the default request). */
const oneEvidenced = (): ScriptedReply => ({ packet: packetFor('parcel.apn', 'evidenced') });

describe('lead-step trace correlation', () => {
  it('links the delegation, reply, publication, and checkpoint through one executionId', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const diagnostics = new InMemoryDiagnosticRecorder();
    const runtime = new ScriptedRuntime(workspace, () => oneEvidenced());
    await runtime.start();

    const result = await runLeadStep(workspace, runtime, {
      diagnostics,
      runId: RUN_ID,
      limits: { ...defaultLimits(), maxToolCalls: 50, maxTokens: 100_000 },
    });
    expect(result.ok).toBe(true);

    const events = diagnostics.all;
    const codes = events.map((e) => e.code);
    expect(codes).toContain('lead.step.started');
    expect(codes).toContain('lead.step.delegation-started');
    expect(codes).toContain('lead.step.reply-received');
    expect(codes).toContain('lead.step.packet-published');
    expect(codes).toContain('lead.checkpoint.published');

    // Every event of the run carries the run identity.
    for (const event of events) expect(event.runId).toBe(RUN_ID);

    // The delegation events share one assignment-stable executionId, and the
    // child session links to it — correlation never rests on timestamps.
    const started = events.find((e) => e.code === 'lead.step.delegation-started')!;
    const received = events.find((e) => e.code === 'lead.step.reply-received')!;
    const published = events.find((e) => e.code === 'lead.step.packet-published')!;
    expect(started.executionId).toMatch(/^lead:parcel\.apn:attempt-1$/);
    expect(received.executionId).toBe(started.executionId);
    expect(published.executionId).toBe(started.executionId);
    expect(received.sessionId).toBe(runtime.delegations[0] ? 'scripted-1' : undefined);
    expect(started.delegationDepth).toBe(1);
    expect(started.role).toBeDefined();

    // The published event names the artifact and its content hash.
    expect(published.artifact?.path).toMatch(/^research\/packets\/[a-f0-9]{64}-1\.json$/);
    expect(published.artifact?.sha256).toMatch(/^[a-f0-9]{64}$/);

    // Checkpoints are published, hash-bound, and readable through the
    // verified reader (write-ahead + validated-result boundaries).
    const checkpoints = readTaskCheckpoints(workspace, taskIdOf(workspace));
    expect(checkpoints.length).toBeGreaterThanOrEqual(2);
    expect(checkpoints.map((c) => c.stage)).toContain('child-launch-accepted');
    expect(checkpoints.map((c) => c.stage)).toContain('child-result-validated');
    const summary = summarizeTrace(events);
    expect(summary.failures).toHaveLength(0);
    expect(summary.byStatus.published).toBeGreaterThanOrEqual(1);
  });

  it('records a launch denied before the child started, with the denial in the audit log', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const diagnostics = new InMemoryDiagnosticRecorder();
    const denials: ToolDenialRecord[] = [];
    // A policy table with no row for the child role: the launch is denied
    // before any session starts, and the runtime records the denial. The
    // config goes in the constructor; start() takes no taskId, which would
    // reset the wiring.
    const runtime = new MockHarnessRuntime(workspace, {
      // Only the Lead keeps a policy row: whatever role the plan picks, the
      // child launch is denied before any session starts.
      roleToolPolicies: defaultRoleToolPolicies().filter(
        (policy) => policy.role === 'workspace-lead',
      ),
      denialRecorder: { record: (denial) => denials.push(denial) },
      taskId: 'task-1',
    });
    await runtime.start();

    const result = await runLeadStep(workspace, runtime, { diagnostics, runId: RUN_ID });
    expect(result.ok).toBe(true);
    expect(result.ok && result.summary.outcome).toBe('delegation-failed');

    const failed = diagnostics.all.find((e) => e.code === 'lead.step.delegation-failed')!;
    expect(failed.status).toBe('failed');
    expect(failed.error?.code).toBe('permission-denied');
    expect(failed.error?.partialWorkPreserved).toBe(true);
    // The child never started: no reply event exists for this execution.
    expect(
      diagnostics.all.some(
        (e) => e.code === 'lead.step.reply-received' && e.executionId === failed.executionId,
      ),
    ).toBe(false);
    // The audit stream (denials) is separate from diagnostics and intact.
    expect(denials.length).toBeGreaterThan(0);
    expect(denials.every((denial) => denial.outcome === 'denied')).toBe(true);
  });
});

describe('lead-step budget diagnostics', () => {
  it('records exhaustion BEFORE an assignment: the scout is not launched and the checkpoint says resumable', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const diagnostics = new InMemoryDiagnosticRecorder();

    // First run: the reply is accepted, and recording its usage exhausts the
    // tool-call budget, which stops the run honestly.
    const runtime = new ScriptedRuntime(workspace, () => ({
      ...oneEvidenced(),
      toolCalls: 2,
    }));
    await runtime.start();
    const first = await runLeadStep(workspace, runtime, {
      diagnostics,
      limits: { ...defaultLimits(), maxToolCalls: 1 },
    });
    expect(first.ok && first.summary.outcome === 'budget-exhausted').toBe(true);
    const exhausted = diagnostics.all.find((e) => e.code === 'lead.step.budget-exhausted')!;
    expect(exhausted.status).toBe('limited');
    expect(exhausted.error?.code).toBe('budget-exhausted');
    expect(exhausted.error?.retryable).toBe(false);
    expect(exhausted.error?.partialWorkPreserved).toBe(true);

    // A resume call records the exhaustion again (the run stays stopped),
    // launches nothing, and the checkpoint names the recovery action.
    const before = readTaskCheckpoints(workspace, taskIdOf(workspace)).length;
    const delegationsBefore = diagnostics.all.filter(
      (e) => e.code === 'lead.step.delegation-started',
    ).length;
    const resumedRuntime = new ScriptedRuntime(workspace, () => oneEvidenced());
    await resumedRuntime.start();
    const second = await runLeadStep(workspace, resumedRuntime, {
      diagnostics,
    });
    expect(second.ok && second.summary.outcome === 'budget-exhausted').toBe(true);
    // Exhaustion BEFORE an assignment: no further launch was recorded.
    const delegationsAfter = diagnostics.all.filter(
      (e) => e.code === 'lead.step.delegation-started',
    ).length;
    expect(delegationsAfter).toBe(delegationsBefore);
    const stopCheckpoints = readTaskCheckpoints(workspace, taskIdOf(workspace));
    // The stopped state is unchanged, so the second stop checkpoint collapses
    // onto the same content-addressed artifact (repeat-safe), never grows a
    // false history.
    expect(stopCheckpoints.length).toBeGreaterThanOrEqual(before);
    const latest = stopCheckpoints[stopCheckpoints.length - 1]!;
    expect(latest.stage).toBe('run-stopped');
    expect(latest.status).toBe('resumable');
    expect(latest.failedStages[0]?.reason).toContain('budget exhausted');
    // A resumable checkpoint carries no error: recovery lives in its note.
    expect(latest.error).toBeUndefined();
    expect(latest.note).toContain('retryField');
  });

  it('records exhaustion DURING an assignment: the reply is still judged, then the run stops', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const diagnostics = new InMemoryDiagnosticRecorder();
    const runtime = new ScriptedRuntime(workspace, () => ({
      ...oneEvidenced(),
      toolCalls: 6,
    }));
    await runtime.start();
    // Enough headroom that the reply itself is judged, then the recording of
    // its usage crosses the limit and stops the run.
    const result = await runLeadStep(workspace, runtime, {
      diagnostics,
      limits: { ...defaultLimits(), maxToolCalls: 5 },
    });
    expect(result.ok && result.summary.outcome).toBe('budget-exhausted');
    expect(result.ok && result.summary.fieldId).toBe('parcel.apn');
    // The reply that used up the budget was still judged and kept.
    expect(diagnostics.all.some((e) => e.code === 'lead.step.packet-published')).toBe(true);
    const exhausted = diagnostics.all.find((e) => e.code === 'lead.step.budget-exhausted')!;
    expect(exhausted.detail?.coverage).toBeDefined();
    expect(exhausted.budgetRemaining?.maxToolCalls).toBe(0);
  });
});

describe('lead-step reply diagnostics', () => {
  it('records a malformed reply with a bounded, sanitized error', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const diagnostics = new InMemoryDiagnosticRecorder();
    const runtime = new ScriptedRuntime(workspace, () => ({ text: 'not json at all' }));
    await runtime.start();
    const result = await runLeadStep(workspace, runtime, { diagnostics, runId: RUN_ID });
    expect(result.ok && result.summary.outcome).toBe('rejected');
    const rejected = diagnostics.all.find((e) => e.code === 'lead.step.reply-rejected')!;
    expect(rejected.error?.code).toBe('malformed-response');
    expect(rejected.error?.message.length).toBeLessThanOrEqual(1024);
    expect(rejected.executionId).toMatch(/^lead:parcel\.apn:attempt-1$/);
  });

  it('records a validation rejection after a response was received (identity mismatch)', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const diagnostics = new InMemoryDiagnosticRecorder();
    // A well-formed packet for ANOTHER field: the reply arrived and parsed,
    // but its identity binding fails.
    const runtime = new ScriptedRuntime(workspace, () => ({
      packet: { ...packetFor('zoning.height_limit', 'evidenced'), catalogRowId: 'other.field' },
    }));
    await runtime.start();
    const result = await runLeadStep(workspace, runtime, { diagnostics, runId: RUN_ID });
    expect(result.ok && result.summary.outcome).toBe('rejected');
    const rejected = diagnostics.all.find((e) => e.code === 'lead.step.reply-rejected')!;
    expect(rejected.error?.code).toBe('identity-mismatch');
    expect(rejected.sessionId).toBe('scripted-1');
  });

  it('a delegation-failed event normalizes the provider error and preserves recovery state', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const diagnostics = new InMemoryDiagnosticRecorder();
    const runtime = new ScriptedRuntime(workspace, () => ({ error: 'adapter exploded' }));
    await runtime.start();
    const result = await runLeadStep(workspace, runtime, { diagnostics, runId: RUN_ID });
    expect(result.ok && result.summary.outcome).toBe('delegation-failed');
    const failed = diagnostics.all.find((e) => e.code === 'lead.step.delegation-failed')!;
    // A bare Error from the adapter boundary classifies as internal-error;
    // the adapters' own HarnessRuntimeError classifies as provider-failure.
    expect(failed.error?.code).toBe('internal-error');
    expect(failed.error?.retryable).toBe(false);
    expect(failed.error?.partialWorkPreserved).toBe(true);
    expect(failed.error?.fieldId).toBe('parcel.apn');
    expect(failed.error?.message).not.toContain(workspace);
  });
});

describe('lead-step checkpoints and resume', () => {
  it('checkpoint persistence failure is an event, and resumability stays honest', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    // A file where the checkpoints directory would be created: publication
    // fails for every checkpoint of this run.
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'checkpoints'), 'not a directory');
    const diagnostics = new InMemoryDiagnosticRecorder();
    const runtime = new ScriptedRuntime(workspace, () => oneEvidenced());
    await runtime.start();
    const result = await runLeadStep(workspace, runtime, { diagnostics, runId: RUN_ID });
    // The run itself succeeds: the plan and coverage files are canonical.
    expect(result.ok && result.summary.outcome).toBe('accepted');
    const failed = diagnostics.all.filter((e) => e.code === 'lead.checkpoint.failed');
    expect(failed.length).toBeGreaterThanOrEqual(1);
    expect(failed[0]!.error?.code).toBe('checkpoint-failed');
    expect(failed[0]!.error?.suggestedAction).toContain('plan and coverage');
    // The checkpoint area is unusable, so reading it fails loudly — it never
    // reports an empty (or false-resumable) history.
    expect(() => readTaskCheckpoints(workspace, taskIdOf(workspace))).toThrow(/not a directory/);
  });

  it('a resumed call emits resumed + recovery events and never reruns completed work', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const diagnostics = new InMemoryDiagnosticRecorder();
    const firstRuntime = new ScriptedRuntime(workspace, () => oneEvidenced());
    await firstRuntime.start();
    const first = await runLeadStep(workspace, firstRuntime, {
      diagnostics,
      runId: RUN_ID,
    });
    // One accepted packet for the plan's first field; later fields stay for
    // the next call.
    expect(first.ok && first.summary.outcome).toBe('accepted');

    // Simulate an interrupted delegation: the plan says 'delegated' but no
    // reply ever arrived. The next call must recover and record it.
    const plan = JSON.parse(readFileSync(join(workspace, LEAD_PLAN_FILE), 'utf8')) as {
      steps: Array<{ fieldId: string; status: string }>;
    };
    const interruptedField = plan.steps[0]!.fieldId;
    plan.steps[0]!.status = 'delegated';
    const saved = JSON.parse(readFileSync(join(workspace, LEAD_PLAN_FILE), 'utf8')) as Record<
      string,
      unknown
    >;
    writeFileSync(
      join(workspace, LEAD_PLAN_FILE),
      `${JSON.stringify({ ...saved, steps: plan.steps }, null, 2)}\n`,
    );

    const runtime = new ScriptedRuntime(workspace, () => oneEvidenced());
    await runtime.start();
    const second = await runLeadStep(workspace, runtime, { diagnostics, runId: RUN_ID });
    expect(second.ok).toBe(true);
    const recovered = diagnostics.all.find((e) => e.code === 'lead.recovery.applied')!;
    expect(recovered.status).toBe('resumed');
    // Coverage is the newer record: the field was completed, and the stale
    // 'delegated' plan step is corrected against it.
    expect(JSON.stringify(recovered.detail)).toContain('recovered a completed field');
    // The resumed call is visible as a resumed execution of the same plan.
    expect(diagnostics.all.some((e) => e.code === 'lead.step.resumed')).toBe(true);
    // Completed work is never rerun: the recovered field is done, and the
    // only delegation of this call is for the NEXT field of the plan.
    expect(runtime.delegations).toHaveLength(1);
    expect(delegatedField(runtime.delegations[0]!)).not.toBe(interruptedField);
    const recoveredDelegation = diagnostics.all
      .filter((e) => e.code === 'lead.step.delegation-started')
      .at(-1)!;
    expect(recoveredDelegation.detail?.fieldId).not.toBe(interruptedField);
  });

  it('identical outputs keep identical artifact identities regardless of elapsed time', async () => {
    const firstWorkspace = stakeholderWorkspace(newRoot);
    const secondWorkspace = stakeholderWorkspace(newRoot);
    const firstRuntime = new ScriptedRuntime(firstWorkspace, () => oneEvidenced());
    const secondRuntime = new ScriptedRuntime(secondWorkspace, () => ({
      ...oneEvidenced(),
      elapsedMs: 987_654,
    }));
    await firstRuntime.start();
    await secondRuntime.start();
    await runLeadStep(firstWorkspace, firstRuntime, {});
    await runLeadStep(secondWorkspace, secondRuntime, {});
    const firstPacket = readFileSync(
      join(firstWorkspace, 'research', 'packets', packetName(firstWorkspace)),
    );
    const secondPacket = readFileSync(
      join(secondWorkspace, 'research', 'packets', packetName(secondWorkspace)),
    );
    expect(packetName(secondWorkspace)).toBe(packetName(firstWorkspace));
    expect(secondPacket.equals(firstPacket)).toBe(true);
    // The checkpoints of the same logical boundary differ only by their
    // recorded usage, never by the artifacts they bind.
    const first = readTaskCheckpoints(firstWorkspace, taskIdOf(firstWorkspace));
    const second = readTaskCheckpoints(secondWorkspace, taskIdOf(secondWorkspace));
    expect(first.map((c) => c.stage)).toEqual(second.map((c) => c.stage));
  });
});

describe('lead-step audit events survive diagnostic suppression', () => {
  it('a severity floor drops started events but never failures or checkpoints', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const runtime = new ScriptedRuntime(workspace, () => ({ error: 'no model here' }));
    await runtime.start();
    const result = await runLeadStep(workspace, runtime, {
      diagnostics: new JsonlFileDiagnosticRecorder(join(workspace, 'diagnostics/events.jsonl'), {
        redactRoots: [workspace],
        minSeverity: 'info',
      }),
      runId: RUN_ID,
    });
    expect(result.ok && result.summary.outcome).toBe('delegation-failed');
    const events = readDiagnosticEvents(workspace, 'diagnostics/events.jsonl');
    const codes = new Set(events.map((e) => e.code));
    // Suppressed: the low-value debug events.
    expect(codes.has('lead.step.started')).toBe(false);
    expect(codes.has('lead.step.resumed')).toBe(false);
    // At the severity floor: info events are kept (delegation-started).
    expect(codes.has('lead.step.delegation-started')).toBe(true);
    // Never suppressed: the failure and every checkpoint.
    expect(codes.has('lead.step.delegation-failed')).toBe(true);
    expect(codes.has('lead.checkpoint.published')).toBe(true);
    // Every surviving line is schema-valid and path-redacted.
    for (const event of events) {
      expect(JSON.stringify(event)).not.toContain(workspace);
    }
  });

  it('a failing diagnostic recorder never changes the step outcome', async () => {
    const quietWorkspace = stakeholderWorkspace(newRoot);
    const loudWorkspace = stakeholderWorkspace(newRoot);
    const quiet = new ScriptedRuntime(quietWorkspace, () => oneEvidenced());
    await quiet.start();
    const withoutDiagnostics = await runLeadStep(quietWorkspace, quiet, {});
    const loud = new ScriptedRuntime(loudWorkspace, () => oneEvidenced());
    await loud.start();
    const failingRecorder: InMemoryDiagnosticRecorder = Object.assign(
      new InMemoryDiagnosticRecorder(),
      {
        record() {
          throw new Error('disk full');
        },
      },
    );
    const withBrokenDiagnostics = await runLeadStep(loudWorkspace, loud, {
      diagnostics: failingRecorder,
      runId: RUN_ID,
    });
    expect(withoutDiagnostics.ok && withBrokenDiagnostics.ok).toBe(true);
    expect(
      withBrokenDiagnostics.ok && withoutDiagnostics.ok
        ? withBrokenDiagnostics.summary.outcome === withoutDiagnostics.summary.outcome
        : false,
    ).toBe(true);
    // Nothing was recorded through the broken recorder; no partial file.
    expect(existsSync(join(loudWorkspace, 'diagnostics'))).toBe(false);
  });
});

// ── helpers ────────────────────────────────────────────────────────────────

function defaultLimits() {
  return {
    maxResearchRounds: 3,
    maxDelegationDepth: 1,
    maxTokens: 2_000_000,
    maxToolCalls: 2_000,
    maxElapsedMs: 30 * 60 * 1000,
    maxEstimatedCostUsd: 25,
  };
}

function taskIdOf(workspace: string): string {
  const workspaceJson = JSON.parse(readFileSync(join(workspace, 'workspace.json'), 'utf8')) as {
    taskId: string;
  };
  return workspaceJson.taskId;
}

function packetName(workspace: string): string {
  return readdirSync(join(workspace, 'research', 'packets')).sort()[0]!;
}
