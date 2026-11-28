/**
 * PB-069: ONE allowance for a Lead run, counted once.
 *
 * The Lead's plan-backed BudgetController (tokens, tool calls, elapsed,
 * cost, rounds), the Claude runtime, and the support reviewer all draw on
 * the same object:
 *
 * - The runtime and the reviewer are handed this object as their
 *   `ClaudeUsageBudget`. Before every Messages request they check its
 *   `remaining()` against the request's reservation, and after it they
 *   `record()` its measured usage (or the reservation when the provider
 *   reported none). That record is THE one place a turn is counted: each
 *   call to `record` is one model request, tokens and cost included.
 * - The Lead step is handed `budget` (the same BudgetController) and does
 *   not record a launch's usage again; it adds only the launch's wall-clock
 *   time that no turn covered (tool execution between turns).
 * - The authorization's `maxRequests` counts model requests for the whole
 *   run — every turn of every launch and every review — so `remaining()`
 *   reports nothing left once that many were recorded, and the next request
 *   is refused before it is sent.
 *
 * Resume: the BudgetController's totals live in the Lead plan (as before),
 * and the request counters live in the run ledger
 * (`research/lead-run-ledger.json`), written after every step, so a resumed
 * run continues both.
 */
import { Buffer } from 'node:buffer';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import type { BudgetLimits } from '../schemas/run-record.js';
import type { ClaudeUsageBudget } from '../harness/claude-adapter.js';
import {
  BudgetController,
  type BudgetRemaining,
  type BudgetResumeState,
  type UsageTotals,
} from './budget-controller.js';

/** Workspace path of the run ledger. */
export const LEAD_RUN_LEDGER_FILE = 'research/lead-run-ledger.json';

const Count = z.number().int().nonnegative();
/** The counters BudgetLimits has no dimension for. */
export const LeadRunCounters = z.strictObject({
  /** Model requests recorded: every turn of every launch, and every review. */
  requests: Count,
  /** Of those, support-review requests. */
  reviewRequests: Count,
  /** Launches attempted (each is one conversation). */
  launches: Count,
  /** Launches that sent at least one request. */
  launchesThatSent: Count,
});
export type LeadRunCounters = z.infer<typeof LeadRunCounters>;

const LeadRunLedger = z.strictObject({
  ledgerVersion: z.literal(1),
  taskId: z.string().min(1),
  counters: LeadRunCounters,
});

const ZERO: LeadRunCounters = { requests: 0, reviewRequests: 0, launches: 0, launchesThatSent: 0 };

/** One turn as recorded, for tests and the receipt. */
export interface RecordedTurn {
  kind: 'launch' | 'review';
  inputTokens: number;
  outputTokens: number;
  toolCalls: number;
  elapsedMs: number;
  estimatedCostUsd: number;
}

type UsageRecord = Parameters<ClaudeUsageBudget['record']>[0];

export class LeadRunBudget implements ClaudeUsageBudget {
  private controller: BudgetController;
  private counters: LeadRunCounters = { ...ZERO };
  private readonly turns: RecordedTurn[] = [];
  private readonly now: () => Date;

  constructor(
    readonly limits: BudgetLimits,
    /** The authorization's request cap: model requests for the whole run. */
    readonly maxRequests: number,
    options: { now?: () => Date } = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.controller = new BudgetController(limits, { now: this.now });
  }

  /**
   * Continue from saved state: the plan's budget (totals and any
   * exhaustion) and the ledger's counters. Called by the driver once the
   * plan's limits are reconciled, before the first step.
   */
  resume(state: BudgetResumeState | undefined, counters: LeadRunCounters | undefined): void {
    this.controller = new BudgetController(this.limits, {
      now: this.now,
      ...(state !== undefined ? { resumeFrom: state } : {}),
    });
    this.counters = { ...(counters ?? ZERO) };
  }

  /** THE BudgetController: the Lead step plans and stops on it. */
  get budget(): BudgetController {
    return this.controller;
  }

  // ── ClaudeUsageBudget (the runtime's view) ──────────────────────────────
  remaining(): { maxTokens: number; maxElapsedMs: number; maxEstimatedCostUsd: number } {
    const left = this.controller.remaining();
    if (this.requestsLeft() < 1) {
      // The request cap is spent: report no room, so the adapter refuses the
      // next request before anything is sent.
      return { maxTokens: 0, maxElapsedMs: left.maxElapsedMs, maxEstimatedCostUsd: 0 };
    }
    return {
      maxTokens: left.maxTokens,
      maxElapsedMs: left.maxElapsedMs,
      maxEstimatedCostUsd: left.maxEstimatedCostUsd,
    };
  }

  record(delta: UsageRecord): unknown {
    return this.recordTurn('launch', delta);
  }

  /** The reviewer's view: the same allowance, its requests counted as reviews. */
  reviewerView(): ClaudeUsageBudget {
    return {
      remaining: () => this.remaining(),
      record: (delta: UsageRecord) => this.recordTurn('review', delta),
    };
  }

  private recordTurn(kind: RecordedTurn['kind'], delta: UsageRecord): unknown {
    // Counted before the controller checks its limits: a request that was
    // sent is a request, even when its usage crosses a limit.
    this.counters.requests += 1;
    if (kind === 'review') this.counters.reviewRequests += 1;
    this.turns.push({ kind, ...delta });
    return this.controller.record(delta);
  }

  // ── Launch bookkeeping (the dispatcher's view) ──────────────────────────
  noteLaunch(sent: boolean): void {
    this.counters.launches += 1;
    if (sent) this.counters.launchesThatSent += 1;
  }

  requestsLeft(): number {
    return Math.max(0, this.maxRequests - this.counters.requests);
  }

  /** Requests recorded so far (a dispatcher compares before/after a launch). */
  get requests(): number {
    return this.counters.requests;
  }

  snapshot(): {
    counters: LeadRunCounters;
    totals: UsageTotals;
    rounds: number;
    remaining: BudgetRemaining;
    requestsLeft: number;
  } {
    return {
      counters: { ...this.counters },
      totals: this.controller.snapshot(),
      rounds: this.controller.researchRounds,
      remaining: this.controller.remaining(),
      requestsLeft: this.requestsLeft(),
    };
  }

  /** Every turn recorded in this process, in order. */
  recordedTurns(): readonly RecordedTurn[] {
    return this.turns;
  }
}

/** Read the run ledger's counters, or undefined for a run that has none yet. */
export function readLeadRunLedger(
  workspacePath: string,
  taskId: string,
): LeadRunCounters | undefined {
  const path = join(resolve(workspacePath), LEAD_RUN_LEDGER_FILE);
  if (!existsSync(path)) return undefined;
  const ledger = LeadRunLedger.parse(JSON.parse(readFileSync(path, 'utf8')));
  if (ledger.taskId !== taskId) {
    throw new Error(`${LEAD_RUN_LEDGER_FILE} belongs to task ${ledger.taskId}, not ${taskId}`);
  }
  return ledger.counters;
}

/** Save the run ledger (write-then-rename, so a reader never sees half). */
export function saveLeadRunLedger(
  workspacePath: string,
  taskId: string,
  counters: LeadRunCounters,
): void {
  const target = join(resolve(workspacePath), LEAD_RUN_LEDGER_FILE);
  const temp = `${target}.${randomUUID()}.tmp`;
  const bytes = `${JSON.stringify(LeadRunLedger.parse({ ledgerVersion: 1, taskId, counters }), null, 2)}\n`;
  writeFileSync(temp, Buffer.from(bytes, 'utf8'), { flag: 'wx' });
  renameSync(temp, target);
}
