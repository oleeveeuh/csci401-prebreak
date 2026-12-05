import { describe, expect, it, vi } from 'vitest';
import type { PassageSupportRequest } from '../../src/evidence/verify-claims.js';
import { LangfuseDiagnosticRecorder } from '../../src/orchestration/diagnostics-langfuse.js';
import type { GenerationContent } from '../../src/orchestration/diagnostics.js';
import { z } from 'zod';
import { ClaudeHarnessRuntime } from '../../src/harness/claude-adapter.js';
import { ClaudeConfig } from '../../src/harness/claude-config.js';
import { InMemoryDiagnosticRecorder } from '../../src/orchestration/diagnostics.js';
import {
  observeEvaluationRuntime,
  observeLeadToolLoop,
  observeSupportReviewer,
} from '../../src/orchestration/model-call-observer.js';

const RUN_ID = '20261116T120000Z-abcdef01';
const TASK_ID = 'task-a';
const PRIVATE_PATH = '/private/customer/reference.json';

const attributes = (span: Record<string, unknown>) =>
  span.attributes as Array<{ key: string; value: { stringValue?: string } }>;
const attr = (span: Record<string, unknown>, key: string) =>
  attributes(span).find((entry) => entry.key === key)?.value.stringValue;

function fixture() {
  const requests: Array<{
    body: { resourceSpans: Array<{ scopeSpans: Array<{ spans: Record<string, unknown>[] }> }> };
  }> = [];
  const fetch = vi.fn(async (_url: string | URL, init?: RequestInit) => {
    requests.push({ body: JSON.parse(String(init?.body)) });
    return new Response('', { status: 200 });
  }) as unknown as typeof globalThis.fetch;
  const sink = new LangfuseDiagnosticRecorder({
    publicKey: 'pk-lf-test',
    secretKey: 'sk-lf-test',
    baseUrl: 'https://langfuse.invalid',
    fetch,
    batchSize: 100,
    trace: { name: 'evaluation-run', sessionId: 'case-a' },
    redactRoots: ['/private'],
  });
  return { requests, sink };
}

const spansOf = (request: ReturnType<typeof fixture>['requests'][number]) =>
  request.body.resourceSpans.flatMap((resource) =>
    resource.scopeSpans.flatMap((scope) => scope.spans),
  );

const supportRequest: PassageSupportRequest = {
  fieldId: 'height-limit',
  fieldLabel: 'Height limit',
  valueKind: 'text',
  question: 'PRIVATE QUESTION',
  resolutionStatus: null,
  passage: `PRIVATE PASSAGE ${PRIVATE_PATH}`,
  proposedValue: 'PRIVATE VALUE',
  typedValue: null,
};

