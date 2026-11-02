/** One synthetic, text-only connection check. Never called by normal tests with real transport. */
import { closeSync, fsyncSync, openSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ClaudeHarnessRuntime, ClaudeRequestError } from './claude-adapter.js';
import { claudeRequestEstimate } from './claude-config.js';
import { parseResearchPacket, ResearchPacket } from '../schemas/research-packet.js';
import type { UsageSnapshot } from './types.js';

export const SMOKE_MODEL = 'claude-sonnet-5-5';
export const SMOKE_OUTPUT_TOKENS = 2048;
export const SMOKE_PASSAGE = 'For this synthetic example, the minimum front setback is 20 feet.';
export const SMOKE_PACKET = parseResearchPacket({
  packetVersion: 1,
  packetId: 'claude-smoke-packet',
  task: {
    taskId: 'claude-smoke',
    catalogRowId: 'standards.front_setback',
    question: 'What minimum front setback does the synthetic passage state?',
    jurisdictions: ['synthetic-example'],
    assignedRole: 'analyst',
    createdAt: '2026-10-26',
  },
  catalogRowId: 'standards.front_setback',
  value: '20 feet',
  resolutionStatus: 'evidenced',
  proposedFacts: [
    {
      factId: 'smoke-fact',
      value: '20 feet',
      supportingPassage: SMOKE_PASSAGE,
      supportingLocator: 'synthetic-passage:1',
      sourceId: 'smoke-source',
      claimType: 'document-extract',
      derivation: 'direct-source-quotation',
    },
  ],
  sources: [
    {
      sourceId: 'smoke-source',
      citation: 'Synthetic connection-test passage, not property evidence',
      publisher: 'Prebreak test fixture',
      authority: 'primary-document',
      retrievedOn: '2026-10-26',
    },
  ],
  supportingPassages: [
    {
      factId: 'smoke-fact',
      sourceId: 'smoke-source',
      passage: SMOKE_PASSAGE,
      locator: 'synthetic-passage:1',
    },
  ],
  usage: { toolCalls: 0, elapsedMs: 0 },
  producedAt: '2026-10-26',
});
export const SMOKE_SYSTEM =
  'Return only one JSON ResearchPacket. Use only the supplied synthetic passage. No tools or extra agents. This is a connection/format test, not a research-quality evaluation.';
export const SMOKE_TASK = JSON.stringify({
  passage: SMOKE_PASSAGE,
  instructions:
    'Return a packet with exactly the supplied IDs, task, source and dates. Fill the value and proposed fact value from the passage; retain the exact quotation and locator. Keep usage at zero: measured usage is recorded separately by the caller.',
  packetTemplate: {
    ...SMOKE_PACKET,
    value: '<extract from passage>',
    proposedFacts: SMOKE_PACKET.proposedFacts.map((fact) => ({
      ...fact,
      value: '<extract from passage>',
    })),
  },
});

export function claudeSmokePlan() {
  return {
    mode: 'dry-run',
    model: SMOKE_MODEL,
    paidRequests: 1,
    maxOutputTokens: SMOKE_OUTPUT_TOKENS,
    estimatedReservationUsd: claudeRequestEstimate(
      SMOKE_MODEL,
      SMOKE_SYSTEM,
      SMOKE_TASK,
      SMOKE_OUTPUT_TOKENS,
    ),
    maxRequestCostUsd: 1,
    overallBudgetUsd: 5,
    retries: 0,
    tools: 0,
    liveTestCompleted: false,
  };
}

/** Exclusive create + fsync: a competing process, rerun, or crash never silently reuses the attempt. */
function writeOnce(path: string, value: unknown): void {
  const descriptor = openSync(path, 'wx', 0o600);
  try {
    writeFileSync(descriptor, JSON.stringify(value, null, 2) + '\n');
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

export interface SmokeReceipt {
  status: 'validated' | 'rejected';
  model: typeof SMOKE_MODEL;
  usage?: UsageSnapshot;
  reservationRetainedUsd: number;
  reason?: string;
}

/** Caller must opt into live execution. The CLI defaults to claudeSmokePlan(). */
export async function runClaudeSmoke(options: {
  projectRoot: string;
  apiKey: string;
  fetch?: typeof globalThis.fetch;
}): Promise<SmokeReceipt> {
  const attemptPath = join(options.projectRoot, '.claude-smoke-attempt.json');
  const receiptPath = join(options.projectRoot, '.claude-smoke-receipt.json');
  let attempted = false;
  let reservation = 0;
  let usage: UsageSnapshot | undefined;
  const runtime = new ClaudeHarnessRuntime(options.projectRoot, {
    apiKey: options.apiKey,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    config: { defaultModel: SMOKE_MODEL, maxRequests: 1, maxOutputTokens: SMOKE_OUTPUT_TOKENS },
    beforeRequest(attempt) {
      writeOnce(attemptPath, {
        ...attempt,
        formatVersion: 1,
        recordedAt: new Date().toISOString(),
        overallBudgetUsd: 5,
      });
      attempted = true;
      reservation = attempt.reservedCostUsd;
    },
  });
  let receipt: SmokeReceipt;
  try {
    await runtime.start({ taskId: 'claude-smoke' });
    const result = await runtime.launchSubagent({
      role: 'analyst',
      systemPrompt: SMOKE_SYSTEM,
      task: SMOKE_TASK,
      delegationDepth: 1,
      toolAllowlist: [],
      limits: { maxElapsedMs: 30_000, maxOutputTokens: SMOKE_OUTPUT_TOKENS },
      outputSchema: ResearchPacket,
    });
    usage = result.usage;
    const packet = parseResearchPacket(result.structured);
    // This fixture has only one correct answer; reject invented facts, IDs, sources or dates.
    if (JSON.stringify(packet) !== JSON.stringify(SMOKE_PACKET))
      throw new Error('fixture mismatch');
    receipt = {
      status: 'validated',
      model: SMOKE_MODEL,
      usage,
      reservationRetainedUsd: reservation,
    };
  } catch (error) {
    if (!attempted) throw error; // Missing key / existing attempt / filesystem failure: no network.
    if (error instanceof ClaudeRequestError) usage = error.usage;
    receipt = {
      status: 'rejected',
      model: SMOKE_MODEL,
      ...(usage ? { usage } : {}),
      reservationRetainedUsd: Math.max(reservation, usage?.estimatedCostUsd ?? 0),
      reason: 'Request or packet validation failed; no retry and no research evidence saved.',
    };
  } finally {
    await runtime.close();
  }
  writeOnce(receiptPath, receipt);
  return receipt;
}
