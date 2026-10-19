/**
 * PB-016 verification: a minimal mocked research loop completes, and plan
 * changes and agent results persist across calls. Each call uses a fresh
 * runtime and reads only what earlier calls saved.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { coverageFieldLists, readFieldCoverage } from '../../src/orchestration/field-coverage.js';
import {
  LEAD_PLAN_FILE,
  readLeadPlan,
  UNRESOLVED_JURISDICTION,
} from '../../src/orchestration/lead-plan.js';
import { LEAD_PACKETS_DIR } from '../../src/orchestration/lead-state.js';
import { runLeadStep, type LeadStepSummary } from '../../src/orchestration/lead-step.js';
import { FINDING_STATUSES } from '../../src/schemas/field-catalog.js';
import { ResearchRequest } from '../../src/schemas/research-request.js';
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

const { newRoot, cleanupRoots } = tempRoots('prebreak-lead-loop-test-');
afterEach(cleanupRoots);

const fixedNow = () => new Date('2026-10-17T12:00:00.000Z');

/** Scripted specialist results for the five sponsor fields, by attempt. */
function script(fields: string[]): (field: string, attempt: number) => ScriptedReply {
  const [evidenced, retried, needsDocument, garbage, notResearched] = fields;
  return (field, attempt) => {
    if (field === evidenced) return { packet: packetFor(field, 'evidenced') };
    if (field === retried) {
      return { packet: packetFor(field, attempt === 1 ? 'not-found' : 'evidenced') };
    }
    if (field === needsDocument) return { packet: packetFor(field, 'requires-document') };
    if (field === garbage) return { text: 'I am not sure what you mean.' };
    if (field === notResearched) return { packet: packetFor(field, 'not-researched') };
    throw new Error(`unrequested field delegated: ${field}`);
  };
}

/** Call runLeadStep until it reports done, with a fresh runtime per call. */
async function runLoop(workspace: string, maxCalls = 30) {
  const fields = sponsorRequest().requestedFieldIds;
  const reply = script(fields);
  const summaries: LeadStepSummary[] = [];
  const delegated: string[] = [];
  for (let call = 0; call < maxCalls; call += 1) {
    const runtime = new ScriptedRuntime(workspace, (request) => {
      const field = delegatedField(request);
      const attempts = readLeadPlan(workspace)!.steps.find((s) => s.fieldId === field)!.attempts;
      return reply(field, attempts);
    });
    await runtime.start();
    const result = await runLeadStep(workspace, runtime, { now: fixedNow });
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    summaries.push(result.summary);
    delegated.push(...runtime.delegations.map(delegatedField));
    if (result.summary.done) return { summaries, delegated };
  }
  throw new Error(`the loop did not finish in ${maxCalls} calls`);
}

