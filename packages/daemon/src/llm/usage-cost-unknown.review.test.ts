import { describe, expect, test } from 'vitest';
import { TaskBudgetTracker } from './usage.js';

const BASE_TIME = Date.parse('2026-12-25T12:00:00.000Z');

describe('task cost admission with prior unknown cost', () => {
  test('refuses a dispatch when earlier usage has unknown cost under a cost budget', () => {
    const tracker = new TaskBudgetTracker({
      budget: { maxWallMs: 60_000, maxCostUsd: 1 },
      deadlineAt: new Date(BASE_TIME + 60_000).toISOString(),
      acceptedAtMs: BASE_TIME,
      clock: () => BASE_TIME,
      initialUsage: {
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
        costUsd: null,
        costKnown: false,
      },
    });
    const error = tracker.checkRemainingCost();
    expect(error?.code).toBe('llm_budget_exhausted');
    expect(error?.message).toContain('unknown');
  });
});
