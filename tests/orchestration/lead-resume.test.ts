/**
 * PB-018: resume an interrupted task and retry failed work without repeating
 * completed research.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, relative } from 'node:path';
import { defaultBudgetLimits } from '../../src/orchestration/budget-controller.js';
import {
  readFieldCoverage,
  saveFieldCoverage,
  transitionField,
} from '../../src/orchestration/field-coverage.js';
import { LEAD_LOCK_FILE } from '../../src/orchestration/lead-lock.js';
import { readLeadPlan, saveLeadPlan } from '../../src/orchestration/lead-plan.js';
import { inspectLeadProgress } from '../../src/orchestration/lead-progress.js';
import { retryField } from '../../src/orchestration/lead-retry.js';
import {
  packetFileName,
  runLeadStep,
  type LeadStepResult,
} from '../../src/orchestration/lead-step.js';
import {
  delegatedField,
  packetFor,
  ScriptedRuntime,
  type ScriptedReply,
  sponsorRequest,
  stakeholderWorkspace,
  tempRoots,
} from '../helpers/lead-fixtures.js';

const { newRoot, cleanupRoots } = tempRoots('prebreak-lead-resume-test-');
afterEach(cleanupRoots);

const fixedNow = () => new Date('2026-10-18T12:00:00.000Z');
const fields = () => sponsorRequest().requestedFieldIds;
type Reply = (field: string, attempt: number) => ScriptedReply;

/** One Lead call with a fresh runtime; returns the result and the fields it delegated. */
async function call(
  workspace: string,
  reply: Reply,
  options: Parameters<typeof runLeadStep>[2] = {},
) {
  const runtime = new ScriptedRuntime(workspace, (request) => {
    const field = delegatedField(request);
    const attempts = readLeadPlan(workspace)!.steps.find((s) => s.fieldId === field)!.attempts;
    return reply(field, attempts);
  });
  await runtime.start();
  const result = await runLeadStep(workspace, runtime, { now: fixedNow, ...options });
  return { result, delegated: runtime.delegations.map(delegatedField) };
}

function summaryOf(result: LeadStepResult) {
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.summary;
}

async function runUntilDone(workspace: string, reply: Reply, options = {}) {
  const delegated: string[] = [];
  for (let i = 0; i < 30; i += 1) {
    const step = await call(workspace, reply, options);
    delegated.push(...step.delegated);
    if (summaryOf(step.result).done) return { last: summaryOf(step.result), delegated };
  }
  throw new Error('run did not finish');
}

/** The five sponsor fields: evidenced, not-found twice, requires-document, garbage, not-researched. */
function mixedReply(): Reply {
  const [evidenced, notFound, needsDocument, garbage, notResearched] = fields();
  return (field) => {
    if (field === evidenced) return { packet: packetFor(field, 'evidenced') };
    if (field === notFound) return { packet: packetFor(field, 'not-found') };
    if (field === needsDocument) return { packet: packetFor(field, 'requires-document') };
    if (field === garbage) return { text: 'not a packet' };
    if (field === notResearched) return { packet: packetFor(field, 'not-researched') };
    throw new Error(`unexpected field ${field}`);
  };
}

/** Every workspace file, by relative path, to its SHA-256. */
function fileHashes(workspace: string): Map<string, string> {
  const hashes = new Map<string, string>();
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else
        hashes.set(
          relative(workspace, path),
          createHash('sha256').update(readFileSync(path)).digest('hex'),
        );
    }
  };
  walk(workspace);
  return hashes;
}