describe('evaluation model-call observers', () => {
  it('cannot change a synthesis result when the recorder throws', async () => {
    const expected = {
      finalText: 'result',
      structured: undefined,
      sessionId: 'session-a',
      childSessionIds: [],
      usage: { toolCalls: 0, elapsedMs: 1 },
    };
    const runtime = observeEvaluationRuntime(
      { launchSubagent: vi.fn(async () => expected) },
      {
        recorder: {
          record: () => {
            throw new Error('exporter failed');
          },
        },
        model: 'claude-sonnet-5-5',
        getRunId: () => RUN_ID,
      },
    );
    await expect(
      runtime.launchSubagent({
        role: 'researcher',
        systemPrompt: 'private',
        task: 'private',
        delegationDepth: 1,
        toolAllowlist: [],
        limits: { maxElapsedMs: 1000 },
      }),
    ).resolves.toBe(expected);
  });

  it('exports synthesis and support-review calls as distinct generations with usage and cost', async () => {
    const { requests, sink } = fixture();
    const options = {
      recorder: sink,
      model: 'claude-sonnet-5-5',
      getRunId: () => RUN_ID,
      getTaskId: () => TASK_ID,
    };
    const runtime = observeEvaluationRuntime(
      {
        launchSubagent: vi.fn(async () => ({
          finalText: 'PRIVATE MODEL REPLY',
          structured: undefined,
          sessionId: 'session-a',
          childSessionIds: [],
          usage: {
            inputTokens: 120,
            outputTokens: 30,
            toolCalls: 0,
            elapsedMs: 25,
            estimatedCostUsd: 0.012,
          },
        })),
      },
      options,
    );
    await runtime.launchSubagent({
      role: 'land-use-researcher',
      systemPrompt: 'PRIVATE SYSTEM PROMPT',
      task: `PRIVATE TASK ${PRIVATE_PATH}`,
      delegationDepth: 1,
      toolAllowlist: [],
      limits: { maxElapsedMs: 1000 },
    });

    let spending = {
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      estimatedCostUsd: 0,
      incomplete: false,
    };
    const reviewer = observeSupportReviewer(
      {
        name: 'claude-support-reviewer',
        version: '1',
        get spending() {
          return spending;
        },
        reviewSupport: () => {
          spending = {
            requests: 1,
            inputTokens: 80,
            outputTokens: 20,
            estimatedCostUsd: 0.006,
            incomplete: false,
          };
          return { outcome: 'supports', rationale: 'PRIVATE RATIONALE' };
        },
      },
      options,
    );
    reviewer.reviewSupport(supportRequest);
    await sink.flush();

    expect(requests).toHaveLength(1);
    const spans = spansOf(requests[0]!);
    const generations = spans.filter(
      (span) => attr(span, 'langfuse.observation.type') === 'generation',
    );
    expect(generations.map((span) => span.name).sort()).toEqual([
      'support-review-model-call',
      'synthesis-model-call',
    ]);
    for (const generation of generations) {
      expect(generation.parentSpanId).toBeDefined();
      expect(attr(generation, 'langfuse.observation.model.name')).toBe('claude-sonnet-5-5');
      expect(attr(generation, 'langfuse.observation.usage_details')).toBeDefined();
      expect(attr(generation, 'langfuse.observation.cost_details')).toBeDefined();
    }
    const wire = JSON.stringify(requests[0]!.body);
    for (const privateText of [
      'PRIVATE SYSTEM PROMPT',
      'PRIVATE TASK',
      'PRIVATE MODEL REPLY',
      'PRIVATE QUESTION',
      'PRIVATE PASSAGE',
      'PRIVATE VALUE',
      'PRIVATE RATIONALE',
      PRIVATE_PATH,
      'sk-lf-test',
    ]) {
      expect(wire).not.toContain(privateText);
    }
  });

  it('records failed and refused calls without raw error details or fabricated usage', async () => {
    const { requests, sink } = fixture();
    const options = {
      recorder: sink,
      model: 'claude-sonnet-5-5',
      getRunId: () => RUN_ID,
      getTaskId: () => TASK_ID,
    };
    const failure = new Error(`SECRET=abc reply at ${PRIVATE_PATH}`);
    const runtime = observeEvaluationRuntime(
      { launchSubagent: vi.fn(async () => Promise.reject(failure)) },
      options,
    );
    await expect(
      runtime.launchSubagent({
        role: 'researcher',
        systemPrompt: 'PROMPT SECRET',
        task: 'TASK SECRET',
        delegationDepth: 1,
        toolAllowlist: [],
        limits: { maxElapsedMs: 1000 },
      }),
    ).rejects.toBe(failure);

    const refused = Object.assign(new Error('RAW PROVIDER REFUSAL'), {
      supportReviewFailure: { category: 'budget-refused', skipped: true },
    });
    const reviewer = observeSupportReviewer(
      {
        name: 'claude-support-reviewer',
        version: '1',
        reviewSupport: () => {
          throw refused;
        },
      },
      options,
    );
    expect(() => reviewer.reviewSupport(supportRequest)).toThrow(refused);
    await sink.flush();

    const wire = JSON.stringify(requests[0]!.body);
    expect(wire).toContain('model.synthesis.failed');
    expect(wire).toContain('model.support-review.refused');
    expect(wire).not.toContain('SECRET=abc');
    expect(wire).not.toContain('RAW PROVIDER REFUSAL');
    expect(wire).not.toContain('PROMPT SECRET');
    expect(wire).not.toContain(PRIVATE_PATH);
    const generations = spansOf(requests[0]!).filter(
      (span) => attr(span, 'langfuse.observation.type') === 'generation',
    );
    for (const generation of generations) {
      expect(attr(generation, 'langfuse.observation.usage_details')).toBeUndefined();
      expect(attr(generation, 'langfuse.observation.cost_details')).toBeUndefined();
    }
  });

  it('delivers the prompt and reply through the content channel when capture is on', async () => {
    const generations: GenerationContent[] = [];
    const recorder = {
      record: () => {},
      recordGeneration: (content: GenerationContent) => {
        generations.push(content);
      },
    };
    const runtime = observeEvaluationRuntime(
      {
        launchSubagent: async () => ({
          finalText: 'MODEL REPLY',
          structured: undefined,
          sessionId: 'session-a',
          childSessionIds: [],
          usage: { toolCalls: 0, elapsedMs: 1 },
        }),
      },
      { recorder, model: 'claude-sonnet-5-5', getRunId: () => RUN_ID, captureContent: true },
    );
    await runtime.launchSubagent({
      role: 'researcher',
      systemPrompt: 'SYSTEM PROMPT',
      task: 'TASK',
      delegationDepth: 1,
      toolAllowlist: [],
      limits: { maxElapsedMs: 1000 },
    });
    expect(generations).toHaveLength(2);
    expect(generations[0]).toMatchObject({
      side: 'input',
      content: {
        role: 'researcher',
        callType: 'synthesis',
        systemPrompt: 'SYSTEM PROMPT',
        task: 'TASK',
      },
    });
    expect(generations[1]).toMatchObject({
      side: 'output',
      content: { status: 'completed', finalText: 'MODEL REPLY' },
    });
  });

  it('delivers nothing when capture is off, and tolerates a recorder without the channel', async () => {
    const generations: GenerationContent[] = [];
    const recorder = {
      record: () => {},
      recordGeneration: (content: GenerationContent) => {
        generations.push(content);
      },
    };
    const launch = () => ({
      finalText: 'result',
      structured: undefined,
      sessionId: 'session-a',
      childSessionIds: [],
      usage: { toolCalls: 0, elapsedMs: 1 },
    });
    const request = {
      role: 'researcher',
      systemPrompt: 'SYSTEM PROMPT',
      task: 'TASK',
      delegationDepth: 1,
      toolAllowlist: [],
      limits: { maxElapsedMs: 1000 },
    };
    const off = observeEvaluationRuntime(
      { launchSubagent: async () => launch() },
      { recorder, model: 'claude-sonnet-5-5', getRunId: () => RUN_ID },
    );
    await off.launchSubagent(request);
    expect(generations).toHaveLength(0);

    const withoutChannel = observeEvaluationRuntime(
      { launchSubagent: async () => launch() },
      {
        recorder: { record: () => {} },
        model: 'claude-sonnet-5-5',
        getRunId: () => RUN_ID,
        captureContent: true,
      },
    );
    await expect(withoutChannel.launchSubagent(request)).resolves.toMatchObject({
      finalText: 'result',
    });
  });

  it('a throwing content channel never affects the call', async () => {
    const expected = {
      finalText: 'result',
      structured: undefined,
      sessionId: 'session-a',
      childSessionIds: [],
      usage: { toolCalls: 0, elapsedMs: 1 },
    };
    const runtime = observeEvaluationRuntime(
      { launchSubagent: async () => expected },
      {
        recorder: {
          record: () => {},
          recordGeneration: () => {
            throw new Error('content sink down');
          },
        },
        model: 'claude-sonnet-5-5',
        getRunId: () => RUN_ID,
        captureContent: true,
      },
    );
    await expect(
      runtime.launchSubagent({
        role: 'researcher',
        systemPrompt: 'SYSTEM PROMPT',
        task: 'TASK',
        delegationDepth: 1,
        toolAllowlist: [],
        limits: { maxElapsedMs: 1000 },
      }),
    ).resolves.toBe(expected);
  });

  it('a failed call exports its normalized error as the content output', async () => {
    const generations: GenerationContent[] = [];
    const recorder = {
      record: () => {},
      recordGeneration: (content: GenerationContent) => {
        generations.push(content);
      },
    };
    const failure = new Error('provider outage');
    const runtime = observeEvaluationRuntime(
      { launchSubagent: async () => Promise.reject(failure) },
      {
        recorder,
        model: 'claude-sonnet-5-5',
        getRunId: () => RUN_ID,
        captureContent: true,
        redactRoots: [],
      },
    );
    await expect(
      runtime.launchSubagent({
        role: 'researcher',
        systemPrompt: 'SYSTEM PROMPT',
        task: 'TASK',
        delegationDepth: 1,
        toolAllowlist: [],
        limits: { maxElapsedMs: 1000 },
      }),
    ).rejects.toBe(failure);
    expect(generations[1]!.side).toBe('output');
    const content = generations[1]!.content as { status: string; error: { code: string } };
    expect(content.status).toBe('failed');
    expect(content.error.code).toBe('provider-failure');
  });

  it('the support reviewer exports its request and verdict on the content channel', () => {
    const generations: GenerationContent[] = [];
    const recorder = {
      record: () => {},
      recordGeneration: (content: GenerationContent) => {
        generations.push(content);
      },
    };
    const reviewer = observeSupportReviewer(
      {
        name: 'claude-support-reviewer',
        version: '1',
        reviewSupport: () => ({ outcome: 'supports', rationale: 'the passage states it' }),
      },
      { recorder, model: 'claude-sonnet-5-5', getRunId: () => RUN_ID, captureContent: true },
    );
    const result = reviewer.reviewSupport(supportRequest);
    expect(result.outcome).toBe('supports');
    expect(generations[0]).toMatchObject({ side: 'input', content: supportRequest });
    expect(generations[1]).toMatchObject({
      side: 'output',
      content: { status: 'completed', outcome: 'supports', rationale: 'the passage states it' },
    });
  });
});

