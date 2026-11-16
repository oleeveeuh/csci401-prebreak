/**
 * PB-041 phase 2: the Claude audit judge, offline. A scripted runtime stands
 * in for PB-045's ClaudeHarnessRuntime; nothing reaches the network.
 */
import { describe, expect, it, vi } from 'vitest';
import { ClaudeHarnessRuntime } from '../../src/harness/claude-adapter.js';
import { ClaudeConfig } from '../../src/harness/claude-config.js';
import { KnownRoles } from '../../src/harness/tool-permissions.js';
import {
  AUDIT_JUDGE_ROLE,
  AUDIT_JUDGE_SYSTEM_PROMPT,
  ClaudeAuditJudge,
  auditJudgeTask,
  parseVerdict,
} from '../../src/harness/claude-audit-judge.js';
import {
  HarnessRuntimeError,
  type HarnessRuntime,
  type SubagentRequest,
  type SubagentResult,
} from '../../src/harness/types.js';
import type { AuditJudgeRequest } from '../../src/orchestration/entitlement-audit.js';

type Reply = string | HarnessRuntimeError;

/** A runtime whose replies come from a list; it records every request. */
function scripted(replies: Reply[]): HarnessRuntime & { requests: SubagentRequest[] } {
  const requests: SubagentRequest[] = [];
  const runtime = {
    requests,
    async launchSubagent(request: SubagentRequest): Promise<SubagentResult> {
      requests.push(request);
      const reply = replies.shift();
      if (reply === undefined) throw new Error('no scripted reply left');
      if (reply instanceof HarnessRuntimeError) throw reply;
      return {
        finalText: reply,
        structured: undefined,
        sessionId: 's-1',
        childSessionIds: [],
        usage: { toolCalls: 0, elapsedMs: 5 },
      };
    },
  };
  return runtime as unknown as HarnessRuntime & { requests: SubagentRequest[] };
}

const request: AuditJudgeRequest = {
  auditedOn: '2026-11-16',
  conclusion: {
    conclusionId: 'conclusion-1',
    section: 'sufficiency',
    basis: 'observed',
    statement: 'Base zoning: R-2 (1 verified evidence item(s)).',
    fieldIds: ['land_use.base_zoning_code'],
    evidenceIds: ['ev-1'],
  },
  evidence: [
    {
      evidenceId: 'ev-1',
      fieldId: 'land_use.base_zoning_code',
      value: 'R-2',
      passage: 'The parcel is zoned R-2.',
      verdict: 'verified',
      source: { authority: 'primary-document', publisher: 'Example County' },
    },
  ],
};

