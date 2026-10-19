import { describe, expect, it } from 'vitest';
import {
  BudgetController,
  BudgetError,
  MAX_DELEGATION_DEPTH,
  defaultBudgetLimits,
  parseBudgetLimits,
  resolveBudgetLimits,
} from '../../src/orchestration/budget-controller.js';
import { BudgetLimitation } from '../../src/schemas/run-record.js';

const fixedNow = (): Date => new Date('2026-10-12T12:00:00.000Z');

function budgetErrorOf(action: () => unknown): BudgetError {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(BudgetError);
    return error as BudgetError;
  }
  return expect.unreachable('expected BudgetError');
}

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

  it('rejects research rounds outside 1 to 64 or not whole', () => {
    for (const rounds of [0, 65, 1.5]) {
      expect(() =>
        parseBudgetLimits({ ...defaultBudgetLimits(), maxResearchRounds: rounds }),
      ).toThrow(/maxResearchRounds/);
    }
  });

  it('rejects a missing limit', () => {
    const { maxToolCalls: _omitted, ...incomplete } = defaultBudgetLimits();
    expect(() => parseBudgetLimits(incomplete)).toThrow(/maxToolCalls/);
  });
});

describe('resolveBudgetLimits', () => {
  it('returns the defaults when there are no overrides', () => {
    expect(resolveBudgetLimits()).toEqual(defaultBudgetLimits());
    expect(resolveBudgetLimits({})).toEqual(defaultBudgetLimits());
  });

  it('merges a partial override onto the defaults', () => {
    expect(resolveBudgetLimits({ maxToolCalls: 500, maxEstimatedCostUsd: 2.5 })).toEqual({
      ...defaultBudgetLimits(),
      maxToolCalls: 500,
      maxEstimatedCostUsd: 2.5,
    });
  });

  it('treats an undefined override as keeping the default', () => {
    expect(resolveBudgetLimits({ maxTokens: undefined })).toEqual(defaultBudgetLimits());
  });

  it('rejects invalid overrides', () => {
    const invalid: unknown[] = [
      { maxTokens: 0 },
      { maxToolCalls: 2.5 },
      { maxEstimatedCostUsd: -1 },
      { maxResearchRounds: 65 },
      { maxTokens: '100' },
      { extra: 1 },
      null,
      'cheap',
    ];
    for (const overrides of invalid) {
      const error = budgetErrorOf(() => resolveBudgetLimits(overrides));
      expect(error.kind).toBe('validation-failed');
    }
  });

  it('keeps delegation depth fixed at one level', () => {
    expect(() => resolveBudgetLimits({ maxDelegationDepth: 2 })).toThrow(/exactly 1/);
    expect(resolveBudgetLimits({ maxDelegationDepth: 1 }).maxDelegationDepth).toBe(1);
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

  describe('research rounds', () => {
    it('counts rounds up to the limit and refuses the next one', () => {
      const controller = new BudgetController({ ...defaultBudgetLimits(), maxResearchRounds: 2 });
      expect(controller.researchRounds).toBe(0);
      expect(controller.startRound()).toBe(1);
      expect(controller.startRound()).toBe(2);
      const error = budgetErrorOf(() => controller.startRound());
      expect(error.kind).toBe('budget-exceeded');
      expect(error.message).toMatch(/maxResearchRounds/);
      expect(error.limitation).toMatchObject({
        limit: 'maxResearchRounds',
        limitValue: 2,
        observed: 3,
      });
      // The refused round was never started.
      expect(controller.researchRounds).toBe(2);
    });
  });

  describe('remaining', () => {
    it('starts at the limits and goes down as usage is recorded', () => {
      const limits = defaultBudgetLimits();
      const controller = new BudgetController(limits);
      expect(controller.remaining()).toEqual({
        maxResearchRounds: limits.maxResearchRounds,
        maxTokens: limits.maxTokens,
        maxToolCalls: limits.maxToolCalls,
        maxElapsedMs: limits.maxElapsedMs,
        maxEstimatedCostUsd: limits.maxEstimatedCostUsd,
      });
      controller.startRound();
      controller.record({
        inputTokens: 1_000,
        outputTokens: 500,
        toolCalls: 7,
        elapsedMs: 2_000,
        estimatedCostUsd: 0.1,
      });
      expect(controller.remaining()).toEqual({
        maxResearchRounds: limits.maxResearchRounds - 1,
        maxTokens: limits.maxTokens - 1_500,
        maxToolCalls: limits.maxToolCalls - 7,
        maxElapsedMs: limits.maxElapsedMs - 2_000,
        maxEstimatedCostUsd: 24.9,
      });
    });

    it('never goes below zero', () => {
      const controller = new BudgetController({ ...defaultBudgetLimits(), maxToolCalls: 3 });
      expect(() => controller.record({ toolCalls: 10 })).toThrow();
      expect(controller.remaining().maxToolCalls).toBe(0);
    });
  });

  describe('limitation records', () => {
    it('has no limitation while within budget', () => {
      const controller = new BudgetController();
      controller.record({ toolCalls: 1 });
      expect(controller.exhaustion).toBeUndefined();
    });

    it('creates a schema-valid record naming the limit, totals and time', () => {
      const controller = new BudgetController(
        { ...defaultBudgetLimits(), maxToolCalls: 3 },
        { now: fixedNow },
      );
      controller.startRound();
      controller.record({ toolCalls: 2, inputTokens: 40 });
      const error = budgetErrorOf(() => controller.record({ toolCalls: 2 }));

      const limitation = BudgetLimitation.parse(error.limitation);
      expect(limitation).toEqual({
        kind: 'budget-limit-reached',
        limit: 'maxToolCalls',
        limitValue: 3,
        observed: 4,
        totals: {
          researchRounds: 1,
          inputTokens: 40,
          outputTokens: 0,
          toolCalls: 4,
          elapsedMs: 0,
          estimatedCostUsd: 0,
        },
        message: error.message,
        occurredAt: '2026-10-12T12:00:00.000Z',
      });
      expect(controller.exhaustion).toEqual(limitation);
    });

    it('records the cost limit', () => {
      const controller = new BudgetController({ ...defaultBudgetLimits(), maxEstimatedCostUsd: 1 });
      const error = budgetErrorOf(() => controller.record({ estimatedCostUsd: 1.25 }));
      expect(error.limitation).toMatchObject({
        limit: 'maxEstimatedCostUsd',
        limitValue: 1,
        observed: 1.25,
      });
    });

    it('stops additional work once a limit is reached', () => {
      const controller = new BudgetController({ ...defaultBudgetLimits(), maxTokens: 100 });
      expect(() => controller.record({ outputTokens: 150 })).toThrow(/maxTokens/);
      const first = controller.exhaustion;

      // No new round may start, and any further usage is refused.
      const roundError = budgetErrorOf(() => controller.startRound());
      expect(roundError.kind).toBe('budget-exceeded');
      expect(roundError.message).toMatch(/budget exhausted by "maxTokens"/);
      expect(roundError.limitation).toEqual(first);
      expect(controller.researchRounds).toBe(0);
      expect(() => controller.record({ toolCalls: 1 })).toThrow(/maxTokens/);

      // The first limit reached stays the reason the run stopped.
      expect(controller.exhaustion).toEqual(first);
    });

    it('still counts usage recorded after the round limit stops the run', () => {
      const controller = new BudgetController({
        ...defaultBudgetLimits(),
        maxResearchRounds: 1,
        maxToolCalls: 10,
      });
      controller.startRound();
      expect(() => controller.startRound()).toThrow(/maxResearchRounds/);
      const first = controller.exhaustion;

      // Work already running when the run stopped is still counted...
      expect(controller.record({ toolCalls: 3 }).toolCalls).toBe(3);
      // ...until it crosses a usage limit.
      expect(() => controller.record({ toolCalls: 8 })).toThrow(/maxToolCalls/);
      expect(controller.exhaustion).toEqual(first);
    });

    it('does not create a limitation for a delegation-depth violation', () => {
      const controller = new BudgetController();
      expect(() => controller.assertDelegationDepth(2)).toThrow();
      expect(controller.exhaustion).toBeUndefined();
    });
  });

  describe('resumeFrom', () => {
    it('starts at zero without saved state', () => {
      expect(new BudgetController().resumeState()).toEqual({
        totals: {
          researchRounds: 0,
          inputTokens: 0,
          outputTokens: 0,
          toolCalls: 0,
          elapsedMs: 0,
          estimatedCostUsd: 0,
        },
      });
    });

    it('continues one budget across controllers', () => {
      const limits = { ...defaultBudgetLimits(), maxResearchRounds: 2, maxToolCalls: 10 };
      const first = new BudgetController(limits);
      first.startRound();
      first.record({ toolCalls: 6, inputTokens: 40, elapsedMs: 500 });

      const second = new BudgetController(limits, { resumeFrom: first.resumeState() });
      expect(second.researchRounds).toBe(1);
      expect(second.snapshot()).toEqual(first.snapshot());
      expect(second.remaining()).toEqual(first.remaining());

      expect(second.startRound()).toBe(2);
      expect(() => second.startRound()).toThrow(/maxResearchRounds/);
      expect(() => second.record({ toolCalls: 5 })).toThrow(/maxToolCalls/);
    });

    it('keeps an exhausted run stopped', () => {
      const limits = { ...defaultBudgetLimits(), maxTokens: 100 };
      const first = new BudgetController(limits, { now: fixedNow });
      expect(() => first.record({ outputTokens: 150 })).toThrow(/maxTokens/);

      const saved = first.resumeState();
      expect(saved.exhaustion).toEqual(first.exhaustion);
      const second = new BudgetController(limits, { resumeFrom: saved });
      expect(second.exhaustion).toEqual(first.exhaustion);
      const error = budgetErrorOf(() => second.startRound());
      expect(error.kind).toBe('budget-exceeded');
      expect(error.message).toMatch(/budget exhausted by "maxTokens"/);
    });

    it('survives a JSON round trip', () => {
      const first = new BudgetController(defaultBudgetLimits(), { now: fixedNow });
      first.startRound();
      first.record({ toolCalls: 3, estimatedCostUsd: 0.25 });
      const saved = JSON.parse(JSON.stringify(first.resumeState())) as ReturnType<
        BudgetController['resumeState']
      >;
      const second = new BudgetController(defaultBudgetLimits(), { resumeFrom: saved });
      expect(second.resumeState()).toEqual(first.resumeState());
    });

    it('rejects malformed saved totals', () => {
      const error = budgetErrorOf(
        () =>
          new BudgetController(defaultBudgetLimits(), {
            resumeFrom: {
              totals: {
                researchRounds: -1,
                inputTokens: 0,
                outputTokens: 0,
                toolCalls: 0,
                elapsedMs: 0,
                estimatedCostUsd: 0,
              },
            },
          }),
      );
      expect(error.kind).toBe('validation-failed');
      expect(error.message).toMatch(/invalid resumeFrom totals: researchRounds/);
    });

    it('rejects saved totals over a limit that carry no exhaustion record', () => {
      const error = budgetErrorOf(
        () =>
          new BudgetController(
            { ...defaultBudgetLimits(), maxToolCalls: 10 },
            {
              resumeFrom: {
                totals: {
                  researchRounds: 1,
                  inputTokens: 0,
                  outputTokens: 0,
                  toolCalls: 11,
                  elapsedMs: 0,
                  estimatedCostUsd: 0,
                },
              },
            },
          ),
      );
      expect(error.kind).toBe('validation-failed');
      expect(error.message).toMatch(/already exceed maxToolCalls but carry no exhaustion record/);
    });

    it('rejects a malformed exhaustion record', () => {
      const saved = new BudgetController().resumeState();
      const error = budgetErrorOf(
        () =>
          new BudgetController(defaultBudgetLimits(), {
            resumeFrom: {
              ...saved,
              exhaustion: { kind: 'budget-limit-reached' } as BudgetLimitation,
            },
          }),
      );
      expect(error.kind).toBe('validation-failed');
      expect(error.message).toMatch(/invalid resumeFrom exhaustion/);
    });
  });
});
