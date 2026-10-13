/**
 * Workspace Lead skeleton.
 *
 * The full Workspace Lead behavior (planning, round-based scouting,
 * evidence consolidation) is future work. This skeleton exists so the
 * orchestration seam is real and runnable today: it
 *
 *  1. validates the project input and inspects the initialized workspace,
 *  2. creates a placeholder research plan from the catalog rows,
 *  3. launches exactly one safe demonstration subagent (one level deep),
 *  4. collects a schema-validated ResearchPacket,
 *  5. records the RunRecord to audit/audit-draft.json.
 *
 * It programs only against the HarnessRuntime interface and the budget
 * controller, so it runs unchanged against the DeepSeek adapter or the
 * credential-free mock.
 */
import { randomUUID } from 'node:crypto';
import { renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  ProjectInput,
  type ProjectInput as ProjectInputType,
  type ResearchPacket,
  ResearchPacket as ResearchPacketSchema,
  type ResearchTask,
  type RunRecord,
  RunRecord as RunRecordSchema,
  type CatalogDocument,
  loadCatalog,
} from '../schemas/index.js';
import type { HarnessRuntime } from '../harness/types.js';
import { assertRoleMayDelegate, LEAD_ROLE } from '../harness/tool-permissions.js';
import type { defaultBudgetLimits } from './budget-controller.js';
import { BudgetController, BudgetError } from './budget-controller.js';
import {
  assertInsideRoot,
  inspectWorkspace,
  WORKSPACE_FORMAT_VERSION,
  WorkspaceError,
} from './workspace-initializer.js';

/** Options for the skeleton run. */
export interface LeadSkeletonOptions {
  /** Injectable clock (tests). */
  now?: () => Date;
  /** Budget limits; defaults to the foundation defaults (depth 1). */
  limits?: ReturnType<typeof defaultBudgetLimits>;
}

