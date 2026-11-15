/**
 * PB-034: the synthesis step a run driver calls for the physical-conditions
 * and services fields.
 *
 * For each requested PB-027 field, in order and one at a time: build the
 * assignment from PB-027's outcome, launch the physical-services specialist
 * on the supplied runtime, validate its result against the assignment, and
 * adopt it into the PB-021 store. Every field ends in exactly one outcome
 * (refused, planned, adopted, or failed), and a failure on one field never
 * stops the others. Written as a function so the PB-043 driver can call it;
 * Workspace Lead routing proper is PB-016's later work. Follows
 * land-use-run.ts.
 *
 * Decisions:
 *
 *   - The caller adopts PB-027's proposals into the store BEFORE calling
 *     this, as the fixture run does; adoption here reuses those stored items.
 *   - `dryRun` builds every assignment and reports what would be sent (bytes,
 *     evidence count, hash) without launching anything or writing the store.
 *   - Task jurisdictions default to the saved request's subject
 *     (planJurisdictions), because PB-027 sources carry no jurisdiction and
 *     the assignment needs at least one.
 *   - The runtime owns the budget: pass PB-014's BudgetController to the
 *     Claude adapter as `budget`; this step only sums the usage it sees.
 *   - `producedAt` and `recordedAt` are supplied, never the wall clock.
 *   - No retries. A launch, validation, or adoption failure is reported with
 *     whatever usage the runtime attached to it.
 */
import { z } from 'zod';
import { resolve } from 'node:path';
import { IsoDate, Jurisdiction } from '../schemas/project-input.js';
import { getField } from '../schemas/field-catalog.js';
import type {
  SubagentLimits,
  SubagentRequest,
  SubagentResult,
  UsageSnapshot,
} from '../harness/types.js';
import { planJurisdictions } from './lead-plan.js';
import { readTaskContext } from './task-artifacts.js';
import {
  buildPhysicalServicesRequest,
  physicalServicesPacketId,
  validatePhysicalServicesResult,
  type PhysicalServicesResult,
} from './physical-services.js';
import {
  buildPhysicalServicesAssignment,
  type SiteServicesHandoff,
} from './physical-services-from-services.js';
import {
  adoptPhysicalServicesResult,
  type PhysicalServicesAdoption,
} from './physical-services-adopt.js';
import { writeCheckpointEmitting } from './checkpoints.js';
import { makeDiagnosticEmitter, normalizeFailure, type DiagnosticRecorder } from './diagnostics.js';

/** The only runtime capability this step needs. */
export type PhysicalServicesRuntime = {
  launchSubagent(request: SubagentRequest): Promise<SubagentResult>;
};

export const PhysicalServicesSynthesisOptions = z.strictObject({
  fieldIds: z.array(z.string().min(1)).min(1).max(64),
  dryRun: z.boolean().default(false),
  producedAt: IsoDate,
  recordedAt: IsoDate,
  createdAt: IsoDate.optional(),
  /** Governing jurisdictions; the saved request's subject when empty. */
  jurisdictions: z.array(Jurisdiction).max(32).default([]),
  lookupLimitations: z.array(z.string().trim().min(1).max(1024)).max(24).default([]),
  maxRequestBytes: z.number().int().positive().max(32_768).optional(),
  limits: z.strictObject({
    maxElapsedMs: z.number().int().positive(),
    maxOutputTokens: z.number().int().positive().optional(),
  }),
});
export type PhysicalServicesSynthesisOptions = z.input<typeof PhysicalServicesSynthesisOptions>;

export interface PhysicalServicesSynthesisInputs {
  handoff: SiteServicesHandoff;
  /** Required unless `dryRun`. */
  runtime?: PhysicalServicesRuntime;
  /** Packet ID per field; the default is the deterministic physicalServicesPacketId. */
  packetIdFor?: (fieldId: string) => string;
  /** Question per field; the default names the catalog field. */
  questionFor?: (fieldId: string) => string;
  /**
   * Diagnostic event recorder (PB-048); a recorder failure never affects a
   * field outcome. One event per field outcome, correlated by field.
   */
  diagnostics?: DiagnosticRecorder;
  /** Run identity carried on events for correlation. */
  runId?: string;
}

export type PhysicalServicesFieldOutcome =
  | { fieldId: string; kind: 'refused'; reason: string }
  | {
      fieldId: string;
      kind: 'planned';
      assignmentSha256: string;
      lookupOutcome: 'supported' | 'not-found' | 'unavailable' | 'requires-document';
      evidenceCount: number;
      requestBytes: number;
    }
  | {
      fieldId: string;
      kind: 'adopted';
      assignmentSha256: string;
      resolutionStatus: PhysicalServicesResult['packet']['resolutionStatus'];
      usage: UsageSnapshot;
      adoption: PhysicalServicesAdoption;
    }
  | {
      fieldId: string;
      kind: 'failed';
      assignmentSha256: string;
      stage: 'launch' | 'validate' | 'adopt';
      reason: string;
      usage?: UsageSnapshot;
    };

