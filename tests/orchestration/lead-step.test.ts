import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  readFieldCoverage,
  saveFieldCoverage,
  transitionField,
} from '../../src/orchestration/field-coverage.js';
import { LEAD_PLAN_FILE, readLeadPlan, saveLeadPlan } from '../../src/orchestration/lead-plan.js';
import { LEAD_PACKETS_DIR, loadLeadState } from '../../src/orchestration/lead-state.js';
import {
  LEAD_LOCK_FILE,
  LEAD_REJECTED_REPLIES_DIR,
  nextRole,
  packetFileName,
  runLeadStep,
  type LeadStepResult,
} from '../../src/orchestration/lead-step.js';
import { defaultBudgetLimits } from '../../src/orchestration/budget-controller.js';
import { leadPacketId } from '../../src/orchestration/lead-dispatch.js';
import { getField } from '../../src/schemas/field-catalog.js';
import { DOMAIN_ROLES } from '../../src/orchestration/lead-plan.js';
import {
  delegatedField,
  packetFor,
  readJson,
  ScriptedRuntime,
  type ScriptedReply,
  sponsorRequest,
  stakeholderWorkspace,
  tempRoots,
} from '../helpers/lead-fixtures.js';

const { newRoot, cleanupRoots } = tempRoots('prebreak-lead-step-test-');
afterEach(cleanupRoots);

const fixedNow = () => new Date('2026-10-17T12:00:00.000Z');
const fields = () => sponsorRequest().requestedFieldIds;

/** One Lead call with a fresh, started runtime: nothing carries over in memory. */
async function step(
  workspace: string,
  reply: (field: string, attempt: number) => ScriptedReply,
  options: Parameters<typeof runLeadStep>[2] = {},
): Promise<{ result: LeadStepResult; runtime: ScriptedRuntime }> {
  const runtime = new ScriptedRuntime(workspace, (request) => {
    const field = delegatedField(request);
    const plan = readLeadPlan(workspace)!;
    const attempts = plan.steps.find((s) => s.fieldId === field)!.attempts;
    return reply(field, attempts);
  });
  await runtime.start();
  const result = await runLeadStep(workspace, runtime, { now: fixedNow, ...options });
  return { result, runtime };
}

function summaryOf(result: LeadStepResult) {
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.summary;
}

const coverageState = (workspace: string, field: string) =>
  readFieldCoverage(workspace).records.find((record) => record.fieldId === field)!;

describe('runLeadStep: one call', () => {
  it('plans, starts round 1, delegates the first field, and accepts its packet', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const [first] = fields();
    const { result, runtime } = await step(workspace, (field) => ({
      packet: packetFor(field, 'evidenced'),
    }));

    expect(summaryOf(result)).toMatchObject({
      outcome: 'accepted',
      fieldId: first,
      round: 1,
      done: false,
    });
    expect(runtime.delegations).toHaveLength(1);
    const [request] = runtime.delegations;
    expect(request).toMatchObject({
      role: DOMAIN_ROLES[getField(first!)!.domain],
      delegationDepth: 1,
      toolAllowlist: ['read'],
    });
    expect(request!.task).toContain(first);
    expect(request!.task).toContain('City of Example');

    expect(coverageState(workspace, first!)).toMatchObject({
      state: 'completed',
      findingStatus: 'evidenced',
    });
    expect(existsSync(join(workspace, LEAD_PACKETS_DIR, packetFileName(first!, 1)))).toBe(true);
    const plan = readLeadPlan(workspace)!;
    expect(plan.steps[0]).toMatchObject({ status: 'done', attempts: 1 });
    expect(plan.history.map((entry) => entry.reason)).toEqual([
      'initial plan from the requested fields',
      `delegating ${first}`,
      `revised after the evidenced packet for ${first}`,
    ]);
    expect(plan.revision).toBe(3);
    expect(existsSync(join(workspace, LEAD_LOCK_FILE))).toBe(false);
  });

  it('never writes the evidence ledger', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    await step(workspace, (field) => ({ packet: packetFor(field, 'evidenced') }));
    expect(readdirSync(join(workspace, 'evidence'))).toEqual([]);
  });

  it('picks up where the previous call stopped, from disk alone', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const [first, second] = fields();
    const reply = (field: string) => ({ packet: packetFor(field, 'evidenced') });
    expect(summaryOf((await step(workspace, reply)).result).fieldId).toBe(first);
    const { result, runtime } = await step(workspace, reply);
    expect(summaryOf(result).fieldId).toBe(second);
    expect(runtime.delegations.map(delegatedField)).toEqual([second]);
  });
});

