import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  DeepSeekHarnessRuntime,
  ONE_LEVEL_DELEGATION_DEPTH,
} from '../../src/harness/deepseek-adapter.js';
import { MockHarnessRuntime } from '../../src/harness/mock-runtime.js';
import type { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client';

const validConfig = {
  workspaceRoot: '/tmp/nonexistent-workspace',
  permissionMode: 'workspace-write' as const,
  initializeTimeoutMs: 1000,
};

const baseRequest = {
  role: 'zoning-scout',
  systemPrompt: 'sp',
  task: 't',
  delegationDepth: ONE_LEVEL_DELEGATION_DEPTH,
  toolAllowlist: ['read'] as const,
  limits: { maxElapsedMs: 1_000 },
};

/** Fake client whose session run() returns the given finalResponse. */
function clientReturns(finalResponse: string): DeepSeekHarness {
  return {
    start: async () => undefined,
    close: async () => undefined,
    session: () => ({
      id: 'fake-session-1',
      run: async () => ({
        sessionId: 'fake-session-1',
        finalResponse,
        events: [],
        notifications: [],
      }),
    }),
  } as unknown as DeepSeekHarness;
}

const numSchema = z.object({ value: z.number() });

describe('DeepSeekHarnessRuntime.launchSubagent — structured output', () => {
  it('returns structured undefined with no error when no outputSchema is given', async () => {
    const runtime = new DeepSeekHarnessRuntime(validConfig, () => clientReturns('{"value":42}'));
    await runtime.start();
    const result = await runtime.launchSubagent({ ...baseRequest });
    expect(result.structured).toBeUndefined();
    expect(result.structuredParseError).toBeUndefined();
    await runtime.close();
  });

  it('parses valid JSON against the schema', async () => {
    const runtime = new DeepSeekHarnessRuntime(validConfig, () => clientReturns('{"value":42}'));
    await runtime.start();
    const result = await runtime.launchSubagent({ ...baseRequest, outputSchema: numSchema });
    expect(result.structured).toEqual({ value: 42 });
    expect(result.structuredParseError).toBeUndefined();
    await runtime.close();
  });

  it('strips a ```json fence before parsing', async () => {
    const runtime = new DeepSeekHarnessRuntime(validConfig, () =>
      clientReturns('```json\n{"value":99}\n```'),
    );
    await runtime.start();
    const result = await runtime.launchSubagent({ ...baseRequest, outputSchema: numSchema });
    expect(result.structured).toEqual({ value: 99 });
    expect(result.structuredParseError).toBeUndefined();
    await runtime.close();
  });

  it('strips a plain ``` fence before parsing', async () => {
    const runtime = new DeepSeekHarnessRuntime(validConfig, () =>
      clientReturns('```\n{"value":7}\n```'),
    );
    await runtime.start();
    const result = await runtime.launchSubagent({ ...baseRequest, outputSchema: numSchema });
    expect(result.structured).toEqual({ value: 7 });
    expect(result.structuredParseError).toBeUndefined();
    await runtime.close();
  });

  it('sets structuredParseError when the text is not valid JSON', async () => {
    const runtime = new DeepSeekHarnessRuntime(validConfig, () => clientReturns('not json at all'));
    await runtime.start();
    const result = await runtime.launchSubagent({ ...baseRequest, outputSchema: numSchema });
    expect(result.structured).toBeUndefined();
    expect(result.structuredParseError).toMatch(/JSON parse failed/i);
    await runtime.close();
  });

  it('sets structuredParseError when JSON does not satisfy the schema', async () => {
    const runtime = new DeepSeekHarnessRuntime(validConfig, () => clientReturns('{"other":true}'));
    await runtime.start();
    const result = await runtime.launchSubagent({ ...baseRequest, outputSchema: numSchema });
    expect(result.structured).toBeUndefined();
    expect(typeof result.structuredParseError).toBe('string');
    await runtime.close();
  });

  it('sets structuredParseError when there is prose around valid JSON (not extracted)', async () => {
    const runtime = new DeepSeekHarnessRuntime(validConfig, () =>
      clientReturns('Here is the result: {"value":1}'),
    );
    await runtime.start();
    const result = await runtime.launchSubagent({ ...baseRequest, outputSchema: numSchema });
    expect(result.structured).toBeUndefined();
    expect(result.structuredParseError).toMatch(/JSON parse failed/i);
    await runtime.close();
  });
});

// The mock validates the MockRunPayload object directly against the schema
// rather than going through JSON serialisation and parsing: the payload is
// already a known object, so there is no finalText to strip or parse. This
// means a schema mismatch produces a structuredParseError without a "JSON
// parse failed" prefix, which is intentional and tested here.
describe('MockHarnessRuntime.launchSubagent — structured output', () => {
  it('returns MockRunPayload as structured when no outputSchema is given', async () => {
    const runtime = new MockHarnessRuntime('/tmp/ws');
    await runtime.start();
    const result = await runtime.launchSubagent({ ...baseRequest });
    expect(result.structured).toMatchObject({ delegationDepth: ONE_LEVEL_DELEGATION_DEPTH });
    expect(result.structuredParseError).toBeUndefined();
    await runtime.close();
  });

  it('validates the payload against outputSchema when one is supplied', async () => {
    const runtime = new MockHarnessRuntime('/tmp/ws');
    await runtime.start();
    const mockPayloadSchema = z.object({
      echo: z.object({ role: z.string(), task: z.string(), systemPrompt: z.string() }),
      delegationDepth: z.number(),
    });
    const result = await runtime.launchSubagent({
      ...baseRequest,
      outputSchema: mockPayloadSchema,
    });
    expect(result.structured).toMatchObject({ delegationDepth: ONE_LEVEL_DELEGATION_DEPTH });
    expect(result.structuredParseError).toBeUndefined();
    await runtime.close();
  });

  it('sets structured to undefined and structuredParseError when the schema does not match the payload', async () => {
    const runtime = new MockHarnessRuntime('/tmp/ws');
    await runtime.start();
    const mismatchSchema = z.object({ requiredField: z.string() });
    const result = await runtime.launchSubagent({ ...baseRequest, outputSchema: mismatchSchema });
    expect(result.structured).toBeUndefined();
    expect(typeof result.structuredParseError).toBe('string');
    await runtime.close();
  });
});