export interface PhysicalServicesSynthesis {
  taskId: string;
  dryRun: boolean;
  outcomes: PhysicalServicesFieldOutcome[];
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

/** Run the physical-services specialist for each field and adopt what validates. */
export async function runPhysicalServicesSynthesis(
  workspacePath: string,
  taskId: string,
  inputs: PhysicalServicesSynthesisInputs,
  optionsInput: PhysicalServicesSynthesisOptions,
): Promise<PhysicalServicesSynthesis> {
  const options = PhysicalServicesSynthesisOptions.parse(optionsInput);
  if (new Set(options.fieldIds).size !== options.fieldIds.length) {
    throw new Error('runPhysicalServicesSynthesis: fieldIds must be unique');
  }
  if (!options.dryRun && inputs.runtime === undefined) {
    throw new Error('runPhysicalServicesSynthesis: a runtime is required unless dryRun is set');
  }
  const jurisdictions =
    options.jurisdictions.length > 0
      ? options.jurisdictions
      : planJurisdictions(readTaskContext(workspacePath, taskId).request.subject);
  const outcomes: PhysicalServicesFieldOutcome[] = [];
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

  // ── Diagnostics (PB-048): one event per field outcome, field-correlated. ──
  const emit = makeDiagnosticEmitter(inputs.diagnostics, {
    taskId,
    ...(inputs.runId !== undefined ? { runId: inputs.runId } : {}),
    stage: 'physical-services-synthesis',
    redactRoots: [resolve(workspacePath)],
  });
  const emitField = (
    fieldId: string,
    event: {
      code: string;
      status: 'completed' | 'failed' | 'refused' | 'rejected' | 'published';
      severity: 'debug' | 'info' | 'warning' | 'error';
      assignmentSha256?: string;
      cause?: unknown;
      errorCode?:
        | 'provider-failure'
        | 'malformed-response'
        | 'schema-validation-failed'
        | 'evidence-store-failed';
      detail?: Record<string, string | boolean | number>;
    },
  ): void => {
    emit({
      severity: event.severity,
      category: event.code === 'synthesis.field.completed' ? 'artifact' : 'delegation',
      code: event.code,
      status: event.status,
      executionId: `physical-services:${taskId}:${fieldId}`,
      operation: 'runPhysicalServicesSynthesis',
      ...(event.assignmentSha256 !== undefined ? { assignmentSha256: event.assignmentSha256 } : {}),
      ...(event.cause !== undefined
        ? {
            error: normalizeFailure({
              ...(event.errorCode !== undefined ? { code: event.errorCode } : {}),
              cause: event.cause,
              stage: 'physical-services-synthesis',
              operation: 'runPhysicalServicesSynthesis',
              partialWorkPreserved: true,
              fieldId,
              redactRoots: [resolve(workspacePath)],
            }),
          }
        : {}),
      ...(event.detail !== undefined ? { detail: event.detail } : {}),
    });
  };

  for (const fieldId of options.fieldIds) {
    const field = getField(fieldId);
    const built = buildPhysicalServicesAssignment(workspacePath, taskId, inputs.handoff, {
      fieldId,
      packetId: inputs.packetIdFor?.(fieldId) ?? physicalServicesPacketId(taskId, fieldId),
      producedAt: options.producedAt,
      task: {
        taskId,
        question:
          inputs.questionFor?.(fieldId) ??
          `What does the physical-conditions and services lookup establish for ${field?.label ?? fieldId} (${fieldId})?`,
        jurisdictions,
        createdAt: options.createdAt ?? options.producedAt,
      },
      lookupLimitations: options.lookupLimitations,
      ...(options.maxRequestBytes !== undefined
        ? { maxRequestBytes: options.maxRequestBytes }
        : {}),
    });
    if (built.kind === 'refused') {
      outcomes.push({ fieldId, kind: 'refused', reason: built.reason });
      emitField(fieldId, {
        code: 'synthesis.field.not-launched',
        status: 'refused',
        severity: 'info',
        detail: { reason: built.reason },
      });
      continue;
    }
    const { assignment } = built;
    const limits: SubagentLimits = {
      maxElapsedMs: options.limits.maxElapsedMs,
      ...(options.limits.maxOutputTokens !== undefined
        ? { maxOutputTokens: options.limits.maxOutputTokens }
        : {}),
    };
    const request = buildPhysicalServicesRequest(assignment, limits);
    const assignmentSha256 = (JSON.parse(request.task) as { assignmentSha256: string })
      .assignmentSha256;
    if (options.dryRun) {
      outcomes.push({
        fieldId,
        kind: 'planned',
        assignmentSha256,
        lookupOutcome: assignment.lookup.outcome,
        evidenceCount: assignment.evidence.length,
        requestBytes: built.requestBytes,
      });
      emitField(fieldId, {
        code: 'synthesis.field.not-launched',
        status: 'completed',
        severity: 'debug',
        assignmentSha256,
        detail: { dryRun: true, evidenceCount: assignment.evidence.length },
      });
      continue;
    }

    // Write-ahead checkpoint BEFORE the launch: the per-field delegation
    // is this step's token spend. The budget is runtime-owned, so the
    // checkpoint honestly omits budget state rather than fabricate it.
    if (inputs.diagnostics !== undefined) {
      writeCheckpointEmitting(
        resolve(workspacePath),
        {
          taskId,
          ...(inputs.runId !== undefined ? { runId: inputs.runId } : {}),
          createdAt: options.createdAt ?? options.producedAt,
          stage: 'child-launch-accepted',
          status: 'resumable',
          completedStages: ['child-launch-accepted'],
          pendingStages: ['child-result-received', 'child-result-validated'],
        },
        emit,
        {
          codes: {
            published: 'synthesis.checkpoint.published',
            failed: 'synthesis.checkpoint.failed',
          },
          taskId,
          ...(inputs.runId !== undefined ? { runId: inputs.runId } : {}),
          stage: 'physical-services-synthesis',
          executionId: `physical-services:${taskId}:${fieldId}`,
          assignmentSha256,
        },
      );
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
      emitField(fieldId, {
        code: 'synthesis.field.failed',
        status: 'failed',
        severity: 'error',
        assignmentSha256,
        cause: error,
        detail: { launchStage: 'launch' },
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
      emitField(fieldId, {
        code: 'synthesis.field.failed',
        status: 'rejected',
        severity: 'warning',
        assignmentSha256,
        cause: run.structuredParseError,
        errorCode: 'malformed-response',
        detail: { launchStage: 'validate' },
      });
      continue;
    }
    let result: PhysicalServicesResult;
    try {
      result = validatePhysicalServicesResult(assignment, run.structured);
    } catch (error) {
      outcomes.push({
        fieldId,
        kind: 'failed',
        assignmentSha256,
        stage: 'validate',
        reason: describe(error),
        usage: run.usage,
      });
      emitField(fieldId, {
        code: 'synthesis.field.failed',
        status: 'rejected',
        severity: 'warning',
        assignmentSha256,
        cause: error,
        errorCode: 'schema-validation-failed',
        detail: { launchStage: 'validate' },
      });
      continue;
    }
    try {
      const adoption = adoptPhysicalServicesResult(workspacePath, taskId, assignment, result, {
        recordedAt: options.recordedAt,
      });
      outcomes.push({
        fieldId,
        kind: 'adopted',
        assignmentSha256,
        resolutionStatus: result.packet.resolutionStatus,
        usage: run.usage,
        adoption,
      });
      emitField(fieldId, {
        code: 'synthesis.field.completed',
        status: 'published',
        severity: 'info',
        assignmentSha256,
        detail: { resolutionStatus: result.packet.resolutionStatus },
      });
      if (inputs.diagnostics !== undefined) {
        writeCheckpointEmitting(
          resolve(workspacePath),
          {
            taskId,
            ...(inputs.runId !== undefined ? { runId: inputs.runId } : {}),
            createdAt: options.createdAt ?? options.producedAt,
            stage: 'evidence-transaction-committed',
            status: 'resumable',
            completedStages: [
              'child-launch-accepted',
              'child-result-received',
              'child-result-validated',
              'evidence-transaction-committed',
            ],
            pendingStages: [],
          },
          emit,
          {
            codes: {
              published: 'synthesis.checkpoint.published',
              failed: 'synthesis.checkpoint.failed',
            },
            taskId,
            ...(inputs.runId !== undefined ? { runId: inputs.runId } : {}),
            stage: 'physical-services-synthesis',
            executionId: `physical-services:${taskId}:${fieldId}`,
            assignmentSha256,
          },
        );
      }
    } catch (error) {
      outcomes.push({
        fieldId,
        kind: 'failed',
        assignmentSha256,
        stage: 'adopt',
        reason: describe(error),
        usage: run.usage,
      });
      emitField(fieldId, {
        code: 'synthesis.field.failed',
        status: 'failed',
        severity: 'error',
        assignmentSha256,
        cause: error,
        errorCode: 'evidence-store-failed',
        detail: { launchStage: 'adopt' },
      });
    }
  }
  return { taskId, dryRun: options.dryRun, outcomes, usage };
}