describe('Workspace Lead: mocked research loop', () => {
  it('completes, finishing every requested field as completed or remaining', async () => {
    expect(sponsorRequest().requestedFieldIds).toHaveLength(5);
    const workspace = stakeholderWorkspace(newRoot);
    const [evidenced, retried, needsDocument, garbage, notResearched] =
      sponsorRequest().requestedFieldIds;
    const { summaries, delegated } = await runLoop(workspace);

    const last = summaries[summaries.length - 1]!;
    expect(last).toMatchObject({ outcome: 'finished', done: true, round: 2 });
    expect(last.coverage).toEqual({
      pending: 0,
      assigned: 0,
      attempted: 0,
      completed: 3,
      remaining: 2,
    });

    // Delegations: round 1 tries every field; round 2 retries the three that need it.
    expect(delegated).toEqual([
      evidenced,
      retried,
      needsDocument,
      garbage,
      notResearched,
      retried,
      garbage,
      notResearched,
    ]);

    const coverage = readFieldCoverage(workspace);
    const byField = Object.fromEntries(coverage.records.map((r) => [r.fieldId, r]));
    expect(byField[evidenced!]).toMatchObject({ state: 'completed', findingStatus: 'evidenced' });
    expect(byField[retried!]).toMatchObject({ state: 'completed', findingStatus: 'evidenced' });
    expect(byField[needsDocument!]).toMatchObject({
      state: 'completed',
      findingStatus: 'requires-document',
    });
    expect(byField[garbage!]!.state).toBe('remaining');
    expect(byField[notResearched!]!.state).toBe('remaining');

    // The retry went to a different specialist role.
    const plan = readLeadPlan(workspace)!;
    const retriedStep = plan.steps.find((s) => s.fieldId === retried)!;
    expect(retriedStep).toMatchObject({ status: 'done', attempts: 2 });
    expect(retriedStep.note).toMatch(/^not-found from \S+; retrying with \S+$/);

    // Within budget: two rounds, under the default limit of three.
    expect(plan.budget.totals.researchRounds).toBe(2);
    expect(plan.budget.exhaustion).toBeUndefined();
  });

  it('persists every plan change and accepted packet on disk', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    const [, retried, needsDocument] = sponsorRequest().requestedFieldIds;
    const { summaries } = await runLoop(workspace);
    const plan = readLeadPlan(workspace)!;

    // One history entry per revision, numbered without gaps, ending at the current revision.
    expect(plan.history.map((entry) => entry.revision)).toEqual(
      plan.history.map((_, index) => index + 1),
    );
    expect(plan.revision).toBe(plan.history.length);
    expect(summaries[summaries.length - 1]!.revision).toBe(plan.revision);

    // Accepted packets: 1 + 2 + 1 + 0 (rejected) + 2 (not-researched is a valid packet).
    const packets = readdirSync(join(workspace, LEAD_PACKETS_DIR));
    expect(packets).toHaveLength(6);

    // The requires-document field's open question was kept.
    const questions = readJson(join(workspace, 'plan/open-questions.json')) as {
      questions: Array<{ questionId: string }>;
    };
    expect(questions.questions.map((q) => q.questionId)).toEqual([`q-${needsDocument}`]);

    // Both attempts at the retried field are on disk.
    const retriedPackets = plan.history
      .flatMap((entry) => entry.changes)
      .filter((change) => change.startsWith(`${retried}: accepted`));
    expect(retriedPackets).toHaveLength(2);
  });

  it('keeps internal coverage states out of finding statuses', async () => {
    const workspace = stakeholderWorkspace(newRoot);
    await runLoop(workspace);
    const coverage = readFieldCoverage(workspace);
    for (const record of coverage.records) {
      if (record.findingStatus !== undefined) {
        expect(FINDING_STATUSES).toContain(record.findingStatus);
      }
    }
    const lists = coverageFieldLists(coverage);
    const [evidenced, retried, needsDocument, garbage, notResearched] =
      sponsorRequest().requestedFieldIds;
    expect(lists.attemptedFieldIds).toEqual([evidenced, retried, needsDocument]);
    expect(lists.remainingFieldIds).toEqual([garbage, notResearched]);
  });

  it('is deterministic: the same inputs give the same plan', async () => {
    const first = stakeholderWorkspace(newRoot);
    const second = stakeholderWorkspace(newRoot);
    await runLoop(first);
    await runLoop(second);
    expect(readFileSync(join(first, LEAD_PLAN_FILE), 'utf8')).toBe(
      readFileSync(join(second, LEAD_PLAN_FILE), 'utf8'),
    );
  });

  it('runs for a request that names no jurisdiction, using "unresolved"', async () => {
    const base = sponsorRequest();
    const request = ResearchRequest.parse({
      ...base,
      subject: { ...base.subject, jurisdiction: null, county: null, state: null },
    });
    const workspace = stakeholderWorkspace(newRoot, request);
    const runtime = new ScriptedRuntime(workspace, (call) => ({
      packet: packetFor(delegatedField(call), 'evidenced'),
    }));
    await runtime.start();
    const result = await runLeadStep(workspace, runtime, { now: fixedNow });
    expect(result.ok).toBe(true);
    expect(readLeadPlan(workspace)!.jurisdictions).toEqual([UNRESOLVED_JURISDICTION]);
    expect(runtime.delegations[0]!.task).toContain(`Jurisdictions: ${UNRESOLVED_JURISDICTION}.`);
  });
});