describe('PB-041: the Claude audit judge', () => {
  it('sends one tool-free call per conclusion and returns the parsed verdict', async () => {
    const runtime = scripted(['{"outcome":"sound","rationale":"rests on a primary record"}']);
    const judge = new ClaudeAuditJudge(runtime);
    expect(await judge.reviewConclusion(request)).toEqual({
      outcome: 'sound',
      rationale: 'rests on a primary record',
    });
    const [sent] = runtime.requests;
    expect(sent).toMatchObject({
      role: AUDIT_JUDGE_ROLE,
      delegationDepth: 1,
      toolAllowlist: [],
      systemPrompt: AUDIT_JUDGE_SYSTEM_PROMPT,
    });
    expect(JSON.parse(sent!.task)).toMatchObject({
      auditedOn: '2026-11-16',
      conclusion: { basis: 'observed', statement: request.conclusion.statement },
      evidence: [{ evidenceId: 'ev-1', verdict: 'verified' }],
    });
    expect(judge.ledger).toEqual({ calls: 1, failed: 0, skipped: 0, stoppedBy: null });
  });

  it('accepts a verdict wrapped in a fence or a sentence', () => {
    expect(
      parseVerdict(
        'Here is my verdict:\n```json\n{"outcome":"escalate","code":"authority-level","rationale":"blog only"}\n```',
      ),
    ).toEqual({ outcome: 'escalate', code: 'authority-level', rationale: 'blog only' });
    expect(
      parseVerdict(
        '{"outcome":"redo","code":"approval-reasoning","rationale":"r","instruction":"i"}',
      ),
    ).toMatchObject({
      target: 'synthesis',
    });
  });

  it('throws, with fixed text, on a reply that is not a valid verdict', async () => {
    const judge = new ClaudeAuditJudge(
      scripted(['The conclusion seems fine to me. SECRET-PROVIDER-TEXT', '{"outcome":"pass"}']),
    );
    await expect(judge.reviewConclusion(request)).rejects.toThrow(
      /^the judge replied, but not with a valid verdict$/,
    );
    await expect(judge.reviewConclusion(request)).rejects.toThrow(/not with a valid verdict/);
    expect(judge.ledger).toMatchObject({ calls: 2, failed: 2, stoppedBy: null });
  });

  it('stops sending after a budget refusal, and keeps provider text out of the error', async () => {
    const runtime = scripted([
      new HarnessRuntimeError('budget exceeded: SECRET-PROVIDER-TEXT', 'budget-exceeded'),
      '{"outcome":"sound","rationale":"never sent"}',
    ]);
    const judge = new ClaudeAuditJudge(runtime);
    const first = judge.reviewConclusion(request);
    await expect(first).rejects.toThrow('the judge call failed (budget-exceeded)');
    await expect(first).rejects.not.toThrow(/SECRET/);
    await expect(judge.reviewConclusion(request)).rejects.toThrow(/not sent/);
    expect(runtime.requests).toHaveLength(1);
    expect(judge.ledger).toEqual({ calls: 1, failed: 1, skipped: 1, stoppedBy: 'budget-exceeded' });
  });

  it('stops after a credential failure, but not after a one-off failure', async () => {
    const credential = new ClaudeAuditJudge(
      scripted([new HarnessRuntimeError('401', 'credential-missing'), '{}']),
    );
    await expect(credential.reviewConclusion(request)).rejects.toThrow(/credential-missing/);
    expect(credential.ledger.stoppedBy).toBe('credential-missing');

    const transient = new ClaudeAuditJudge(
      scripted([
        new HarnessRuntimeError('503', 'harness-unavailable'),
        '{"outcome":"sound","rationale":"ok"}',
      ]),
    );
    await expect(transient.reviewConclusion(request)).rejects.toThrow(/harness-unavailable/);
    await expect(transient.reviewConclusion(request)).resolves.toMatchObject({ outcome: 'sound' });
    expect(transient.ledger.stoppedBy).toBeNull();
  });

  it('puts only the conclusion and its evidence in the task', () => {
    const task = JSON.parse(auditJudgeTask(request)) as Record<string, unknown>;
    expect(Object.keys(task).sort()).toEqual(['auditedOn', 'conclusion', 'evidence']);
    expect(Object.keys(task.conclusion as object).sort()).toEqual([
      'basis',
      'fieldIds',
      'section',
      'statement',
    ]);
  });

  it('uses a role the real runtime authorizes, so a live call is actually sent', async () => {
    // Regression: the first version used role "audit-judge", which the
    // runtime's permission table does not know, so every live request was
    // refused before sending and became a judge-failed escalation.
    expect(KnownRoles.safeParse(AUDIT_JUDGE_ROLE).success).toBe(true);
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'msg_fake',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-5-5',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: '{"outcome":"sound","rationale":"primary record"}' }],
          usage: { input_tokens: 400, output_tokens: 30 },
        }),
        { status: 200 },
      ),
    );
    const runtime = new ClaudeHarnessRuntime('/unused', {
      apiKey: 'test-only',
      fetch,
      config: ClaudeConfig.parse({ maxOutputTokens: 2048, maxInputBytes: 32_768 }),
    });
    await runtime.start();
    const judge = new ClaudeAuditJudge(runtime, { maxOutputTokens: 2048 });
    await expect(judge.reviewConclusion(request)).resolves.toEqual({
      outcome: 'sound',
      rationale: 'primary record',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(fetch.mock.calls[0]![1]!.body)) as { tools?: unknown };
    expect(body.tools).toBeUndefined();
    expect(judge.ledger).toMatchObject({ calls: 1, failed: 0 });
    await runtime.close();
  });
});
