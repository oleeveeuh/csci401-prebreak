/**
 * Budget controller: validates the run's hard limits and tracks usage
 * against them during orchestration. Delegation depth is enforced here:
 * the maximum is one level beneath the Workspace Lead.
 */
import { BudgetLimits, type BudgetLimits as BudgetLimitsType } from '../schemas/run-record.js';

/** The delegation policy of this foundation: exactly one level. */
export const MAX_DELEGATION_DEPTH = 1;

/** Error thrown when configuration or usage violates the budget. */
export class BudgetError extends Error {
  constructor(
    message: string,
    readonly kind: 'validation-failed' | 'budget-exceeded' | 'delegation-depth',
  ) {
    super(message);
    this.name = 'BudgetError';
  }
}

/** Default foundation limits. Every field is a hard bound. */
export function defaultBudgetLimits(): BudgetLimitsType {
  return {
    maxResearchRounds: 3,
    maxDelegationDepth: MAX_DELEGATION_DEPTH,
    maxTokens: 2_000_000,
    maxToolCalls: 2_000,
    maxElapsedMs: 30 * 60 * 1000,
    maxEstimatedCostUsd: 25,
  };
}

/** Validate caller-supplied limits. */
export function parseBudgetLimits(input: unknown): BudgetLimitsType {
  const result = BudgetLimits.safeParse(input);
  if (!result.success) {
    throw new BudgetError(
      `invalid budget limits: ${result.error.issues
        .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
        .join('; ')}`,
      'validation-failed',
    );
  }
  if (result.data.maxDelegationDepth !== MAX_DELEGATION_DEPTH) {
    throw new BudgetError(
      `maxDelegationDepth must be exactly ${MAX_DELEGATION_DEPTH} ` +
        `(one level beneath the Workspace Lead); got ${result.data.maxDelegationDepth}`,
      'validation-failed',
    );
  }
  return result.data;
}

/** One usage increment. */
export interface UsageDelta {
  inputTokens?: number;
  outputTokens?: number;
  toolCalls?: number;
  elapsedMs?: number;
  estimatedCostUsd?: number;
}

/** Totals tracked so far. */
export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  toolCalls: number;
  elapsedMs: number;
  estimatedCostUsd: number;
}

/**
 * Enforces the run budget. All numbers are additive totals; the controller
 * refuses work once any hard bound would be crossed.
 */
export class BudgetController {
  private readonly totals: UsageTotals = {
    inputTokens: 0,
    outputTokens: 0,
    toolCalls: 0,
    elapsedMs: 0,
    estimatedCostUsd: 0,
  };

  readonly limits: BudgetLimitsType;

  constructor(limits?: BudgetLimitsType) {
    this.limits = parseBudgetLimits(limits ?? defaultBudgetLimits());
  }

  /** Current totals. */
  snapshot(): UsageTotals {
    return { ...this.totals };
  }

  /**
   * Record usage and check the result against every limit.
   * @throws BudgetError (kind 'budget-exceeded') naming the crossed bound.
   */
  record(delta: UsageDelta): UsageTotals {
    this.totals.inputTokens += delta.inputTokens ?? 0;
    this.totals.outputTokens += delta.outputTokens ?? 0;
    this.totals.toolCalls += delta.toolCalls ?? 0;
    this.totals.elapsedMs += delta.elapsedMs ?? 0;
    this.totals.estimatedCostUsd =
      Math.round((this.totals.estimatedCostUsd + (delta.estimatedCostUsd ?? 0)) * 1e6) / 1e6;

    const checks: ReadonlyArray<[boolean, string]> = [
      [this.totals.inputTokens + this.totals.outputTokens <= this.limits.maxTokens, 'maxTokens'],
      [this.totals.toolCalls <= this.limits.maxToolCalls, 'maxToolCalls'],
      [this.totals.elapsedMs <= this.limits.maxElapsedMs, 'maxElapsedMs'],
      [this.totals.estimatedCostUsd <= this.limits.maxEstimatedCostUsd, 'maxEstimatedCostUsd'],
    ];
    for (const [ok, name] of checks) {
      if (!ok) {
        throw new BudgetError(
          `budget limit "${name}" exceeded: totals ${JSON.stringify(this.totals)} ` +
            `against limits ${JSON.stringify(this.limits)}`,
          'budget-exceeded',
        );
      }
    }
    return this.snapshot();
  }

  /**
   * Enforce the one-level delegation rule.
   * @throws BudgetError (kind 'delegation-depth') for any deeper delegation.
   */
  assertDelegationDepth(depth: number): void {
    if (!Number.isInteger(depth) || depth < 0) {
      throw new BudgetError(
        `delegation depth must be a non-negative integer; got ${depth}`,
        'validation-failed',
      );
    }
    if (depth > this.limits.maxDelegationDepth) {
      throw new BudgetError(
        `delegation depth ${depth} exceeds maxDelegationDepth ${this.limits.maxDelegationDepth}: ` +
          'only the Workspace Lead may launch subagents, and only one level deep',
        'delegation-depth',
      );
    }
  }
}
