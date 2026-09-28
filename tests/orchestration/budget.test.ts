import { describe, expect, it } from 'vitest';
import {
  BudgetController,
  BudgetError,
  MAX_DELEGATION_DEPTH,
  defaultBudgetLimits,
  parseBudgetLimits,
} from '../../src/orchestration/budget-controller.js';

describe('parseBudgetLimits', () => {
  it('accepts the defaults', () => {
    const limits = parseBudgetLimits(defaultBudgetLimits());
    expect(limits.maxDelegationDepth).toBe(1);
    expect(MAX_DELEGATION_DEPTH).toBe(1);
  });

  it('rejects a delegation depth other than one level', () => {
    for (const depth of [0, 2, 3]) {
      expect(() =>
        parseBudgetLimits({ ...defaultBudgetLimits(), maxDelegationDepth: depth }),
      ).toThrow(/exactly 1/);
    }
  });

  it('rejects non-positive numeric bounds', () => {
    expect(() => parseBudgetLimits({ ...defaultBudgetLimits(), maxTokens: 0 })).toThrow();
    expect(() => parseBudgetLimits({ ...defaultBudgetLimits(), maxToolCalls: -1 })).toThrow();
    expect(() => parseBudgetLimits({ ...defaultBudgetLimits(), maxElapsedMs: 0 })).toThrow();
  });

  it('rejects a negative cost bound', () => {
    expect(() =>
      parseBudgetLimits({ ...defaultBudgetLimits(), maxEstimatedCostUsd: -0.01 }),
    ).toThrow();
  });

  it('rejects unknown keys', () => {
    expect(() => parseBudgetLimits({ ...defaultBudgetLimits(), extra: true })).toThrow();
  });
});

describe('BudgetController', () => {
  it('records usage and reports totals', () => {
    const controller = new BudgetController();
    controller.record({ toolCalls: 2, elapsedMs: 100 });
    controller.record({ inputTokens: 10, outputTokens: 5 });
    expect(controller.snapshot()).toMatchObject({
      toolCalls: 2,
      elapsedMs: 100,
      inputTokens: 10,
      outputTokens: 5,
    });
  });

  it('throws when maxTokens is exceeded', () => {
    const controller = new BudgetController({
      ...defaultBudgetLimits(),
      maxTokens: 100,
    });
    expect(() => controller.record({ inputTokens: 60, outputTokens: 50 })).toThrow(/maxTokens/);
  });

  it('throws when maxToolCalls is exceeded', () => {
    const controller = new BudgetController({ ...defaultBudgetLimits(), maxToolCalls: 3 });
    controller.record({ toolCalls: 2 });
    expect(() => controller.record({ toolCalls: 2 })).toThrow(/maxToolCalls/);
  });

  it('throws when maxElapsedMs is exceeded', () => {
    const controller = new BudgetController({ ...defaultBudgetLimits(), maxElapsedMs: 1000 });
    controller.record({ elapsedMs: 600 });
    expect(() => controller.record({ elapsedMs: 600 })).toThrow(/maxElapsedMs/);
  });

  it('throws when maxEstimatedCostUsd is exceeded', () => {
    const controller = new BudgetController({ ...defaultBudgetLimits(), maxEstimatedCostUsd: 1 });
    controller.record({ estimatedCostUsd: 0.75 });
    expect(() => controller.record({ estimatedCostUsd: 0.5 })).toThrow(/maxEstimatedCostUsd/);
  });

  it('tags budget errors with kind budget-exceeded', () => {
    const controller = new BudgetController({ ...defaultBudgetLimits(), maxToolCalls: 1 });
    try {
      controller.record({ toolCalls: 5 });
      expect.unreachable('expected BudgetError');
    } catch (error) {
      expect(error).toBeInstanceOf(BudgetError);
      expect((error as BudgetError).kind).toBe('budget-exceeded');
    }
  });

  describe('delegation depth', () => {
    it('allows depth 1 and rejects deeper delegation', () => {
      const controller = new BudgetController();
      expect(() => controller.assertDelegationDepth(0)).not.toThrow();
      expect(() => controller.assertDelegationDepth(1)).not.toThrow();
      expect(() => controller.assertDelegationDepth(2)).toThrow(/only the Workspace Lead may/);
    });

    it('rejects negative and non-integer depths', () => {
      const controller = new BudgetController();
      expect(() => controller.assertDelegationDepth(-1)).toThrow(/non-negative integer/);
      expect(() => controller.assertDelegationDepth(1.5)).toThrow(/non-negative integer/);
    });

    it('tags depth errors with kind delegation-depth', () => {
      const controller = new BudgetController();
      try {
        controller.assertDelegationDepth(2);
        expect.unreachable('expected BudgetError');
      } catch (error) {
        expect((error as BudgetError).kind).toBe('delegation-depth');
      }
    });
  });
});
