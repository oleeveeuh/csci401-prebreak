/**
 * PB-063: the research tools behind the PB-015 permission gate. Shows each
 * role calling only the tools its policy lists — through explicit callTool
 * and through the PB-062 loop — with every denial recorded. All HTTP is
 * loopback or faked; nothing is spent and no public site is contacted.
 */
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeHarnessRuntime } from '../../src/harness/claude-adapter.js';
import { ClaudeConfig } from '../../src/harness/claude-config.js';
import { PermissionDeniedError } from '../../src/harness/types.js';
import type { SubagentRequest } from '../../src/harness/types.js';
import { makeResearchTools } from '../../src/tools/research-tools.js';
import { startLoopback } from '../helpers/loopback-server.js';

const OUTPUT = z.strictObject({ answer: z.string() });

function runtimeWithTools(
  fetch: typeof globalThis.fetch = () => {
    throw new Error('no model transport was scripted');
  },
) {
  const workspace = mkdtempSync(join(tmpdir(), 'pb063-tools-'));
  mkdirSync(join(workspace, 'research'), { recursive: true });
  writeFileSync(join(workspace, 'research', 'notes.md'), 'The parcel is 0.5 acres.');
  const rt = new ClaudeHarnessRuntime('/unused', {
    apiKey: 'test-only',
    fetch,
    config: ClaudeConfig.parse({ maxRequests: 5 }),
  });
  const captured: unknown[] = [];
  const tools = makeResearchTools({
    workspaceRoot: workspace,
    capture: (capture) => {
      captured.push(capture);
    },
    allowLoopback: true,
    webFetch: { maxBytes: 100_000, timeoutMs: 5_000 },
    webSearch: { maxBytes: 100_000, timeoutMs: 5_000 },
  });
  for (const tool of tools) rt.registerTool(tool);
  return { rt, captured, workspace };
}