/** Result of the skeleton run. */
export interface LeadSkeletonResult {
  runId: string;
  workspacePath: string;
  status: RunRecord['status'];
  runRecord: RunRecord;
  /** The collected packet; undefined when the run failed before producing one. */
  packet: ResearchPacket | undefined;
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  const tmp = `${filePath}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { flag: 'w' });
  renameSync(tmp, filePath);
}

/**
 * Build the placeholder research plan from the workspace catalog.
 * The real planner is a future ticket; this is intentionally deterministic.
 */
export function buildPlaceholderPlan(
  catalog: CatalogDocument,
  projectId: string,
  now: () => Date = () => new Date(),
): { planVersion: 1; projectId: string; status: string; createdAt: string; tasks: ResearchTask[] } {
  return {
    planVersion: 1,
    projectId,
    status: catalog.isDevelopmentFixture ? 'placeholder-development-fixture' : 'placeholder',
    createdAt: now().toISOString(),
    tasks: catalog.rows.map((row) => ({
      taskId: `task-${row.rowId}`,
      catalogRowId: row.rowId,
      question: row.question,
      jurisdictions: row.jurisdictions,
      assignedRole: row.suggestedRole,
      createdAt: now().toISOString(),
    })),
  };
}

/**
 * Run the demonstration skeleton end to end against an initialized workspace.
 */
export async function runWorkspaceLeadSkeleton(
  projectInput: ProjectInputType,
  workspacePath: string,
  runtime: HarnessRuntime,
  options: LeadSkeletonOptions = {},
): Promise<LeadSkeletonResult> {
  const now = options.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const runId = `run-${randomUUID()}`;
  const budget = new BudgetController(options.limits, { now });

  // 1. Validate project state and inspect the workspace.
  const input = ProjectInput.parse(projectInput);
  const inspection = inspectWorkspace(workspacePath);
  if (!inspection.valid) {
    throw new WorkspaceError(
      `workspace ${workspacePath} is not valid: missing ${inspection.missing.join(', ')}` +
        (inspection.formatVersion !== WORKSPACE_FORMAT_VERSION
          ? ` (format version ${inspection.formatVersion ?? 'unknown'} != ${WORKSPACE_FORMAT_VERSION})`
          : ''),
    );
  }

  const failures: RunRecord['failures'] = [];
  const taskOutcomes: RunRecord['tasks'] = [];
  let packet: ResearchPacket | undefined;
  let status: RunRecord['status'] = 'completed';

  await runtime.start().catch((cause: unknown) => {
    // Record the failure before propagating: the audit trail must show why
    // the run produced nothing.
    failures.push({
      kind: 'harness-unavailable',
      message: cause instanceof Error ? cause.message : String(cause),
      occurredAt: now().toISOString(),
    });
    const record: RunRecord = {
      recordVersion: 1,
      runId,
      projectId: input.projectId,
      workspaceFormatVersion: WORKSPACE_FORMAT_VERSION,
      status: 'failed',
      startedAt,
      finishedAt: now().toISOString(),
      harness: {
        packageName: runtime.info.packageName,
        packageVersion: runtime.info.packageVersion,
        profile: runtime.info.profile,
      },
      limits: budget.limits,
      tasks: [],
      failures,
      limitations: [],
    };
    RunRecordSchema.parse(record);
    writeJsonAtomic(join(workspacePath, 'audit', 'audit-draft.json'), record);
    throw cause;
  });

  // 2. Placeholder research plan from the catalog. Re-validate with the
  // schema loader: a workspace's catalog is data, not trusted input. The
  // fixture-vs-production decision was made at initialization, so the
  // fixture is accepted here intentionally.
  const catalog = loadCatalog(join(workspacePath, 'coverage', 'catalog-139.json'), {
    allowDevelopmentFixture: true,
  });
  const plan = buildPlaceholderPlan(catalog, input.projectId, now);
  writeJsonAtomic(join(workspacePath, 'plan', 'research-plan.json'), plan);
  const firstTask = plan.tasks[0];

  if (firstTask !== undefined) {
    try {
      // The packet file name embeds a catalog rowId, which the schema
      // validates for shape but not for path safety. Pin the path inside the
      // scouts directory before anything else happens, so a hostile or
      // malformed catalog cannot write outside the workspace.
      const scoutsDir = join(resolve(workspacePath), 'research', 'scouts');
      const packetPath = join(scoutsDir, `${firstTask.taskId}.json`);
      assertInsideRoot(scoutsDir, packetPath);
      // 3. Exactly one demonstration delegation, one level deep, policy-checked.
      assertRoleMayDelegate(LEAD_ROLE);
      budget.assertDelegationDepth(1);
      const subagent = await runtime.launchSubagent({
        role: firstTask.assignedRole,
        systemPrompt:
          'You are a Prebreak demonstration subagent. This is a foundation smoke run, not real research.',
        task:
          `Demonstration only: acknowledge task ${firstTask.taskId} and reply with a JSON ` +
          `ResearchPacket for it (status "not-researched").`,
        delegationDepth: 1,
        toolAllowlist: ['read'],
        limits: { maxElapsedMs: budget.limits.maxElapsedMs },
      });
      budget.record({
        toolCalls: subagent.usage.toolCalls,
        elapsedMs: subagent.usage.elapsedMs,
        ...(subagent.usage.inputTokens !== undefined
          ? { inputTokens: subagent.usage.inputTokens }
          : {}),
        ...(subagent.usage.outputTokens !== undefined
          ? { outputTokens: subagent.usage.outputTokens }
          : {}),
      });

      // 4. Collect a schema-validated packet: use the subagent's JSON when it
      // parses, else a labeled placeholder packet (no invented research).
      let candidate: unknown;
      try {
        candidate = JSON.parse(subagent.finalText) as unknown;
      } catch {
        candidate = undefined;
      }
      const parsed = ResearchPacketSchema.safeParse(candidate);
      packet =
        parsed.success && parsed.data.resolutionStatus !== 'not-researched'
          ? parsed.data
          : {
              packetVersion: 1,
              packetId: `packet-${randomUUID()}`,
              task: firstTask,
              catalogRowId: firstTask.catalogRowId,
              resolutionStatus: 'not-researched' as const,
              proposedFacts: [],
              sources: [],
              supportingPassages: [],
              conflicts: [],
              authoritiesSearched: [],
              openQuestions: [],
              limitations: {
                toolLimitations: [
                  'workspace-lead skeleton demonstration run; no research executed',
                ],
                inputLimitations: [],
              },
              usage: {
                toolCalls: subagent.usage.toolCalls,
                elapsedMs: subagent.usage.elapsedMs,
                ...(subagent.usage.inputTokens !== undefined
                  ? { inputTokens: subagent.usage.inputTokens }
                  : {}),
                ...(subagent.usage.outputTokens !== undefined
                  ? { outputTokens: subagent.usage.outputTokens }
                  : {}),
              },
              producedAt: now().toISOString(),
            };
      writeJsonAtomic(packetPath, packet);
      taskOutcomes.push({
        taskId: firstTask.taskId,
        ...(firstTask.catalogRowId !== undefined ? { catalogRowId: firstTask.catalogRowId } : {}),
        resolutionStatus: packet.resolutionStatus,
        sessionId: subagent.sessionId,
        delegationDepth: 1,
        usage: {
          toolCalls: subagent.usage.toolCalls,
          elapsedMs: subagent.usage.elapsedMs,
          ...(subagent.usage.inputTokens !== undefined
            ? { inputTokens: subagent.usage.inputTokens }
            : {}),
          ...(subagent.usage.outputTokens !== undefined
            ? { outputTokens: subagent.usage.outputTokens }
            : {}),
        },
      });
    } catch (cause) {
      // Running out of budget is not a subagent fault. The packet is never
      // written, so unfinished research is not presented as a result.
      const budgetStop = cause instanceof BudgetError && cause.kind === 'budget-exceeded';
      status = budgetStop ? 'budget-exhausted' : 'failed';
      failures.push({
        kind: budgetStop ? 'budget-exceeded' : 'subagent-failed',
        message: cause instanceof Error ? cause.message : String(cause),
        occurredAt: now().toISOString(),
      });
    }
  }

  // 5. Record the run outcome.
  const runRecord: RunRecord = {
    recordVersion: 1,
    runId,
    projectId: input.projectId,
    workspaceFormatVersion: WORKSPACE_FORMAT_VERSION,
    status,
    startedAt,
    finishedAt: now().toISOString(),
    harness: {
      packageName: runtime.info.packageName,
      packageVersion: runtime.info.packageVersion,
      profile: runtime.info.profile,
    },
    limits: budget.limits,
    tasks: taskOutcomes,
    failures,
    limitations: budget.exhaustion !== undefined ? [budget.exhaustion] : [],
    totals: {
      toolCalls: budget.snapshot().toolCalls,
      elapsedMs: budget.snapshot().elapsedMs,
      ...(budget.snapshot().inputTokens > 0 ? { inputTokens: budget.snapshot().inputTokens } : {}),
      ...(budget.snapshot().outputTokens > 0
        ? { outputTokens: budget.snapshot().outputTokens }
        : {}),
    },
  };
  RunRecordSchema.parse(runRecord);
  writeJsonAtomic(join(workspacePath, 'audit', 'audit-draft.json'), runRecord);

  return { runId, workspacePath, status, runRecord, packet };
}
