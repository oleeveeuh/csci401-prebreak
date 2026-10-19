/**
 * RunRecord and BudgetLimits: the durable audit contract for one project run.
 * A RunRecord is written to audit/audit-draft.json at run completion and is
 * the input the (future) audit and publication stages will consume.
 */
import { z } from 'zod';
import { Id, IsoDate } from './project-input.js';
import { ResolutionStatus } from './evidence.js';

/**
 * Hard resource limits for a run. These bound agent loops and delegation;
 * the BudgetController enforces them during orchestration.
 */
export const BudgetLimits = z.strictObject({
  /** Maximum research rounds over the catalog. */
  maxResearchRounds: z.number().int().positive().max(64),
  /** Maximum delegation depth beneath the Workspace Lead (1 = Lead may delegate once). */
  maxDelegationDepth: z.number().int().nonnegative().max(8),
  /** Maximum model tokens for the whole run. */
  maxTokens: z.number().int().positive(),
  /** Maximum tool calls for the whole run. */
  maxToolCalls: z.number().int().positive(),
  /** Maximum wall-clock time in milliseconds. */
  maxElapsedMs: z.number().int().positive(),
  /** Maximum estimated cost in US dollars. */
  maxEstimatedCostUsd: z.number().nonnegative(),
});
export type BudgetLimits = z.infer<typeof BudgetLimits>;

/** The name of one budget limit, e.g. "maxToolCalls". */
export const BudgetLimitName = BudgetLimits.keyof();
export type BudgetLimitName = z.infer<typeof BudgetLimitName>;

/** Usage counted against the budget at one moment. */
export const BudgetUsageTotals = z.strictObject({
  researchRounds: z.number().int().nonnegative(),
  inputTokens: z.number().nonnegative(),
  outputTokens: z.number().nonnegative(),
  toolCalls: z.number().nonnegative(),
  elapsedMs: z.number().nonnegative(),
  estimatedCostUsd: z.number().nonnegative(),
});
export type BudgetUsageTotals = z.infer<typeof BudgetUsageTotals>;

/**
 * Explicit record that a budget limit stopped the run. Research that had not
 * finished stays unfinished; this record says why.
 */
export const BudgetLimitation = z.strictObject({
  kind: z.literal('budget-limit-reached'),
  limit: BudgetLimitName,
  limitValue: z.number().nonnegative(),
  /** The usage that crossed the limit (for rounds: the round that was refused). */
  observed: z.number().nonnegative(),
  totals: BudgetUsageTotals,
  message: z.string().trim().min(1).max(8192),
  occurredAt: IsoDate,
});
export type BudgetLimitation = z.infer<typeof BudgetLimitation>;

/** Outcome of one research task inside a run. */
export const TaskOutcome = z.strictObject({
  taskId: Id,
  catalogRowId: Id.optional(),
  resolutionStatus: ResolutionStatus,
  /** Session that executed the task, when executed by a harness session. */
  sessionId: z.string().trim().min(1).max(256).optional(),
  /** Delegation depth at which the task ran (0 = the Lead itself). */
  delegationDepth: z.number().int().nonnegative(),
  usage: z
    .strictObject({
      inputTokens: z.number().int().nonnegative().optional(),
      outputTokens: z.number().int().nonnegative().optional(),
      toolCalls: z.number().int().nonnegative(),
      elapsedMs: z.number().int().nonnegative(),
      estimatedCostUsd: z.number().nonnegative().optional(),
    })
    .optional(),
});
export type TaskOutcome = z.infer<typeof TaskOutcome>;

/** How a run ended. */
export const RunStatus = z.enum(['completed', 'failed', 'budget-exhausted', 'aborted']);
export type RunStatus = z.infer<typeof RunStatus>;

/** Structured failure metadata for post-mortems. */
export const RunFailure = z.strictObject({
  kind: z.enum([
    'harness-unavailable',
    'permission-denied',
    'credential-missing',
    'budget-exceeded',
    'validation-failed',
    'workspace-error',
    'subagent-failed',
    'internal-error',
  ]),
  message: z.string().trim().min(1).max(8192),
  /** Session the failure occurred on, when applicable. */
  sessionId: z.string().trim().min(1).max(256).optional(),
  occurredAt: IsoDate,
});
export type RunFailure = z.infer<typeof RunFailure>;

/** The durable record of one run. */
export const RunRecord = z.strictObject({
  recordVersion: z.literal(1),
  runId: Id,
  projectId: Id,
  /** Workspace format version the run operated on. */
  workspaceFormatVersion: z.string().trim().min(1).max(32),
  status: RunStatus,
  startedAt: IsoDate,
  finishedAt: IsoDate.optional(),
  /** Harness metadata: which profile and package version served the run. */
  harness: z.strictObject({
    /** Package name of the harness runtime, e.g. "@deepseek-ai/dsh". */
    packageName: z.string().trim().min(1).max(128),
    /** Exact harness version, e.g. "0.1.5-rc.2". */
    packageVersion: z.string().trim().min(1).max(64),
    /** Profile the runtime booted, e.g. "sdk". */
    profile: z.string().trim().min(1).max(64),
  }),
  limits: BudgetLimits,
  tasks: z.array(TaskOutcome).default([]),
  failures: z.array(RunFailure).default([]),
  /** Budget limits that stopped the run; empty when none was reached. */
  limitations: z.array(BudgetLimitation).default([]),
  /** Aggregate usage when known. */
  totals: z
    .strictObject({
      inputTokens: z.number().int().nonnegative().optional(),
      outputTokens: z.number().int().nonnegative().optional(),
      toolCalls: z.number().int().nonnegative(),
      elapsedMs: z.number().int().nonnegative(),
      estimatedCostUsd: z.number().nonnegative().optional(),
    })
    .optional(),
});
export type RunRecord = z.infer<typeof RunRecord>;