/** A process id that existed and has exited. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {
    encoding: 'utf8',
  });
  return Number(child.stdout);
}

describe('PB-018: reconstruct state and identify completed, incomplete, and failed fields', () => {
  it('reports a run that has not started', () => {
    const workspace = stakeholderWorkspace(newRoot);
    const result = inspectLeadProgress(workspace);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.progress).toMatchObject({
      runStatus: 'not-started',
      counts: { completed: 0, incomplete: 5, failed: 0 },
    });
  });

  it('classifies every field of a finished run from its records alone', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    await runUntilDone(workspace, mixedReply());
    const [evidenced, notFound, needsDocument, garbage, notResearched] = fields();
    const result = inspectLeadProgress(workspace);
    if (!result.ok) throw new Error('inspection failed');
    const { progress } = result;
    expect(progress.runStatus).toBe('stopped');
    const byField = Object.fromEntries(progress.fields.map((f) => [f.fieldId, f]));
    expect(byField[evidenced!]).toMatchObject({ category: 'completed', retryable: false });
    expect(byField[needsDocument!]).toMatchObject({
      category: 'completed',
      findingStatus: 'requires-document',
    });
    expect(byField[notFound!]).toMatchObject({
      category: 'failed',
      findingStatus: 'not-found',
      retryable: true,
      attempts: 2,
    });
    expect(byField[notFound!]!.packets).toHaveLength(2);
    expect(byField[garbage!]).toMatchObject({
      category: 'failed',
      coverageState: 'remaining',
      retryable: true,
    });
    expect(byField[notResearched!]).toMatchObject({
      category: 'failed',
      coverageState: 'remaining',
    });
    expect(progress.counts).toEqual({ completed: 2, incomplete: 0, failed: 3 });
  });

  it('reports the recovery an interrupted call needs, without writing anything', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const [, second] = fields();
    await call(workspace, (field) => ({ packet: packetFor(field, 'evidenced') }));
    const plan = readLeadPlan(workspace)!;
    saveLeadPlan(workspace, {
      ...plan,
      steps: plan.steps.map((s) =>
        s.fieldId === second ? { ...s, status: 'delegated', attempts: 1 } : s,
      ),
    });
    saveFieldCoverage(
      workspace,
      transitionField(readFieldCoverage(workspace), second!, 'assigned'),
    );
    const before = fileHashes(workspace);

    const result = inspectLeadProgress(workspace);
    if (!result.ok) throw new Error('inspection failed');
    expect(result.progress.pendingRecovery).toEqual([
      `${second}: recovered an interrupted delegation (planned)`,
    ]);
    expect(fileHashes(workspace)).toEqual(before);
  });
});

describe('PB-018: an interrupted run resumes from preserved state', () => {
  it('resumes after a crash that left a stale lock and a half-finished delegation', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const reply: Reply = (field) => ({ packet: packetFor(field, 'evidenced') });
    const [first, second] = fields();
    await call(workspace, reply);
    const firstPacketPath = join(workspace, 'research/packets', packetFileName(first!, 1));
    const firstPacket = readFileSync(firstPacketPath);

    // The crashed call: lock left by a process that is gone, second field mid-delegation.
    const pid = deadPid();
    writeFileSync(
      join(workspace, LEAD_LOCK_FILE),
      `${JSON.stringify({ pid, hostname: hostname(), at: '2026-10-18T11:00:00.000Z' })}\n`,
    );
    const plan = readLeadPlan(workspace)!;
    saveLeadPlan(workspace, {
      ...plan,
      steps: plan.steps.map((s) =>
        s.fieldId === second ? { ...s, status: 'delegated', attempts: 1 } : s,
      ),
    });
    saveFieldCoverage(
      workspace,
      transitionField(readFieldCoverage(workspace), second!, 'assigned'),
    );

    const { last, delegated } = await runUntilDone(workspace, reply);
    expect(last.outcome).toBe('finished');
    // Completed research is not repeated: the first field is never delegated again.
    expect(delegated).not.toContain(first);
    expect(delegated.filter((f) => f === second)).toHaveLength(1);
    expect(readFieldCoverage(workspace).records.every((r) => r.state === 'completed')).toBe(true);
    expect(readFileSync(firstPacketPath)).toEqual(firstPacket);

    const history = readLeadPlan(workspace)!.history.flatMap((entry) => entry.changes);
    expect(history.join('\n')).toContain(`reclaimed a stale lock left by process ${pid}`);
    expect(history).toContain(`${second}: recovered an interrupted delegation (planned)`);
  });

  for (const [label, lock] of [
    ['held by a live process', () => ({ pid: process.ppid, hostname: hostname(), at: 'now' })],
    ['written on another machine', () => ({ pid: deadPid(), hostname: 'another-host', at: 'now' })],
  ] as const) {
    it(`does not reclaim a lock ${label}`, async () => {
      const workspace = stakeholderWorkspace(newRoot);
      writeFileSync(join(workspace, LEAD_LOCK_FILE), `${JSON.stringify(lock())}\n`);
      const { result, delegated } = await call(workspace, (field) => ({
        packet: packetFor(field, 'evidenced'),
      }));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors[0]).toMatchObject({ code: 'locked' });
      expect(delegated).toEqual([]);
    });
  }
});

describe('PB-018: retry one failed assignment, preserving unrelated work', () => {
  it('retries one remaining field without deleting or rerunning anything else', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    await runUntilDone(workspace, mixedReply());
    const [, , , garbage] = fields();
    const coverageBefore = readFieldCoverage(workspace);
    const planBefore = readLeadPlan(workspace)!;
    const hashesBefore = fileHashes(workspace);

    const retried = retryField(workspace, garbage!, {
      reason: 'specialist prompt fixed',
      now: fixedNow,
    });
    expect(retried.ok).toBe(true);
    if (!retried.ok) return;
    expect(retried.retry).toMatchObject({
      fieldId: garbage,
      fromState: 'remaining',
      previousAttempts: 2,
      newMaxAttempts: 3,
    });

    // Only the retried field's coverage and step changed.
    const coverageAfter = readFieldCoverage(workspace);
    for (const [index, record] of coverageBefore.records.entries()) {
      if (record.fieldId === garbage) expect(coverageAfter.records[index]!.state).toBe('pending');
      else expect(coverageAfter.records[index]).toEqual(record);
    }
    const planAfter = readLeadPlan(workspace)!;
    for (const [index, step] of planBefore.steps.entries()) {
      if (step.fieldId !== garbage) expect(planAfter.steps[index]).toEqual(step);
    }
    // Every packet and every other file is byte-identical; nothing was deleted.
    for (const [path, hash] of hashesBefore) {
      if (path === 'plan/lead-plan.json' || path === 'coverage/field-coverage.json') continue;
      expect(fileHashes(workspace).get(path), path).toBe(hash);
    }
    expect(planAfter.retries).toHaveLength(1);

    // The next calls delegate only the retried field, then finish.
    const { last, delegated } = await runUntilDone(workspace, (field) => ({
      packet: packetFor(field, 'evidenced'),
    }));
    expect(delegated).toEqual([garbage]);
    expect(last.outcome).toBe('finished');
    expect(readFieldCoverage(workspace).records.find((r) => r.fieldId === garbage)).toMatchObject({
      state: 'completed',
      findingStatus: 'evidenced',
    });
    for (const [path, hash] of hashesBefore) {
      if (!path.startsWith('research/packets/')) continue;
      expect(fileHashes(workspace).get(path), path).toBe(hash);
    }
  });

  it('retries a field completed as not-found, keeping its earlier packets', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    await runUntilDone(workspace, mixedReply());
    const [, notFound] = fields();
    const retried = retryField(workspace, notFound!, {
      reason: 'the county records are online now',
      now: fixedNow,
    });
    expect(retried.ok).toBe(true);
    if (!retried.ok) return;
    expect(retried.retry).toMatchObject({ fromState: 'completed', fromFindingStatus: 'not-found' });
    const record = readFieldCoverage(workspace).records.find((r) => r.fieldId === notFound)!;
    expect(record.state).toBe('pending');
    expect(record.findingStatus).toBeUndefined();

    const { delegated } = await runUntilDone(workspace, (field) => ({
      packet: packetFor(field, 'evidenced'),
    }));
    expect(delegated).toEqual([notFound]);
    const progress = inspectLeadProgress(workspace);
    if (!progress.ok) throw new Error('inspection failed');
    const field = progress.progress.fields.find((f) => f.fieldId === notFound)!;
    expect(field).toMatchObject({ category: 'completed', findingStatus: 'evidenced', retries: 1 });
    expect(field.packets).toHaveLength(3);
  });

  it('refuses to retry fields that have not failed', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const [evidenced, , , ,] = fields();
    expect(retryField(workspace, evidenced!, { reason: 'x' })).toMatchObject({
      ok: false,
      errors: [{ code: 'not-started' }],
    });
    await call(workspace, mixedReply());
    const [, second] = fields();
    expect(retryField(workspace, evidenced!, { reason: 'x' })).toMatchObject({
      ok: false,
      errors: [{ code: 'not-retryable' }],
    });
    expect(retryField(workspace, second!, { reason: 'x' })).toMatchObject({
      ok: false,
      errors: [{ code: 'not-retryable' }],
    });
    expect(retryField(workspace, 'parcel.not_requested', { reason: 'x' })).toMatchObject({
      ok: false,
      errors: [{ code: 'unknown-field' }],
    });
    expect(retryField(workspace, second!, { reason: '  ' })).toMatchObject({ ok: false });
  });

  it('refuses while another call holds the lock', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    await runUntilDone(workspace, mixedReply());
    writeFileSync(join(workspace, LEAD_LOCK_FILE), '{}\n');
    expect(retryField(workspace, fields()[3]!, { reason: 'x' })).toMatchObject({
      ok: false,
      errors: [{ code: 'locked' }],
    });
  });

  it('records a stale lock it reclaims, when a retry is the first call after a crash', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    await runUntilDone(workspace, mixedReply());
    const pid = deadPid();
    writeFileSync(
      join(workspace, LEAD_LOCK_FILE),
      `${JSON.stringify({ pid, hostname: hostname(), at: '2026-10-18T11:00:00.000Z' })}\n`,
    );
    const retried = retryField(workspace, fields()[3]!, { reason: 'after a crash', now: fixedNow });
    expect(retried.ok).toBe(true);
    const changes = readLeadPlan(workspace)!.history.at(-1)!.changes;
    expect(changes[0]).toBe(
      `reclaimed a stale lock left by process ${pid} (since 2026-10-18T11:00:00.000Z), which no longer exists`,
    );
  });
});

describe('PB-018: record retries and enforce remaining budgets', () => {
  it('refuses a retry once the budget is used up, unless the limits are raised and recorded', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const limits = { ...defaultBudgetLimits(), maxResearchRounds: 2 };
    const { last } = await runUntilDone(workspace, mixedReply(), { limits });
    expect(last.outcome).toBe('finished');
    const [, , , garbage] = fields();

    const refused = retryField(workspace, garbage!, { reason: 'try again', now: fixedNow });
    expect(refused).toMatchObject({ ok: false, errors: [{ code: 'budget-exhausted' }] });
    expect(refused.ok ? '' : refused.errors[0]!.message).toMatch(/no research rounds remain/);
    expect(readLeadPlan(workspace)!.retries).toEqual([]);

    expect(
      retryField(workspace, garbage!, { reason: 'x', raiseLimits: { maxDelegationDepth: 2 } }),
    ).toMatchObject({ ok: false, errors: [{ code: 'invalid-limits' }] });
    expect(
      retryField(workspace, garbage!, { reason: 'x', raiseLimits: { maxToolCalls: 5000 } }),
    ).toMatchObject({ ok: false, errors: [{ code: 'invalid-limits' }] });

    const allowed = retryField(workspace, garbage!, {
      reason: 'one more round approved',
      raiseLimits: { maxResearchRounds: 3 },
      now: fixedNow,
    });
    expect(allowed.ok).toBe(true);
    if (!allowed.ok) return;
    expect(allowed.retry.limitsRaised).toMatchObject({
      from: { maxResearchRounds: 2 },
      to: { maxResearchRounds: 3 },
    });
    const plan = readLeadPlan(workspace)!;
    expect(plan.limits.maxResearchRounds).toBe(3);
    // Usage so far still counts against the raised limits.
    expect(plan.budget.totals.researchRounds).toBe(2);

    const { delegated } = await runUntilDone(workspace, (field) => ({
      packet: packetFor(field, 'evidenced'),
    }));
    expect(delegated).toEqual([garbage]);
    expect(readLeadPlan(workspace)!.budget.totals.researchRounds).toBe(3);
  });

  it('clears a recorded exhaustion only through a raise, and records what it cleared', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const limits = { ...defaultBudgetLimits(), maxToolCalls: 3 };
    await runUntilDone(
      workspace,
      (field) => ({ packet: packetFor(field, 'evidenced'), toolCalls: 5 }),
      {
        limits,
      },
    );
    const [, second] = fields();
    expect(readLeadPlan(workspace)!.budget.exhaustion).toBeDefined();
    expect(retryField(workspace, second!, { reason: 'x' })).toMatchObject({
      ok: false,
      errors: [{ code: 'budget-exhausted' }],
    });
    const raised = retryField(workspace, second!, {
      reason: 'budget approved',
      raiseLimits: { maxToolCalls: 100 },
      now: fixedNow,
    });
    expect(raised.ok).toBe(true);
    if (!raised.ok) return;
    expect(raised.retry.limitsRaised?.clearedExhaustion).toMatchObject({ limit: 'maxToolCalls' });
    expect(readLeadPlan(workspace)!.budget.exhaustion).toBeUndefined();
  });
});