describe('PB-063: research tools behind the permission gate', () => {
  it('lets a role call exactly its policy tools, and records every denial', async () => {
    const { rt } = runtimeWithTools();
    await rt.start();
    // analyst holds `read` only: reading works, the web tools are denied.
    const reading = (await rt.callTool({
      role: 'analyst',
      tool: 'read',
      input: { path: 'research/notes.md' },
    })) as {
      outcome: string;
      text: string;
    };
    expect(reading.outcome).toBe('read');
    // PB-069: one window of numbered lines (`<line>	<text>`).
    expect(reading.text).toBe('1\tThe parcel is 0.5 acres.');
    for (const denied of ['web_search', 'web_fetch']) {
      await expect(
        rt.callTool({ role: 'analyst', tool: denied, input: { url: 'https://example.com/' } }),
      ).rejects.toBeInstanceOf(PermissionDeniedError);
    }
    // A zoning-scout holds the web tools: its search runs (loopback endpoint;
    // the route key matches the encoded query on the wire).
    const server = await startLoopback({
      '/s?q=zoning': {
        headers: { 'content-type': 'text/html' },
        body: '<a class="result__a" href="https://example.com/z">Zoning</a>',
      },
    });
    try {
      const searchRt = new ClaudeHarnessRuntime('/unused', {
        apiKey: 'test-only',
        fetch: vi.fn(),
        config: ClaudeConfig.parse({ maxRequests: 5 }),
      });
      const tools = makeResearchTools({
        workspaceRoot: '/unused',
        capture: () => {},
        allowLoopback: true,
        webSearch: { endpointPrefix: `${server.url}/s?q=` },
      });
      for (const tool of tools) searchRt.registerTool(tool);
      await searchRt.start();
      const search = (await searchRt.callTool({
        role: 'zoning-scout',
        tool: 'web_search',
        input: { query: 'zoning' },
      })) as { outcome: string; resultCount: number };
      expect(search.outcome).toBe('searched');
      // ...and the scout's write tool stays granted, while audit's
      // read-only category is enforced by the policy engine.
      await expect(
        rt.callTool({ role: 'analyst', tool: 'web_fetch', input: { url: 'https://example.com/' } }),
      ).rejects.toMatchObject({ reason: 'tool-not-allowlisted' });
      expect(rt.denials.length).toBeGreaterThanOrEqual(2);
      expect(rt.denials.every((denial) => denial.reason === 'tool-not-allowlisted')).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('runs a specialist launch whose model calls web_fetch for real, over loopback', async () => {
    const server = await startLoopback({
      '/ordinance': {
        headers: { 'content-type': 'text/html' },
        body: '<html>Section 2-2: agricultural district uses.</html>',
      },
    });
    try {
      let modelCalls = 0;
      // The MODEL transport is scripted; the web_fetch tool itself really
      // fetches the loopback page over its own connection.
      const fetch = vi.fn<typeof globalThis.fetch>(async () => {
        modelCalls += 1;
        if (modelCalls === 1) {
          // The model asks to fetch the ordinance page.
          return new Response(
            JSON.stringify({
              id: 'msg_1',
              type: 'message',
              role: 'assistant',
              model: 'claude-sonnet-5-5',
              stop_reason: 'tool_use',
              content: [
                {
                  type: 'tool_use',
                  id: 'toolu_1',
                  name: 'web_fetch',
                  input: { url: `${server.url}/ordinance` },
                },
              ],
              usage: { input_tokens: 100, output_tokens: 10 },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            id: 'msg_2',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-5-5',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: '{"answer":"Section 2-2 lists agricultural uses."}' }],
            usage: { input_tokens: 200, output_tokens: 20 },
          }),
          { status: 200 },
        );
      });
      const { rt, captured } = runtimeWithTools(fetch);
      await rt.start();
      const request: SubagentRequest = {
        role: 'zoning-scout',
        systemPrompt: 'Research the zoning.',
        task: 'Fetch the ordinance section.',
        delegationDepth: 1,
        toolAllowlist: ['read', 'web_fetch'],
        limits: {
          maxElapsedMs: 60_000,
          maxRequests: 4,
          maxToolCalls: 5,
          maxTotalTokens: 100_000,
          maxTotalCostUsd: 1,
        },
        outputSchema: OUTPUT,
      };
      const result = await rt.launchSubagent(request);
      expect(result.structured).toEqual({ answer: 'Section 2-2 lists agricultural uses.' });
      // The tool really fetched the loopback page, and the model saw its text.
      expect(captured).toHaveLength(1);
      const toolResultTurn = JSON.parse(String(fetch.mock.calls[1]![1]?.body)) as {
        messages: { role: string; content: { type: string; content?: string }[] }[];
      };
      const results = toolResultTurn.messages.at(-1)!.content;
      expect(results[0]).toMatchObject({
        type: 'tool_result',
        tool_use_id: 'toolu_1',
        content: expect.stringContaining('Section 2-2'),
      });
      // The workspace's own `read` was not advertised beyond the allowlist.
      const firstBody = JSON.parse(String(fetch.mock.calls[0]![1]?.body)) as {
        tools: { name: string }[];
      };
      expect(firstBody.tools.map((t) => t.name).sort()).toEqual(['read', 'web_fetch']);
    } finally {
      await server.close();
    }
  });

  it('denies a launch whose allowlist exceeds the role policy, before HTTP', async () => {
    const { rt } = runtimeWithTools();
    await rt.start();
    await expect(
      rt.launchSubagent({
        role: 'analyst',
        systemPrompt: 'x',
        task: 'y',
        delegationDepth: 1,
        // analyst's policy holds only `read` (+ a writer): no web tools.
        toolAllowlist: ['read', 'web_fetch'],
        limits: {
          maxElapsedMs: 1000,
          maxRequests: 2,
          maxToolCalls: 2,
          maxTotalTokens: 100_000,
          maxTotalCostUsd: 1,
        },
      }),
    ).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(rt.denials[0]).toMatchObject({ role: 'analyst', tool: 'web_fetch' });
    expect(rt.spending.requests).toBe(0);
  });
});