describe('runLeadStep: validating replies', () => {
  for (const [label, reply, reason] of [
    ['a reply that is not JSON', { text: 'I could not do it' }, /reply is not JSON/],
    [
      'a reply that is not a Research Packet',
      { text: '{"packetVersion":1}' },
      /not a valid Research Packet/,
    ],
  ] as const) {
    it(`rejects ${label} and adopts nothing`, async () => {
      const workspace = stakeholderWorkspace(newRoot);
      const [first] = fields();
      const { result } = await step(workspace, () => reply);
      expect(summaryOf(result)).toMatchObject({ outcome: 'rejected', fieldId: first });
      expect(coverageState(workspace, first!).state).toBe('pending');
      expect(existsSync(join(workspace, LEAD_PACKETS_DIR))).toBe(false);
      const plan = readLeadPlan(workspace)!;
      expect(plan.steps[0]).toMatchObject({ status: 'planned', attempts: 1 });
      expect(plan.steps[0]!.note).toMatch(reason);
    });
  }

  it('keeps a rejected reply for diagnosis', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const [first] = fields();
    await step(workspace, () => ({ text: 'I could not do it' }));
    const kept = `${LEAD_REJECTED_REPLIES_DIR}/${first}-attempt-1.txt`;
    expect(readFileSync(join(workspace, kept), 'utf8')).toBe('I could not do it');
    expect(readLeadPlan(workspace)!.steps[0]!.note).toContain(kept);
  });

  it('accepts a packet wrapped in prose and a code fence', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const [first] = fields();
    const packet = JSON.stringify(packetFor(first!, 'evidenced'));
    const { result } = await step(workspace, () => ({
      text: `Here is the packet:\n\`\`\`json\n${packet}\n\`\`\``,
    }));
    expect(summaryOf(result)).toMatchObject({ outcome: 'accepted', fieldId: first });
    expect(coverageState(workspace, first!).state).toBe('completed');
  });

  it('fills the packet fields the Lead owns when the reply leaves them out', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const [first] = fields();
    const {
      packetVersion: _v,
      packetId: _id,
      task: _task,
      usage: _usage,
      producedAt: _at,
      ...research
    } = packetFor(first!, 'evidenced');
    const { result } = await step(workspace, () => ({ text: JSON.stringify(research) }));
    expect(summaryOf(result)).toMatchObject({ outcome: 'accepted', fieldId: first });
    const saved = readJson(join(workspace, LEAD_PACKETS_DIR, packetFileName(first!, 1))) as {
      packetId: string;
      task: { taskId: string; catalogRowId: string; createdAt: string };
      producedAt: string;
    };
    expect(saved.packetId).toBe(leadPacketId(first!, 1));
    expect(saved.task.catalogRowId).toBe(first);
    expect(saved.task.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(saved.task.taskId).toContain(first);
    expect(saved.producedAt).toBe(fixedNow().toISOString().slice(0, 10));
  });

  it('rejects a valid packet for a different field', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const [first, second] = fields();
    const { result } = await step(workspace, () => ({ packet: packetFor(second!, 'evidenced') }));
    expect(summaryOf(result).outcome).toBe('rejected');
    expect(readLeadPlan(workspace)!.steps[0]!.note).toContain(
      `packet is for ${second}, not the delegated ${first}`,
    );
    expect(coverageState(workspace, second!).state).toBe('pending');
  });

  it('drops a field after its last rejected attempt', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const [first] = fields();
    const reply = (field: string) =>
      field === first ? { text: 'nope' } : { packet: packetFor(field, 'evidenced') };
    for (let call = 0; call < fields().length + 1; call += 1) await step(workspace, reply);
    expect(readLeadPlan(workspace)!.steps[0]).toMatchObject({ status: 'dropped', attempts: 2 });
  });

  it('records a delegation failure and tries the field again later', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const [first] = fields();
    const { result } = await step(workspace, () => ({ error: 'specialist crashed' }));
    expect(summaryOf(result)).toMatchObject({ outcome: 'delegation-failed', fieldId: first });
    expect(coverageState(workspace, first!).state).toBe('pending');
    expect(readLeadPlan(workspace)!.steps[0]).toMatchObject({ status: 'planned', attempts: 1 });
    expect(readLeadPlan(workspace)!.steps[0]!.note).toMatch(/specialist crashed/);
  });
});

