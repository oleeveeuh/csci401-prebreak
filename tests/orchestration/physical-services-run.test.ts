import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendEvidence, readEvidenceStore } from '../../src/evidence/store.js';
import { ClaudeHarnessRuntime } from '../../src/harness/claude-adapter.js';
import {
  BudgetController,
  resolveBudgetLimits,
} from '../../src/orchestration/budget-controller.js';
import { PhysicalServicesAssignment } from '../../src/orchestration/physical-services.js';
import { runPhysicalServicesSynthesis } from '../../src/orchestration/physical-services-run.js';
import {
  PRODUCED_AT,
  cleanupServicesWorkspaces,
  prepareServicesWorkspace,
  runServices,
  syntheticResult,
} from '../helpers/physical-services-fixtures.js';

afterEach(cleanupServicesWorkspaces);

/** One field per PB-027 outcome kind, in the fixture's default mode. */
const FIELDS = [
  'services.water_provider', // supported -> evidenced
  'services.water_capacity', // requires-document (a map claimed capacity)
  'services.gas', // not-found
  'physical.geotechnical', // unavailable
  'physical.drainage', // unknown -> refused
];
const RECORDED_AT = '2026-11-02T06:00:00Z';
const LIMITS = { maxElapsedMs: 5_000, maxOutputTokens: 2_048 };

/**
 * A scripted "model" behind the real adapter's fake transport: it reads the
 * assignment out of the request body and answers exactly as the contract
 * allows, so the whole dispatch path runs without a network or a key.
 */
function scriptedFetch(options: { breakField?: string } = {}) {
  return vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
    const task = JSON.parse(body.messages[0]!.content) as { assignment: unknown };
    const assignment = PhysicalServicesAssignment.parse(task.assignment);
    const reply = syntheticResult(assignment);
    const broken = options.breakField === assignment.task.catalogRowId;
    return new Response(
      JSON.stringify({
        id: 'msg_scripted',
        type: 'message',
        role: 'assistant',
        model: broken ? 'unexpected-model' : 'claude-sonnet-5-5',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: JSON.stringify(reply) }],
        usage: { input_tokens: 500, output_tokens: 200 },
      }),
      { status: 200 },
    );
  });
}

async function prepared(taskId: string) {
  const w = await prepareServicesWorkspace(taskId);
  const handoff = await runServices(w);
  appendEvidence(w.ws, handoff.proposals);
  return { w, handoff };
}

