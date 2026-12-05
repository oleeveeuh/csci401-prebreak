/**
 * PB-065: the specialist researchers' launch bounds. A tool launch on the
 * Claude runtime (PB-062) is refused unless every loop bound is set, so the
 * bounds each specialist runner launches with are pinned here: complete,
 * capped at the repository's per-launch shape, and lowered to what the
 * runner's own budget still has.
 */
import { describe, expect, it } from 'vitest';
import { LEAD_LAUNCH } from '../../src/orchestration/lead-launch-limits.js';
import {
  BudgetController,
  BudgetError,
  defaultBudgetLimits,
} from '../../src/orchestration/budget-controller.js';
import { specialistLaunchLimits } from '../../src/orchestration/specialist-launch-limits.js';

describe('specialistLaunchLimits', () => {
  it('completes every loop bound a tool launch needs, at the repository per-launch shape', () => {
    const budget = new BudgetController(defaultBudgetLimits());
    expect(specialistLaunchLimits(budget)).toEqual({
      maxRequests: LEAD_LAUNCH.maxRequests,
      maxToolCalls: LEAD_LAUNCH.maxToolCalls,
      maxOutputTokens: undefined,
      maxTotalTokens: LEAD_LAUNCH.maxTotalTokens,
      maxTotalCostUsd: LEAD_LAUNCH.maxTotalCostUsd,
      maxElapsedMs: defaultBudgetLimits().maxElapsedMs,
    });
  });

  it('carries the caller’s output-token bound through', () => {
    const budget = new BudgetController(defaultBudgetLimits());
    expect(specialistLaunchLimits(budget, { maxOutputTokens: 2_048 }).maxOutputTokens).toBe(2_048);
  });

  it('lowers the bounds to what the budget still has after recorded usage', () => {
    const budget = new BudgetController(
      resolveSmall({
        maxTokens: 1_000,
        maxToolCalls: 3,
        maxEstimatedCostUsd: 0.2,
        maxElapsedMs: 5_000,
      }),
    );
    budget.record({ toolCalls: 1, elapsedMs: 1_200, inputTokens: 100, outputTokens: 50 });
    const limits = specialistLaunchLimits(budget);
    expect(limits).toMatchObject({
      // Capped at the per-launch shape where the budget is larger.
      maxRequests: LEAD_LAUNCH.maxRequests,
      // Lowered to the budget's remainder where the budget is smaller.
      maxToolCalls: 2,
      maxTotalTokens: 850,
      maxTotalCostUsd: 0.2,
      maxElapsedMs: 3_800,
    });
  });

  it('throws before anything is sent when the budget cannot pay for one launch', () => {
    const budget = new BudgetController(resolveSmall({ maxEstimatedCostUsd: 0.4 }));
    budget.record({ toolCalls: 0, elapsedMs: 0, estimatedCostUsd: 0.4 });
    expect(() => specialistLaunchLimits(budget)).toThrow(BudgetError);
    expect(() => specialistLaunchLimits(budget)).toThrow(
      /cannot pay for one bounded tool launch; nothing was launched/,
    );
    // Zero or spent tool calls still launch: one turn may complete a reply.
    const toolSpent = new BudgetController(resolveSmall({ maxToolCalls: 2 }));
    toolSpent.record({ toolCalls: 2, elapsedMs: 0 });
    expect(specialistLaunchLimits(toolSpent).maxToolCalls).toBe(0);
  });
});

/** The defaults with only the named dimensions replaced. */
function resolveSmall(overrides: {
  maxTokens?: number;
  maxToolCalls?: number;
  maxEstimatedCostUsd?: number;
  maxElapsedMs?: number;
}) {
  return {
    ...defaultBudgetLimits(),
    ...overrides,
  };
}
