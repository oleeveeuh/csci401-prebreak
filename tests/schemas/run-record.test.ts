import { describe, expect, it } from 'vitest';
import {
  BudgetLimitation,
  BudgetLimitName,
  BudgetLimits,
  RunRecord,
} from '../../src/schemas/run-record.js';
import { defaultBudgetLimits } from '../../src/orchestration/budget-controller.js';

function limitation(): BudgetLimitation {
  return {
    kind: 'budget-limit-reached',
    limit: 'maxToolCalls',
    limitValue: 3,
    observed: 4,
    totals: {
      researchRounds: 1,
      inputTokens: 0,
      outputTokens: 0,
      toolCalls: 4,
      elapsedMs: 10,
      estimatedCostUsd: 0,
    },
    message: 'budget limit "maxToolCalls" exceeded',
    occurredAt: '2026-10-12T12:00:00.000Z',
  };
}

function runRecord(): Record<string, unknown> {
  return {
    recordVersion: 1,
    runId: 'run-1',
    projectId: 'project-1',
    workspaceFormatVersion: '1',
    status: 'completed',
    startedAt: '2026-10-12T12:00:00.000Z',
    harness: { packageName: '@deepseek-ai/dsh', packageVersion: '0.1.5-rc.2', profile: 'sdk' },
    limits: defaultBudgetLimits(),
  };
}

describe('BudgetLimitName', () => {
  it('names exactly the budget limits', () => {
    expect(BudgetLimitName.options).toEqual(Object.keys(BudgetLimits.shape));
  });
});

describe('BudgetLimitation', () => {
  it('accepts a complete record', () => {
    expect(BudgetLimitation.parse(limitation())).toEqual(limitation());
  });

  it('rejects an unknown limit name', () => {
    expect(() => BudgetLimitation.parse({ ...limitation(), limit: 'maxPages' })).toThrow();
  });

  it('requires the totals and a timestamp', () => {
    const { totals: _totals, ...noTotals } = limitation();
    expect(() => BudgetLimitation.parse(noTotals)).toThrow();
    expect(() => BudgetLimitation.parse({ ...limitation(), occurredAt: 'yesterday' })).toThrow();
  });
});

describe('RunRecord limitations', () => {
  it('parses a record written before limitations existed', () => {
    expect(RunRecord.parse(runRecord()).limitations).toEqual([]);
  });

  it('keeps the limitation of a budget-exhausted run', () => {
    const record = RunRecord.parse({
      ...runRecord(),
      status: 'budget-exhausted',
      limitations: [limitation()],
    });
    expect(record.limitations).toEqual([limitation()]);
  });
});
