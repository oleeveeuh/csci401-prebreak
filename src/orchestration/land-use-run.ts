/**
 * PB-032: the synthesis step a run driver calls for the land-use fields.
 *
 * For each requested `land_use.*` / `standards.*` field, in order and one at a
 * time: build the assignment from the PB-028 and PB-029 outcomes, launch the
 * land-use specialist on the supplied runtime, validate its result against the
 * assignment, and adopt it into the PB-021 store. Every field ends in exactly
 * one outcome (refused, planned, adopted, or failed), and a failure on one
 * field never stops the others. This is the first slice of Lead dispatch,
 * written as a function so the PB-043 driver (built on
 * scripts/demo-fixture-run.mjs) can call it; Workspace Lead routing proper is
 * later work.
 *
 * Decisions:
 *
 *   - The caller adopts the stages' proposals into the store BEFORE calling
 *     this, as the fixture run does; adoption here reuses those stored items.
 *   - `dryRun` builds every assignment and reports what would be sent (bytes,
 *     evidence count, hash) without launching anything or writing the store.
 *   - The runtime owns the budget: pass PB-014's BudgetController to the
 *     Claude adapter as `budget`; this step only sums the usage it sees.
 *   - `producedAt` and `recordedAt` are supplied, never the wall clock.
 *   - No retries. A launch, validation, or adoption failure is reported with
 *     whatever usage the runtime attached to it.
 */
import { z } from 'zod';
import { IsoDate, Jurisdiction } from '../schemas/project-input.js';
import { getField } from '../schemas/field-catalog.js';
import type {
  SubagentLimits,
  SubagentRequest,
  SubagentResult,
  UsageSnapshot,
} from '../harness/types.js';
import {
  buildLandUseRequest,
  landUsePacketId,
  validateLandUseResult,
  type LandUseResult,
} from './land-use.js';
import {
  buildLandUseAssignment,
  type ExcludedCandidate,
  type LandUseHandoffs,
} from './land-use-assembly.js';
import { adoptLandUseResult, type LandUseAdoption } from './land-use-adopt.js';

/** The only runtime capability this step needs. */
export type LandUseRuntime = Pick<
  { launchSubagent(request: SubagentRequest): Promise<SubagentResult> },
  'launchSubagent'
>;

export const LandUseSynthesisOptions = z.strictObject({
  fieldIds: z.array(z.string().min(1)).min(1).max(64),
  dryRun: z.boolean().default(false),
  producedAt: IsoDate,
  recordedAt: IsoDate,
  createdAt: IsoDate.optional(),
  jurisdictions: z.array(Jurisdiction).max(32).default([]),
  lookupLimitations: z.array(z.string().trim().min(1).max(1024)).max(24).default([]),
  requiresLegalCounsel: z.boolean().default(false),
  maxRequestBytes: z.number().int().positive().max(32_768).optional(),
  limits: z.strictObject({
    maxElapsedMs: z.number().int().positive(),
    maxOutputTokens: z.number().int().positive().optional(),
  }),
});
export type LandUseSynthesisOptions = z.input<typeof LandUseSynthesisOptions>;

export interface LandUseSynthesisInputs {
  handoffs: LandUseHandoffs;
  /** Required unless `dryRun`. */
  runtime?: LandUseRuntime;
  /** Packet ID per field; the default is the deterministic landUsePacketId. */
  packetIdFor?: (fieldId: string) => string;
  /** Question per field; the default names the catalog field. */
  questionFor?: (fieldId: string) => string;
}

export type LandUseFieldOutcome =
  | { fieldId: string; kind: 'refused'; reason: string; excluded: ExcludedCandidate[] }
  | {
      fieldId: string;
      kind: 'planned';
      assignmentSha256: string;
      evidenceCount: number;
      requestBytes: number;
    }
  | {
      fieldId: string;
      kind: 'adopted';
      assignmentSha256: string;
      resolutionStatus: LandUseResult['packet']['resolutionStatus'];
      requiresLegalCounsel: boolean;
      usage: UsageSnapshot;
      adoption: LandUseAdoption;
    }
  | {
      fieldId: string;
      kind: 'failed';
      assignmentSha256: string;
      stage: 'launch' | 'validate' | 'adopt';
      reason: string;
      usage?: UsageSnapshot;
    };