describe('PB-034 synthesis step (dispatch slice for the run driver)', () => {
  it('builds, launches, validates, and adopts each field, reporting one outcome per field', async () => {
    const { w, handoff } = await prepared('run-adopt');
    const budget = new BudgetController(resolveBudgetLimits({ maxEstimatedCostUsd: 5 }));
    const fetch = scriptedFetch();
    const runtime = new ClaudeHarnessRuntime(w.ws, {
      apiKey: 'test-only',
      fetch,
      budget,
      config: { maxRequests: 10, maxInputBytes: 32_768 },
    });
    await runtime.start({ taskId: w.taskId });
    try {
      const synthesis = await runPhysicalServicesSynthesis(
        w.ws,
        w.taskId,
        { handoff, runtime },
        { fieldIds: FIELDS, producedAt: PRODUCED_AT, recordedAt: RECORDED_AT, limits: LIMITS },
      );
      expect(synthesis.outcomes.map((o) => [o.fieldId, o.kind])).toEqual([
        ['services.water_provider', 'adopted'],
        ['services.water_capacity', 'adopted'],
        ['services.gas', 'adopted'],
        ['physical.geotechnical', 'adopted'],
        ['physical.drainage', 'refused'],
      ]);
      const [water, capacity, gas, geo, drainage] = synthesis.outcomes;
      expect(water).toMatchObject({ resolutionStatus: 'evidenced' });
      expect(capacity).toMatchObject({ resolutionStatus: 'requires-document' });
      expect(gas).toMatchObject({ resolutionStatus: 'not-found' });
      expect(geo).toMatchObject({ resolutionStatus: 'unavailable' });
      expect(drainage).toMatchObject({ reason: expect.stringContaining('unknown') });
      // Four launches, all measured by the adapter and recorded in the run budget.
      expect(fetch).toHaveBeenCalledTimes(4);
      expect(synthesis.usage).toEqual({
        requests: 4,
        inputTokens: 2000,
        outputTokens: 800,
        estimatedCostUsd: 0.012,
        incomplete: false,
      });
      expect(budget.snapshot()).toMatchObject({ inputTokens: 2000, outputTokens: 800 });
      const state = readEvidenceStore(w.ws, w.taskId);
      expect(state.packets.map((p) => p.catalogRowId).sort()).toEqual(FIELDS.slice(0, 4).sort());
      if (water!.kind === 'adopted')
        expect(water!.adoption.reusedEvidenceIds).toEqual(water!.adoption.evidenceIds);
      // Jurisdictions defaulted from the saved request's subject.
      expect(state.assignments[0]!.jurisdictions).toEqual([
        'City of Example',
        'Example County',
        'CA',
      ]);
    } finally {
      await runtime.close();
    }
  });

  it('dry run plans every field without launching or writing', async () => {
    const { w, handoff } = await prepared('run-dry');
    const before = readEvidenceStore(w.ws, w.taskId);
    const synthesis = await runPhysicalServicesSynthesis(
      w.ws,
      w.taskId,
      { handoff },
      {
        fieldIds: FIELDS,
        dryRun: true,
        producedAt: PRODUCED_AT,
        recordedAt: RECORDED_AT,
        limits: LIMITS,
      },
    );
    expect(synthesis.dryRun).toBe(true);
    expect(synthesis.outcomes.map((o) => o.kind)).toEqual([
      'planned',
      'planned',
      'planned',
      'planned',
      'refused',
    ]);
    expect(synthesis.outcomes[0]).toMatchObject({
      lookupOutcome: 'supported',
      evidenceCount: 1,
      requestBytes: expect.any(Number),
    });
    expect(synthesis.outcomes[3]).toMatchObject({ lookupOutcome: 'unavailable', evidenceCount: 0 });
    expect(synthesis.usage.requests).toBe(0);
    expect(readEvidenceStore(w.ws, w.taskId)).toEqual(before);
  });

  it('reports a failed launch with its usage and carries on with the next field', async () => {
    const { w, handoff } = await prepared('run-fail');
    const fetch = scriptedFetch({ breakField: 'services.water_provider' });
    const runtime = new ClaudeHarnessRuntime(w.ws, {
      apiKey: 'test-only',
      fetch,
      config: { maxRequests: 10, maxInputBytes: 32_768 },
    });
    await runtime.start({ taskId: w.taskId });
    try {
      const synthesis = await runPhysicalServicesSynthesis(
        w.ws,
        w.taskId,
        { handoff, runtime },
        {
          fieldIds: FIELDS.slice(0, 2),
          producedAt: PRODUCED_AT,
          recordedAt: RECORDED_AT,
          limits: LIMITS,
        },
      );
      expect(synthesis.outcomes.map((o) => o.kind)).toEqual(['failed', 'adopted']);
      expect(synthesis.outcomes[0]).toMatchObject({
        stage: 'launch',
        reason: expect.stringContaining('no retry'),
        usage: { inputTokens: 500, outputTokens: 200 },
      });
      expect(synthesis.usage).toMatchObject({ requests: 2, inputTokens: 1000, incomplete: false });
      const state = readEvidenceStore(w.ws, w.taskId);
      expect(state.packets.map((p) => p.catalogRowId)).toEqual(['services.water_capacity']);
    } finally {
      await runtime.close();
    }
  });

  it('rejects duplicate fields and a live run without a runtime before doing anything', async () => {
    const { w, handoff } = await prepared('run-args');
    await expect(
      runPhysicalServicesSynthesis(
        w.ws,
        w.taskId,
        { handoff },
        {
          fieldIds: [FIELDS[0]!, FIELDS[0]!],
          producedAt: PRODUCED_AT,
          recordedAt: RECORDED_AT,
          limits: LIMITS,
        },
      ),
    ).rejects.toThrow('unique');
    await expect(
      runPhysicalServicesSynthesis(
        w.ws,
        w.taskId,
        { handoff },
        { fieldIds: FIELDS, producedAt: PRODUCED_AT, recordedAt: RECORDED_AT, limits: LIMITS },
      ),
    ).rejects.toThrow('runtime is required');
  });
});