describe('runLeadStep: revising the plan', () => {
  it('retries a not-found field once with another role, in the next round', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const [first] = fields();
    const reply = (field: string) => ({
      packet: packetFor(field, field === first ? 'not-found' : 'evidenced'),
    });
    const firstCall = await step(workspace, reply);
    const firstRole = firstCall.runtime.delegations[0]!.role;
    expect(coverageState(workspace, first!).state).toBe('attempted');
    const planned = readLeadPlan(workspace)!.steps[0]!;
    expect(planned).toMatchObject({ status: 'planned', attempts: 1 });
    expect(planned.role).not.toBe(firstRole);

    // Round 1 covers the other fields first; then round 2 retries the first.
    for (let call = 1; call < fields().length; call += 1) {
      expect(summaryOf((await step(workspace, reply)).result).round).toBe(1);
    }
    const retry = await step(workspace, reply);
    expect(summaryOf(retry.result)).toMatchObject({ round: 2, fieldId: first });
    expect(retry.runtime.delegations[0]!.role).toBe(planned.role);
    expect(coverageState(workspace, first!)).toMatchObject({
      state: 'completed',
      findingStatus: 'not-found',
    });
  });

  it('stores every attempt of a retried field: one assignment, a packet id per attempt', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const [first] = fields();
    const reply = (field: string) => {
      const {
        packetVersion: _v,
        packetId: _id,
        task: _task,
        usage: _usage,
        producedAt: _at,
        ...research
      } = packetFor(field, field === first ? 'not-found' : 'evidenced');
      return { text: JSON.stringify(research) };
    };
    for (let call = 0; call <= fields().length; call += 1) await step(workspace, reply);
    const saved = [1, 2].map(
      (attempt) =>
        readJson(join(workspace, LEAD_PACKETS_DIR, packetFileName(first!, attempt))) as {
          packetId: string;
          task: { taskId: string };
        },
    );
    // The evidence store keys assignments by task id and refuses a differing
    // repeat, so the assignment is identical; the packet ids differ.
    expect(saved[0]!.task).toEqual(saved[1]!.task);
    expect(saved[0]!.packetId).not.toBe(saved[1]!.packetId);
    expect(coverageState(workspace, first!)).toMatchObject({
      state: 'completed',
      findingStatus: 'not-found',
    });
  });

  it('records a requires-document packet’s open questions once', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const reply = (field: string) => ({
      packet: packetFor(field, 'requires-document', { questionId: 'q-shared' }),
    });
    await step(workspace, reply);
    await step(workspace, reply);
    const saved = readJson(join(workspace, 'plan/open-questions.json')) as {
      questions: Array<{ questionId: string }>;
    };
    expect(saved.questions.map((question) => question.questionId)).toEqual(['q-shared']);
    expect(coverageState(workspace, fields()[0]!).findingStatus).toBe('requires-document');
  });

  it('keeps a not-researched field unfinished and retries it', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const [first] = fields();
    await step(workspace, (field) => ({ packet: packetFor(field, 'not-researched') }));
    expect(coverageState(workspace, first!).state).toBe('attempted');
    expect(readLeadPlan(workspace)!.steps[0]).toMatchObject({ status: 'planned', attempts: 1 });
  });
});