describe('code review fix: a failed Lead turn event carries its own usage', () => {
  it('a sent turn with no reported usage exports unknown usage; the launch so far is in detail', async () => {
    // Turn 1 asks for a tool and is measured; turn 2 fails with HTTP 529.
    let call = 0;
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      call += 1;
      if (call > 1) return new Response('{}', { status: 529 });
      return new Response(
        JSON.stringify({
          id: 'msg_fake',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-5-5',
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { q: 'x' } }],
          usage: { input_tokens: 100, output_tokens: 10 },
        }),
        { status: 200 },
      );
    });
    const recorder = new InMemoryDiagnosticRecorder();
    const rt = new ClaudeHarnessRuntime('/unused', {
      apiKey: 'test-only',
      fetch,
      config: ClaudeConfig.parse({ maxRequests: 25 }),
      permissions: {
        roleToolPolicies: [
          { role: 'workspace-lead', tools: ['read', 'inspect_workspace', 'subagent'] },
          { role: 'analyst', tools: ['read', 'lookup'] },
        ],
      },
      loopObserver: observeLeadToolLoop({ recorder, model: 'claude-sonnet-5-5', runId: RUN_ID }),
    });
    rt.registerTool({
      name: 'lookup',
      description: 'test lookup',
      mutability: 'read-only',
      inputSchema: z.strictObject({ q: z.string() }),
      outputSchema: z.unknown(),
      execute: async () => ({ ok: true }),
    });
    await rt.start();
    await expect(
      rt.launchSubagent({
        role: 'analyst',
        systemPrompt: 'Use the tool.',
        task: 'Look it up.',
        delegationDepth: 1,
        toolAllowlist: ['lookup'],
        loopTag: 'lead:f1:attempt-1',
        limits: {
          maxElapsedMs: 60_000,
          maxRequests: 5,
          maxToolCalls: 5,
          maxTotalTokens: 100_000,
          maxTotalCostUsd: 5,
        },
      }),
    ).rejects.toMatchObject({ httpStatus: 529 });
    const completed = recorder.all.find((e) => e.code === 'lead.launch.turn-completed')!;
    const failed = recorder.all.find((e) => e.code === 'lead.launch.turn-failed')!;
    expect(completed.usage).toMatchObject({ inputTokens: 100, outputTokens: 10 });
    // The failed generation must not re-count turn 1, nor claim turn 2 cost zero.
    expect(failed.usage).toBeDefined();
    expect(failed.usage!.inputTokens).toBeUndefined();
    expect(failed.usage!.outputTokens).toBeUndefined();
    expect(failed.usage!.estimatedCostUsd).toBeUndefined();
    const launchUsage = (failed.detail as Record<string, unknown>).launchUsage as Record<
      string,
      unknown
    >;
    expect(launchUsage).toMatchObject({ toolCalls: 1 });
    expect(launchUsage.inputTokens).toBeUndefined();
    expect(launchUsage.estimatedCostUsd).toBeUndefined();
  });

  it('a measured failed turn exports its own usage, the launch total in detail', () => {
    const recorder = new InMemoryDiagnosticRecorder();
    observeLeadToolLoop({ recorder, model: 'claude-sonnet-5-5' })({
      kind: 'turn',
      phase: 'failed',
      role: 'analyst',
      loopTag: 'lead:f1:attempt-1',
      sessionId: 'claude-session',
      index: 2,
      failureKind: 'subagent-failed',
      usage: {
        inputTokens: 250,
        outputTokens: 25,
        toolCalls: 0,
        elapsedMs: 5,
        estimatedCostUsd: 0.2,
      },
      launchUsage: {
        inputTokens: 350,
        outputTokens: 35,
        toolCalls: 1,
        elapsedMs: 9,
        estimatedCostUsd: 0.3,
      },
    });
    const [event] = recorder.all;
    expect(event!.usage).toMatchObject({
      inputTokens: 250,
      outputTokens: 25,
      estimatedCostUsd: 0.2,
    });
    expect((event!.detail as Record<string, unknown>).launchUsage).toEqual({
      inputTokens: 350,
      outputTokens: 35,
      toolCalls: 1,
      elapsedMs: 9,
      estimatedCostUsd: 0.3,
    });
  });
});
