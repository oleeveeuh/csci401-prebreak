import { describe, expect, it } from 'vitest';
import { clampElapsed } from '../../src/harness/deepseek-adapter.js';
import type { UsageSnapshot } from '../../src/harness/types.js';

const base: UsageSnapshot = { toolCalls: 2, elapsedMs: 0 };

describe('clampElapsed', () => {
  it('sets elapsedLimitExceeded and leaves elapsedMs untouched when limit is exceeded', () => {
    const result = clampElapsed({ ...base, elapsedMs: 5000 }, { maxElapsedMs: 1000 });
    expect(result.elapsedLimitExceeded).toBe(true);
    expect(result.elapsedMs).toBe(5000);
  });

  it('sets no flag and leaves elapsedMs untouched when limit is not exceeded', () => {
    const result = clampElapsed({ ...base, elapsedMs: 500 }, { maxElapsedMs: 1000 });
    expect(result.elapsedLimitExceeded).toBeUndefined();
    expect(result.elapsedMs).toBe(500);
  });

  it('never flags when maxElapsedMs is 0 (limit disabled)', () => {
    const result = clampElapsed({ ...base, elapsedMs: 9999 }, { maxElapsedMs: 0 });
    expect(result.elapsedLimitExceeded).toBeUndefined();
    expect(result.elapsedMs).toBe(9999);
  });
});
