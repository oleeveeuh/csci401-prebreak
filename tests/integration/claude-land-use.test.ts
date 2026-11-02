import { describe, expect, it, vi } from 'vitest';
import { ClaudeHarnessRuntime } from '../../src/harness/claude-adapter.js';
import { LAND_USE_ROLE } from '../../src/agents/land-use.js';
import {
  LandUseAssignment,
  buildLandUseRequest,
  landUseAssignmentHash,
  validateLandUseResult,
} from '../../src/orchestration/land-use.js';
import { parseResearchPacket } from '../../src/schemas/research-packet.js';

describe('PB-045 + PB-032 integration (synthetic responses, no network)', () => {
  it.each([false, true])(
    'passes the shared runtime contract; forged task = %s',
    async (forgeTask) => {
      const assignment = LandUseAssignment.parse({
        packetId: 'integration-packet',
        producedAt: '2026-10-26',
        task: {
          taskId: 'integration-task',
          catalogRowId: 'land_use.base_zoning_code',
          question: 'What zoning applies?',
          jurisdictions: ['Synthetic City'],
          assignedRole: LAND_USE_ROLE,
          createdAt: '2026-10-26',
        },
        // One quoted passage whose applicability is unresolved: the packet must
        // stay unavailable, cite the holding source, and ask for legal counsel.
        evidence: [
          {
            assessment: { evidenceId: 'integration-evidence', treatment: 'unresolved' },
            fact: {
              factId: 'integration-fact',
              value: 'Territory proposed for annexation shall be prezoned (fictional).',
              supportingPassage: 'Territory proposed for annexation shall be prezoned (fictional).',
              supportingLocator: 'Sec. 90.10',
              sourceId: 'integration-source',
              claimType: 'regulatory-standard',
              derivation: 'direct-source-quotation',
            },
            source: {
              sourceId: 'integration-source',
              citation: 'Synthetic City test code, Sec. 90.10',
              publisher: 'Synthetic City',
              authority: 'municipal-code',
              jurisdiction: 'Synthetic City',
              retrievedOn: '2026-10-26',
            },
          },
        ],
        lookupLimitations: ['PB-029 live handoff is not connected.'],
        requiresLegalCounsel: false,
      });
      const [item] = assignment.evidence;
      const candidate = {
        assignmentSha256: landUseAssignmentHash(assignment),
        assessments: [item!.assessment],
        requiresLegalCounsel: true,
        packet: parseResearchPacket({
          packetVersion: 1,
          packetId: assignment.packetId,
          task: { ...assignment.task, taskId: forgeTask ? 'forged-task' : assignment.task.taskId },
          catalogRowId: assignment.task.catalogRowId,
          producedAt: assignment.producedAt,
          resolutionStatus: 'unavailable',
          proposedFacts: [item!.fact],
          sources: [item!.source],
          supportingPassages: [
            {
              factId: item!.fact.factId,
              sourceId: item!.fact.sourceId,
              passage: item!.fact.supportingPassage,
              locator: item!.fact.supportingLocator,
            },
          ],
          usage: { toolCalls: 0, elapsedMs: 0 },
          limitations: {
            toolLimitations: assignment.lookupLimitations,
            inputLimitations: ['Applicability of the quoted provision is unresolved.'],
          },
          openQuestions: [
            {
              questionId: 'integration-question',
              subjectId: assignment.task.catalogRowId,
              question: 'Ask legal counsel whether the prezoning rule applies to this parcel.',
              blocker: 'Unresolved applicability',
              requestedDocuments: [],
              raisedAt: assignment.producedAt,
            },
          ],
        }),
      };
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            id: 'msg_synthetic',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-5-5',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: JSON.stringify(candidate) }],
            usage: { input_tokens: 1000, output_tokens: 500 },
          }),
        ),
      );
      const runtime = new ClaudeHarnessRuntime('/unused', { apiKey: 'test-only', fetch });
      await runtime.start();
      try {
        const run = await runtime.launchSubagent(
          buildLandUseRequest(assignment, { maxElapsedMs: 1000, maxOutputTokens: 2048 }),
        );
        expect(run.structuredParseError).toBeUndefined();
        expect(run.usage.estimatedCostUsd).toBeGreaterThan(0);
        if (forgeTask)
          expect(() => validateLandUseResult(assignment, run.structured)).toThrow(
            'task or field mismatch',
          );
        else {
          const accepted = validateLandUseResult(assignment, run.structured);
          expect(accepted.packet.resolutionStatus).toBe('unavailable');
          expect(accepted.packet.sources).toHaveLength(1);
          expect(accepted.requiresLegalCounsel).toBe(true);
        }
        expect(fetch).toHaveBeenCalledOnce();
      } finally {
        await runtime.close();
      }
    },
  );
});
