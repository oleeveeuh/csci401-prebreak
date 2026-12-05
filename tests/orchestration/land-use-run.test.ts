import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { appendEvidence, readEvidenceStore } from '../../src/evidence/store.js';
import { ClaudeHarnessRuntime } from '../../src/harness/claude-adapter.js';
import { LaunchInterrupted, RunBudgetRefusal } from '../../src/harness/types.js';
import {
  BudgetController,
  resolveBudgetLimits,
} from '../../src/orchestration/budget-controller.js';
import { LandUseAssignment, isValueCandidate } from '../../src/orchestration/land-use.js';
import { runLandUseSynthesis } from '../../src/orchestration/land-use-run.js';
import { InMemoryDiagnosticRecorder } from '../../src/orchestration/diagnostics.js';
import { readTaskCheckpoints } from '../../src/orchestration/checkpoints.js';
import {
  NEIGHBORTON,
  PRODUCED_AT,
  cleanupLookupWorkspaces,
  prepareLookupWorkspace,
  runLaw,
  runZoning,
  syntheticResult,
} from '../helpers/land-use-fixtures.js';

afterEach(cleanupLookupWorkspaces);

const FIELDS = ['land_use.base_zoning_code', 'standards.max_height', 'standards.parking'];
const RECORDED_AT = '2026-11-01T06:00:00Z';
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
    const assignment = LandUseAssignment.parse(task.assignment);
    const candidate = assignment.evidence.find((item) => isValueCandidate(item.fact));
    const reply = candidate
      ? syntheticResult(assignment, { value: candidate.fact.value })
      : syntheticResult(assignment, {
          resolutionStatus: 'unavailable',
          inputLimitations: ['Only quoted provisions were supplied; no reading was drawn.'],
          openQuestions: [
            {
              questionId: `q-${assignment.task.catalogRowId}`,
              subjectId: assignment.task.catalogRowId!,
              question: 'Which value follows from the quoted provisions?',
              blocker: 'No value candidate',
              requestedDocuments: [],
              raisedAt: assignment.producedAt,
            },
          ],
        });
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
  const w = await prepareLookupWorkspace(taskId, { requestedFieldIds: FIELDS });
  const zoning = await runZoning(w);
  const law = await runLaw(w, { mode: 'related', relatedJurisdictions: [NEIGHBORTON] });
  appendEvidence(w.ws, zoning.proposals);
  appendEvidence(w.ws, law.proposals);
  return { w, handoffs: { zoning, law } };
}

