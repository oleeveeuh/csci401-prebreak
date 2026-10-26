import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  claudeSmokePlan,
  runClaudeSmoke,
  SMOKE_MODEL,
  SMOKE_PACKET,
} from '../../src/harness/claude-smoke.js';

const dirs: string[] = [];
function directory() {
  const dir = mkdtempSync(join(tmpdir(), 'prebreak-claude-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function transport(packet: unknown = SMOKE_PACKET) {
  return vi.fn<typeof globalThis.fetch>().mockResolvedValue(
    new Response(
      JSON.stringify({
        id: 'msg_fake',
        type: 'message',
        role: 'assistant',
        model: SMOKE_MODEL,
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: JSON.stringify(packet) }],
        usage: { input_tokens: 500, output_tokens: 400 },
      }),
    ),
  );
}
describe('Claude smoke test preparation (fake transport only)', () => {
  it('dry-run returns a conservative plan below $1 without HTTP or credentials', () => {
    const plan = claudeSmokePlan();
    expect(plan.estimatedReservationUsd).toBeLessThan(1);
    expect(plan).toMatchObject({
      mode: 'dry-run',
      overallBudgetUsd: 5,
      retries: 0,
      tools: 0,
      liveTestCompleted: false,
    });
  });
  it('missing key stops before recording or sending an attempt', async () => {
    const projectRoot = directory();
    const fetch = transport();
    await expect(runClaudeSmoke({ projectRoot, apiKey: '', fetch })).rejects.toThrow(
      'ANTHROPIC_API_KEY',
    );
    expect(readdirSync(projectRoot)).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });
  it('writes the durable attempt before HTTP and refuses a rerun', async () => {
    const projectRoot = directory();
    const reply = transport();
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (...args) => {
      const record = JSON.parse(
        readFileSync(join(projectRoot, '.claude-smoke-attempt.json'), 'utf8'),
      ) as Record<string, unknown>;
      expect(record['requestSha256']).toMatch(/^[a-f0-9]{64}$/);
      expect(record).not.toHaveProperty('apiKey');
      return reply(...args);
    });
    const receipt = await runClaudeSmoke({ projectRoot, apiKey: 'test-only', fetch });
    expect(receipt.status).toBe('validated');
    expect(receipt.usage?.inputTokens).toBe(500);
    await expect(runClaudeSmoke({ projectRoot, apiKey: 'test-only', fetch })).rejects.toThrow();
    expect(fetch).toHaveBeenCalledOnce();
    expect(readdirSync(projectRoot).sort()).toEqual([
      '.claude-smoke-attempt.json',
      '.claude-smoke-receipt.json',
    ]);
  });
  it.each([
    { ...SMOKE_PACKET, sources: [] },
    { ...SMOKE_PACKET, value: '99 feet' },
    { ...SMOKE_PACKET, task: { ...SMOKE_PACKET.task, taskId: 'other-task' } },
  ])('rejects invalid or invented evidence and still records usage', async (packet) => {
    const projectRoot = directory();
    const fetch = transport(packet);
    const receipt = await runClaudeSmoke({ projectRoot, apiKey: 'test-only', fetch });
    expect(receipt.status).toBe('rejected');
    expect(receipt.usage?.estimatedCostUsd).toBeGreaterThan(0);
    expect(fetch).toHaveBeenCalledOnce();
    expect(readdirSync(projectRoot)).toHaveLength(2);
  });
  it('unknown transport usage retains the reservation and blocks retry', async () => {
    const projectRoot = directory();
    const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error('network'));
    const receipt = await runClaudeSmoke({ projectRoot, apiKey: 'test-only', fetch });
    expect(receipt.status).toBe('rejected');
    expect(receipt.usage).toBeUndefined();
    expect(receipt.reservationRetainedUsd).toBeGreaterThan(0);
    await expect(runClaudeSmoke({ projectRoot, apiKey: 'test-only', fetch })).rejects.toThrow();
    expect(fetch).toHaveBeenCalledOnce();
  });
});