export interface LandUseSynthesis {
  taskId: string;
  dryRun: boolean;
  outcomes: LandUseFieldOutcome[];
  /** Launches attempted and the usage the runtime reported for them. */
  usage: {
    requests: number;
    inputTokens: number;
    outputTokens: number;
    estimatedCostUsd: number;
    /** True when some launch reported no usage, so the totals are a floor. */
    incomplete: boolean;
  };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function usageOf(error: unknown): UsageSnapshot | undefined {
  const usage = (error as { usage?: unknown } | null)?.usage;
  return typeof usage === 'object' && usage !== null ? (usage as UsageSnapshot) : undefined;
}

/** Run the land-use specialist for each field and adopt what validates. */
export async function runLandUseSynthesis(
  workspacePath: string,
  taskId: string,
  inputs: LandUseSynthesisInputs,
  optionsInput: LandUseSynthesisOptions,
): Promise<LandUseSynthesis> {
  const options = LandUseSynthesisOptions.parse(optionsInput);
  if (new Set(options.fieldIds).size !== options.fieldIds.length) {
    throw new Error('runLandUseSynthesis: fieldIds must be unique');
  }
  if (!options.dryRun && inputs.runtime === undefined) {
    throw new Error('runLandUseSynthesis: a runtime is required unless dryRun is set');
  }
  const outcomes: LandUseFieldOutcome[] = [];
  const usage = {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    estimatedCostUsd: 0,
    incomplete: false,
  };
  const add = (reported: UsageSnapshot | undefined) => {
    if (reported === undefined || reported.inputTokens === undefined) usage.incomplete = true;
    usage.inputTokens += reported?.inputTokens ?? 0;
    usage.outputTokens += reported?.outputTokens ?? 0;
    usage.estimatedCostUsd =
      Math.round((usage.estimatedCostUsd + (reported?.estimatedCostUsd ?? 0)) * 1e6) / 1e6;
  };

  for (const fieldId of options.fieldIds) {
    const field = getField(fieldId);
    const built = buildLandUseAssignment(inputs.handoffs, {
      fieldId,
      packetId: inputs.packetIdFor?.(fieldId) ?? landUsePacketId(taskId, fieldId),
      producedAt: options.producedAt,
      task: {
        taskId,
        question:
          inputs.questionFor?.(fieldId) ??
          `What does the governing law provide for ${field?.label ?? fieldId} (${fieldId})?`,
        jurisdictions: options.jurisdictions,
        createdAt: options.createdAt ?? options.producedAt,
      },
      lookupLimitations: options.lookupLimitations,
      requiresLegalCounsel: options.requiresLegalCounsel,
      ...(options.maxRequestBytes !== undefined
        ? { maxRequestBytes: options.maxRequestBytes }
        : {}),
    });
    if (built.kind === 'refused') {
      outcomes.push({ fieldId, kind: 'refused', reason: built.reason, excluded: built.excluded });
      continue;
    }
    const { assignment } = built;
    const limits: SubagentLimits = {
      maxElapsedMs: options.limits.maxElapsedMs,
      ...(options.limits.maxOutputTokens !== undefined
        ? { maxOutputTokens: options.limits.maxOutputTokens }
        : {}),
    };
    const request = buildLandUseRequest(assignment, limits);
    const assignmentSha256 = (JSON.parse(request.task) as { assignmentSha256: string })
      .assignmentSha256;
    if (options.dryRun) {
      outcomes.push({
        fieldId,
        kind: 'planned',
        assignmentSha256,
        evidenceCount: assignment.evidence.length,
        requestBytes: built.requestBytes,
      });
      continue;
    }

    let run: SubagentResult;
    usage.requests += 1;
    try {
      run = await inputs.runtime!.launchSubagent(request);
    } catch (error) {
      const reported = usageOf(error);
      add(reported);
      outcomes.push({
        fieldId,
        kind: 'failed',
        assignmentSha256,
        stage: 'launch',
        reason: describe(error),
        ...(reported !== undefined ? { usage: reported } : {}),
      });
      continue;
    }
    add(run.usage);
    if (run.structuredParseError !== undefined) {
      outcomes.push({
        fieldId,
        kind: 'failed',
        assignmentSha256,
        stage: 'validate',
        reason: run.structuredParseError,
        usage: run.usage,
      });
      continue;
    }
    let result: LandUseResult;
    try {
      result = validateLandUseResult(assignment, run.structured);
    } catch (error) {
      outcomes.push({
        fieldId,
        kind: 'failed',
        assignmentSha256,
        stage: 'validate',
        reason: describe(error),
        usage: run.usage,
      });
      continue;
    }
    try {
      const adoption = adoptLandUseResult(workspacePath, taskId, assignment, result, {
        recordedAt: options.recordedAt,
      });
      outcomes.push({
        fieldId,
        kind: 'adopted',
        assignmentSha256,
        resolutionStatus: result.packet.resolutionStatus,
        requiresLegalCounsel: result.requiresLegalCounsel,
        usage: run.usage,
        adoption,
      });
    } catch (error) {
      outcomes.push({
        fieldId,
        kind: 'failed',
        assignmentSha256,
        stage: 'adopt',
        reason: describe(error),
        usage: run.usage,
      });
    }
  }
  return { taskId, dryRun: options.dryRun, outcomes, usage };
}