describe('PB-032 synthesis step (dispatch slice for the run driver)', () => {
  it('builds, launches, validates, and adopts each field, reporting one outcome per field', async () => {
    const { w, handoffs } = await prepared('run-adopt');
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
      const synthesis = await runLandUseSynthesis(
        w.ws,
        w.taskId,
        { handoffs, runtime },
        { fieldIds: FIELDS, producedAt: PRODUCED_AT, recordedAt: RECORDED_AT, limits: LIMITS },
      );
      expect(synthesis.outcomes.map((o) => [o.fieldId, o.kind])).toEqual([
        ['land_use.base_zoning_code', 'adopted'],
        ['standards.max_height', 'adopted'],
        ['standards.parking', 'refused'],
      ]);
      const [zoning, height, parking] = synthesis.outcomes;
      expect(zoning).toMatchObject({ resolutionStatus: 'evidenced', requiresLegalCounsel: false });
      expect(height).toMatchObject({ resolutionStatus: 'unavailable' });
      expect(parking).toMatchObject({ reason: expect.stringContaining('standards.parking') });
      // Two launches, both measured by the adapter and recorded in the run budget.
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(synthesis.usage).toEqual({
        requests: 2,
        inputTokens: 1000,
        outputTokens: 400,
        estimatedCostUsd: 0.006,
        incomplete: false,
      });
      expect(budget.snapshot()).toMatchObject({ inputTokens: 1000, outputTokens: 400 });
      // Both packets are in the store, on the stages' own evidence.
      const state = readEvidenceStore(w.ws, w.taskId);
      expect(state.packets.map((p) => p.catalogRowId).sort()).toEqual([
        'land_use.base_zoning_code',
        'standards.max_height',
      ]);
      if (zoning!.kind === 'adopted')
        expect(zoning!.adoption.reusedEvidenceIds).toEqual(zoning!.adoption.evidenceIds);
    } finally {
      await runtime.close();
    }
  });

  it('dry run plans every field without launching or writing', async () => {
    const { w, handoffs } = await prepared('run-dry');
    const before = readEvidenceStore(w.ws, w.taskId);
    const synthesis = await runLandUseSynthesis(
      w.ws,
      w.taskId,
      { handoffs },
      {
        fieldIds: FIELDS,
        dryRun: true,
        producedAt: PRODUCED_AT,
        recordedAt: RECORDED_AT,
        limits: LIMITS,
      },
    );
    expect(synthesis.dryRun).toBe(true);
    expect(synthesis.outcomes.map((o) => o.kind)).toEqual(['planned', 'planned', 'refused']);
    const planned = synthesis.outcomes[0];
    expect(planned).toMatchObject({ evidenceCount: 2, requestBytes: expect.any(Number) });
    expect(synthesis.usage.requests).toBe(0);
    expect(readEvidenceStore(w.ws, w.taskId)).toEqual(before);
    expect(existsSync(join(w.ws, 'research', 'land-use'))).toBe(false);
  });

  it('reports a failed launch with its usage and carries on with the next field', async () => {
    const { w, handoffs } = await prepared('run-fail');
    const fetch = scriptedFetch({ breakField: 'land_use.base_zoning_code' });
    const runtime = new ClaudeHarnessRuntime(w.ws, {
      apiKey: 'test-only',
      fetch,
      config: { maxRequests: 10, maxInputBytes: 32_768 },
    });
    await runtime.start({ taskId: w.taskId });
    try {
      const synthesis = await runLandUseSynthesis(
        w.ws,
        w.taskId,
        { handoffs, runtime },
        { fieldIds: FIELDS, producedAt: PRODUCED_AT, recordedAt: RECORDED_AT, limits: LIMITS },
      );
      expect(synthesis.outcomes.map((o) => o.kind)).toEqual(['failed', 'adopted', 'refused']);
      expect(synthesis.outcomes[0]).toMatchObject({
        stage: 'launch',
        reason: expect.stringContaining('no retry'),
        usage: { inputTokens: 500, outputTokens: 200 },
      });
      expect(synthesis.usage).toMatchObject({ requests: 2, inputTokens: 1000, incomplete: false });
      const state = readEvidenceStore(w.ws, w.taskId);
      expect(state.packets.map((p) => p.catalogRowId)).toEqual(['standards.max_height']);
    } finally {
      await runtime.close();
    }
  });

  it('rejects duplicate fields and a live run without a runtime before doing anything', async () => {
    const { w, handoffs } = await prepared('run-args');
    await expect(
      runLandUseSynthesis(
        w.ws,
        w.taskId,
        { handoffs },
        {
          fieldIds: [FIELDS[0]!, FIELDS[0]!],
          producedAt: PRODUCED_AT,
          recordedAt: RECORDED_AT,
          limits: LIMITS,
        },
      ),
    ).rejects.toThrow('unique');
    await expect(
      runLandUseSynthesis(
        w.ws,
        w.taskId,
        { handoffs },
        { fieldIds: FIELDS, producedAt: PRODUCED_AT, recordedAt: RECORDED_AT, limits: LIMITS },
      ),
    ).rejects.toThrow('runtime is required');
  });

  it('checkpoints each field launch and each PB-021 adoption', async () => {
    const { w, handoffs } = await prepared('run-ckpt');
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
      const diagnostics = new InMemoryDiagnosticRecorder();
      const synthesis = await runLandUseSynthesis(
        w.ws,
        w.taskId,
        { handoffs, runtime, diagnostics, runId: 'run-ckpt' },
        { fieldIds: FIELDS, producedAt: PRODUCED_AT, recordedAt: RECORDED_AT, limits: LIMITS },
      );
      expect(synthesis.outcomes.map((o) => o.kind)).toEqual(['adopted', 'adopted', 'refused']);
      const checkpoints = readTaskCheckpoints(w.ws, w.taskId);
      // One write-ahead checkpoint per launched field, one per adoption.
      expect(checkpoints.filter((c) => c.stage === 'child-launch-accepted')).toHaveLength(2);
      expect(checkpoints.filter((c) => c.stage === 'evidence-transaction-committed')).toHaveLength(
        2,
      );
      // Budget state is honestly absent: the runtime owns this budget.
      for (const checkpoint of checkpoints) expect(checkpoint.budget).toBeUndefined();
      const published = diagnostics.all.filter((e) => e.code === 'synthesis.checkpoint.published');
      expect(published).toHaveLength(4);
      expect(published.every((e) => e.runId === 'run-ckpt')).toBe(true);
    } finally {
      await runtime.close();
    }
  });
});