describe('runLeadStep: stopping', () => {
  it('finishes once every step is done, marking unfinished fields remaining', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const [first] = fields();
    const reply = (field: string) =>
      field === first ? { text: 'nope' } : { packet: packetFor(field, 'evidenced') };
    let last: LeadStepResult | undefined;
    for (let call = 0; call < 20; call += 1) {
      last = (await step(workspace, reply)).result;
      if (summaryOf(last).done) break;
    }
    expect(summaryOf(last!)).toMatchObject({ outcome: 'finished', done: true });
    expect(coverageState(workspace, first!).state).toBe('remaining');
    const counts = summaryOf(last!).coverage;
    expect(counts.completed + counts.remaining).toBe(fields().length);

    // A finished run stays finished and stops revising.
    const revision = readLeadPlan(workspace)!.revision;
    const again = await step(workspace, reply);
    expect(summaryOf(again.result).outcome).toBe('finished');
    expect(again.runtime.delegations).toEqual([]);
    expect(readLeadPlan(workspace)!.revision).toBe(revision);
  });

  it('stops when the round limit is reached, without presenting unfinished work as complete', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const [first] = fields();
    const limits = { ...defaultBudgetLimits(), maxResearchRounds: 1 };
    const reply = (field: string) => ({
      packet: packetFor(field, field === first ? 'not-found' : 'evidenced'),
    });
    for (let call = 0; call < fields().length; call += 1) await step(workspace, reply, { limits });

    const { result, runtime } = await step(workspace, reply);
    expect(summaryOf(result)).toMatchObject({ outcome: 'budget-exhausted', done: true });
    expect(runtime.delegations).toEqual([]);
    expect(coverageState(workspace, first!).state).toBe('remaining');
    const plan = readLeadPlan(workspace)!;
    expect(plan.budget.exhaustion).toMatchObject({ limit: 'maxResearchRounds', observed: 2 });
    expect(plan.steps[0]).toMatchObject({ status: 'dropped' });

    // It stays stopped on later calls.
    const again = await step(workspace, reply);
    expect(summaryOf(again.result).outcome).toBe('budget-exhausted');
    expect(again.runtime.delegations).toEqual([]);
  });

  it('judges the reply that used up the budget, then stops', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const [first, second] = fields();
    const limits = { ...defaultBudgetLimits(), maxToolCalls: 3 };
    const { result } = await step(
      workspace,
      (field) => ({ packet: packetFor(field, 'evidenced'), toolCalls: 5 }),
      { limits },
    );
    expect(summaryOf(result)).toMatchObject({ outcome: 'budget-exhausted', fieldId: first });
    expect(coverageState(workspace, first!).state).toBe('completed');
    expect(coverageState(workspace, second!).state).toBe('remaining');
    expect(readLeadPlan(workspace)!.budget.exhaustion).toMatchObject({ limit: 'maxToolCalls' });
  });
});

describe('runLeadStep: safety', () => {
  it('refuses to run while another call holds the lock, changing nothing', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    writeFileSync(join(workspace, LEAD_LOCK_FILE), '{}\n');
    const { result, runtime } = await step(workspace, (field) => ({
      packet: packetFor(field, 'evidenced'),
    }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]).toMatchObject({ code: 'locked' });
    expect(runtime.delegations).toEqual([]);
    expect(readLeadPlan(workspace)).toBeUndefined();
    expect(existsSync(join(workspace, LEAD_LOCK_FILE))).toBe(true);
  });

  it('returns the workspace error for an invalid workspace and releases the lock', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    writeFileSync(join(workspace, 'inputs/document-manifest.json'), '{}');
    const { result } = await step(workspace, (field) => ({
      packet: packetFor(field, 'evidenced'),
    }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]).toMatchObject({ code: 'invalid-workspace' });
    expect(existsSync(join(workspace, LEAD_LOCK_FILE))).toBe(false);
  });

  it('recovers a delegation an earlier call never finished', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const [, second, third] = fields();
    const reply = (field: string) => ({ packet: packetFor(field, 'evidenced') });
    await step(workspace, reply);
    // Simulate a call that crashed after recording the delegation of the second field.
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

    // The interrupted attempt counts, so round 1 moves on; the field is retried in round 2.
    const { result, runtime } = await step(workspace, reply);
    expect(summaryOf(result)).toMatchObject({ outcome: 'accepted', fieldId: third });
    expect(runtime.delegations.map(delegatedField)).toEqual([third]);
    const recovered = readLeadPlan(workspace)!;
    expect(recovered.steps[1]).toMatchObject({ status: 'planned', attempts: 1 });
    expect(coverageState(workspace, second!).state).toBe('pending');
    expect(recovered.history.flatMap((entry) => entry.changes).join('\n')).toContain(
      `${second}: recovered an interrupted delegation`,
    );
  });

  it('recovers a call that saved coverage but not the plan after completing a field', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const [, second] = fields();
    const reply = (field: string) => ({ packet: packetFor(field, 'evidenced') });
    await step(workspace, reply);
    // Simulate a call that delegated the second field, completed it in
    // coverage, and stopped before writing the plan.
    const plan = readLeadPlan(workspace)!;
    saveLeadPlan(workspace, {
      ...plan,
      steps: plan.steps.map((s) =>
        s.fieldId === second ? { ...s, status: 'delegated', attempts: 1 } : s,
      ),
    });
    let coverage = transitionField(readFieldCoverage(workspace), second!, 'assigned');
    coverage = transitionField(coverage, second!, 'attempted');
    saveFieldCoverage(workspace, transitionField(coverage, second!, 'completed', 'evidenced'));

    // Before the fix, a later call crashed: "cannot move from completed to assigned".
    let last: LeadStepResult | undefined;
    for (let call = 0; call < 20; call += 1) {
      last = (await step(workspace, reply)).result;
      if (summaryOf(last).done) break;
    }
    expect(summaryOf(last!)).toMatchObject({ outcome: 'finished' });
    expect(coverageState(workspace, second!)).toMatchObject({
      state: 'completed',
      findingStatus: 'evidenced',
    });
    const recovered = readLeadPlan(workspace)!;
    expect(recovered.steps[1]).toMatchObject({ status: 'done', attempts: 1 });
    expect(recovered.history.flatMap((entry) => entry.changes)).toContain(
      `${second}: recovered a completed field from coverage`,
    );
  });

  it('recovers a stopping call that saved coverage but not the plan', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const reply = (field: string) => ({ packet: packetFor(field, 'evidenced') });
    await step(workspace, reply);
    // Simulate a call that marked the unfinished fields remaining and stopped
    // before writing the plan, which still has them planned.
    const coverage = readFieldCoverage(workspace);
    saveFieldCoverage(workspace, {
      ...coverage,
      records: coverage.records.map((r) =>
        r.state === 'pending' ? { ...r, state: 'remaining' as const } : r,
      ),
    });

    const { result, runtime } = await step(workspace, reply);
    expect(summaryOf(result)).toMatchObject({ outcome: 'finished', done: true });
    expect(runtime.delegations).toEqual([]);
    const plan = readLeadPlan(workspace)!;
    expect(plan.steps.slice(1).every((s) => s.status === 'dropped')).toBe(true);
  });
});

