/**
 * Budget controller: validates the run's hard limits and tracks usage
 * against them during orchestration. Delegation depth is enforced here:
 * the maximum is one level beneath the Workspace Lead.
 */
import {
  type BudgetLimitation,
  type BudgetLimitName,
  BudgetLimits,
  type BudgetLimits as BudgetLimitsType,
} from '../schemas/run-record.js';

/** The delegation policy of this foundation: exactly one level. */
export const MAX_DELEGATION_DEPTH = 1;

/** Error thrown when configuration or usage violates the budget. */
export class BudgetError extends Error {
  constructor(
    message: string,
    readonly kind: 'validation-failed' | 'budget-exceeded' | 'delegation-depth',
    /** Set when kind is 'budget-exceeded'. */
    readonly limitation?: BudgetLimitation,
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

/**
 * The defaults with a run's overrides applied. Only the limits being changed
 * need to be given; the merged result is validated as a whole.
 */
export function resolveBudgetLimits(overrides: unknown = {}): BudgetLimitsType {
  const result = BudgetLimits.partial().safeParse(overrides);
  if (!result.success) {
    throw new BudgetError(
      `invalid budget overrides: ${result.error.issues
        .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
        .join('; ')}`,
      'validation-failed',
    );
  }
  // An override given as undefined means "keep the default", not "unset".
  const given = Object.fromEntries(
    Object.entries(result.data).filter(([, value]) => value !== undefined),
  );
  return parseBudgetLimits({ ...defaultBudgetLimits(), ...given });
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

/** Budget left under each consumable limit. Delegation depth is a rule, not a budget. */
export type BudgetRemaining = Record<Exclude<BudgetLimitName, 'maxDelegationDepth'>, number>;

export interface BudgetControllerOptions {
  /** Injectable clock for limitation timestamps (tests). */
  now?: () => Date;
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

  private rounds = 0;
  private firstLimitation: BudgetLimitation | undefined;
  private readonly now: () => Date;

  readonly limits: BudgetLimitsType;

  constructor(limits?: BudgetLimitsType, options: BudgetControllerOptions = {}) {
    this.limits = parseBudgetLimits(limits ?? defaultBudgetLimits());
    this.now = options.now ?? (() => new Date());
  }

  /** Current totals. */
  snapshot(): UsageTotals {
    return { ...this.totals };
  }

  /** Research rounds started so far. */
  get researchRounds(): number {
    return this.rounds;
  }

  /** The first limit that stopped the run, or undefined while within budget. */
  get exhaustion(): BudgetLimitation | undefined {
    return this.firstLimitation;
  }

  /** Budget left under each limit, never below zero. */
  remaining(): BudgetRemaining {
    return {
      maxResearchRounds: Math.max(0, this.limits.maxResearchRounds - this.rounds),
      maxTokens: Math.max(
        0,
        this.limits.maxTokens - this.totals.inputTokens - this.totals.outputTokens,
      ),
      maxToolCalls: Math.max(0, this.limits.maxToolCalls - this.totals.toolCalls),
      maxElapsedMs: Math.max(0, this.limits.maxElapsedMs - this.totals.elapsedMs),
      maxEstimatedCostUsd: Math.max(
        0,
        Math.round((this.limits.maxEstimatedCostUsd - this.totals.estimatedCostUsd) * 1e6) / 1e6,
      ),
    };
  }

  /**
   * Start the next research round.
   * @returns the number of the round just started (1-based).
   * @throws BudgetError (kind 'budget-exceeded') when the round would exceed
   *   maxResearchRounds or another limit has already stopped the run.
   */
  startRound(): number {
    if (this.firstLimitation !== undefined) {
      throw new BudgetError(
        `budget exhausted by "${this.firstLimitation.limit}"; no further research rounds may start`,
        'budget-exceeded',
        this.firstLimitation,
      );
    }
    if (this.rounds >= this.limits.maxResearchRounds) {
      throw this.exceeded(
        'maxResearchRounds',
        this.rounds + 1,
        `budget limit "maxResearchRounds" exceeded: round ${this.rounds + 1} refused ` +
          `against limit ${this.limits.maxResearchRounds}`,
      );
    }
    this.rounds += 1;
    return this.rounds;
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

    const checks: ReadonlyArray<[BudgetLimitName, number]> = [
      ['maxTokens', this.totals.inputTokens + this.totals.outputTokens],
      ['maxToolCalls', this.totals.toolCalls],
      ['maxElapsedMs', this.totals.elapsedMs],
      ['maxEstimatedCostUsd', this.totals.estimatedCostUsd],
    ];
    for (const [name, used] of checks) {
      if (used > this.limits[name]) {
        throw this.exceeded(
          name,
          used,
          `budget limit "${name}" exceeded: totals ${JSON.stringify(this.totals)} ` +
            `against limits ${JSON.stringify(this.limits)}`,
        );
      }
    }
    return this.snapshot();
  }

  private exceeded(limit: BudgetLimitName, observed: number, message: string): BudgetError {
    // Built directly, not parsed: a schema error here would replace the BudgetError callers expect.
    const limitation: BudgetLimitation = {
      kind: 'budget-limit-reached',
      limit,
      limitValue: this.limits[limit],
      observed,
      totals: { researchRounds: this.rounds, ...this.totals },
      message,
      occurredAt: this.now().toISOString(),
    };
    this.firstLimitation ??= limitation;
    return new BudgetError(message, 'budget-exceeded', limitation);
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