describe('review fix: a launch that sent nothing is not a request', () => {
  it('stops at an interrupted launch without counting it or failing the field', async () => {
    const { w, handoffs } = await prepared('run-review-interrupt');
    const fetch = scriptedFetch();
    const inner = new ClaudeHarnessRuntime(w.ws, {
      apiKey: 'test-only',
      fetch,
      config: { maxRequests: 10, maxInputBytes: 32_768 },
    });
    await inner.start({ taskId: w.taskId });
    let calls = 0;
    const runtime = Object.assign(Object.create(inner) as ClaudeHarnessRuntime, {
      launchSubagent: async (request: Parameters<ClaudeHarnessRuntime['launchSubagent']>[0]) => {
        calls += 1;
        if (calls === 2) throw new LaunchInterrupted('aborted before a launch');
        return inner.launchSubagent(request);
      },
    });
    try {
      const synthesis = await runLandUseSynthesis(
        w.ws,
        w.taskId,
        { handoffs, runtime },
        { fieldIds: FIELDS, producedAt: PRODUCED_AT, recordedAt: RECORDED_AT, limits: LIMITS },
      );
      expect(synthesis.interrupted).toBe(true);
      expect(synthesis.outcomes.map((o) => o.kind)).toEqual(['adopted']);
      expect(synthesis.usage).toMatchObject({ requests: 1, inputTokens: 500, incomplete: false });
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      await inner.close();
    }
  });

  it('does not count a launch the run budget refused before sending', async () => {
    const { w, handoffs } = await prepared('run-review-refused');
    const runtime = {
      launchSubagent: async () => {
        throw new RunBudgetRefusal('Claude request exceeds the remaining run budget');
      },
    } as unknown as ClaudeHarnessRuntime;
    const synthesis = await runLandUseSynthesis(
      w.ws,
      w.taskId,
      { handoffs, runtime },
      {
        fieldIds: ['land_use.base_zoning_code'],
        producedAt: PRODUCED_AT,
        recordedAt: RECORDED_AT,
        limits: LIMITS,
      },
    );
    expect(synthesis.interrupted).toBe(false);
    expect(synthesis.outcomes).toEqual([
      expect.objectContaining({ kind: 'failed', stage: 'launch' }),
    ]);
    expect(synthesis.usage).toMatchObject({ requests: 0, incomplete: false });
  });

  it('counts a launch refused after earlier turns, with what it spent', async () => {
    const { w, handoffs } = await prepared('run-review-midlaunch');
    const spent = {
      inputTokens: 900,
      outputTokens: 100,
      toolCalls: 0,
      elapsedMs: 5,
      estimatedCostUsd: 0.01,
    };
    const runtime = {
      launchSubagent: async () => {
        throw new RunBudgetRefusal('the third turn did not fit', undefined, spent);
      },
    } as unknown as ClaudeHarnessRuntime;
    const synthesis = await runLandUseSynthesis(
      w.ws,
      w.taskId,
      { handoffs, runtime },
      {
        fieldIds: ['land_use.base_zoning_code'],
        producedAt: PRODUCED_AT,
        recordedAt: RECORDED_AT,
        limits: LIMITS,
      },
    );
    expect(synthesis.usage).toMatchObject({ requests: 1, inputTokens: 900, incomplete: false });
  });
});