describe('runLeadStep: delegation depth (PB-017)', () => {
  it('rejects and records a specialist that launched its own agents, adopting nothing', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const [first] = fields();
    const { result } = await step(workspace, (field) => ({
      packet: packetFor(field, 'evidenced'),
      toolCalls: 4,
      childSessionIds: ['grandchild-1'],
    }));

    expect(summaryOf(result)).toMatchObject({ outcome: 'delegation-rejected', fieldId: first });
    expect(existsSync(join(workspace, LEAD_PACKETS_DIR))).toBe(false);
    expect(coverageState(workspace, first!).state).toBe('pending');

    const plan = readLeadPlan(workspace)!;
    expect(plan.delegationRejections).toEqual([
      {
        kind: 'child-agent',
        launcherRole: 'workspace-lead',
        role: DOMAIN_ROLES[getField(first!)!.domain],
        delegationDepth: 1,
        fieldId: first,
        sessionIds: ['scripted-1', 'grandchild-1'],
        message: expect.stringMatching(/launched 1 agent\(s\) of its own/),
        at: '2026-10-17T12:00:00.000Z',
      },
    ]);
    expect(plan.steps[0]).toMatchObject({ status: 'planned', attempts: 1 });
    expect(plan.steps[0]!.note).toMatch(/^delegation rejected \(child-agent\)/);
    // The child ran, so its work still counts against the budget.
    expect(plan.budget.totals.toolCalls).toBe(4);
  });

  it('keeps every rejection across calls', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const reply = (field: string) => ({
      packet: packetFor(field, 'evidenced'),
      childSessionIds: [`grandchild-of-${field}`],
    });
    await step(workspace, reply);
    await step(workspace, reply);
    const plan = readLeadPlan(workspace)!;
    expect(plan.delegationRejections.map((rejection) => rejection.fieldId)).toEqual(
      fields().slice(0, 2),
    );
  });

  it('still loads a plan saved before PB-017, with no rejections', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    await step(workspace, (field) => ({ packet: packetFor(field, 'evidenced') }));
    const path = join(workspace, LEAD_PLAN_FILE);
    const saved = readJson(path) as Record<string, unknown>;
    delete saved['delegationRejections'];
    writeFileSync(path, `${JSON.stringify(saved, null, 2)}\n`);

    const loaded = loadLeadState(workspace);
    expect(loaded.ok).toBe(true);
    if (loaded.ok) expect(loaded.state.plan!.delegationRejections).toEqual([]);
  });
});

describe('the role a retried field goes to', () => {
  it('goes to the next role, and skips a role without web tools when there are no documents', () => {
    expect(nextRole('zoning-scout', true)).toBe('document-scout');
    expect(nextRole('document-scout', true)).toBe('analyst');
    expect(nextRole('analyst', true)).toBe('zoning-scout');
    // No documents: the analyst could only read what is not there.
    expect(nextRole('document-scout', false)).toBe('zoning-scout');
    expect(nextRole('zoning-scout', false)).toBe('document-scout');
    expect(nextRole('analyst', false)).toBe('zoning-scout');
  });
});
