import { describe, expect, test } from 'vitest';
import type { TaskRecord, TaskUsage } from '@ophinion/protocol/llm/descriptor';
import {
  PeriodSpendTracker,
  TaskBudgetTracker,
  aggregateTaskUsage,
  budgetRequiresKnownCost,
  buildTaskUsage,
  calculateCost,
  estimateMessagesTokens,
  estimateTextTokens,
  localDayKey,
  outputTokenAllowance,
  resolveDeadlineMs,
  supportsCostBudget,
  sumTaskSpendForPeriod,
  type ProviderUsageReport,
} from './usage.js';

const BASE_TIME = Date.parse('2026-01-01T12:00:00.000Z');

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function makeTask(overrides: Partial<TaskRecord> & { id: string }): TaskRecord {
  const finishedAt = overrides.finishedAt ?? iso(BASE_TIME);
  const base: TaskRecord = {
    id: overrides.id,
    callerId: 'caller-1',
    idempotencyKey: `key-${overrides.id}`,
    payloadHash: `hash-${overrides.id}`,
    purpose: 'grading',
    request: { purpose: 'grading', messages: [{ role: 'user', content: 'x' }] },
    routeSnapshot: {
      configId: 'config-1',
      providerType: 'openai-compatible',
      model: 'model-1',
      toolPolicy: { preapproved: [], unmatched: 'deny' },
      fallbacks: [],
    },
    budget: { maxWallMs: 60_000 },
    deadlineAt: iso(BASE_TIME + 60_000),
    status: 'succeeded',
    attempts: 1,
    createdAt: finishedAt,
    startedAt: finishedAt,
    finishedAt,
    result: null,
    error: null,
    usage: null,
    toolCalls: { total: 0, events: [] },
    permissionSummary: { requested: 0, allowed: 0, denied: 0, timedOut: 0 },
    workspaceId: null,
    schemaVersion: 1,
  };
  return { ...base, ...overrides };
}

function taskUsage(overrides: Partial<TaskUsage>): TaskUsage {
  return {
    inputTokens: 100,
    outputTokens: 50,
    totalTokens: 150,
    costUsd: 0.001,
    costKnown: true,
    ...overrides,
  };
}

describe('budgets and token estimates', () => {
  test('estimates tokens deterministically for text, messages and images', () => {
    expect(estimateTextTokens('')).toBe(0);
    expect(estimateTextTokens('abcd')).toBe(1);
    expect(estimateTextTokens('abcde')).toBe(2);
    const messages = [
      { role: 'system' as const, content: 'abcd' },
      {
        role: 'user' as const,
        content: 'abcd'.repeat(2),
        images: [{ mimeType: 'image/png', dataBase64: 'AAAA' }],
      },
    ];
    expect(estimateMessagesTokens(messages)).toBe(4 + 1 + 4 + 2 + 1000);
    expect(estimateMessagesTokens([{ role: 'user', content: 'hi', name: 'abcd' }])).toBe(4 + 1 + 1);
  });

  test('resolves effective deadline as the earlier of deadlineAt and acceptedAt + maxWallMs', () => {
    expect(
      resolveDeadlineMs({
        deadlineAt: iso(BASE_TIME + 10_000),
        maxWallMs: 5000,
        acceptedAtMs: BASE_TIME,
      }),
    ).toBe(BASE_TIME + 5000);
    expect(
      resolveDeadlineMs({
        deadlineAt: iso(BASE_TIME + 2000),
        maxWallMs: 5000,
        acceptedAtMs: BASE_TIME,
      }),
    ).toBe(BASE_TIME + 2000);
    expect(() =>
      resolveDeadlineMs({
        deadlineAt: 'not-a-date',
        maxWallMs: 5000,
        acceptedAtMs: BASE_TIME,
      }),
    ).toThrow(RangeError);
    expect(() =>
      resolveDeadlineMs({
        deadlineAt: iso(BASE_TIME),
        maxWallMs: 0,
        acceptedAtMs: BASE_TIME,
      }),
    ).toThrow(RangeError);
  });

  test('wall deadline includes permission waits and reports llm_timeout', async () => {
    let now = BASE_TIME;
    const tracker = new TaskBudgetTracker({
      budget: { maxWallMs: 1000 },
      deadlineAt: iso(BASE_TIME + 10_000),
      acceptedAtMs: BASE_TIME,
      clock: () => now,
    });
    expect(tracker.deadlineMs).toBe(BASE_TIME + 1000);
    expect(tracker.remainingWallMs()).toBe(1000);
    expect(tracker.checkDeadline()).toBeNull();
    const firstWait = tracker.waitForPermission(async (remainingMs) => {
      expect(remainingMs).toBe(1000);
      now += 600;
      return 600;
    });
    await expect(firstWait).resolves.toBeNull();
    expect(tracker.permissionWaitDurationMs).toBe(600);
    expect(tracker.remainingWallMs()).toBe(400);

    const timedOut = await tracker.waitForPermission(async () => {
      now += 500;
      return 500;
    });
    expect(timedOut?.code).toBe('llm_timeout');
    expect(tracker.permissionWaitDurationMs).toBe(1100);
    expect(tracker.checkDeadline()?.code).toBe('llm_timeout');
    expect(tracker.remainingWallMs()).toBe(0);
  });

  test('enforces input, output and cumulative token caps across attempts', () => {
    const tracker = new TaskBudgetTracker({
      budget: { maxWallMs: 60_000, maxInputTokens: 100, maxOutputTokens: 50 },
      deadlineAt: iso(BASE_TIME + 60_000),
      acceptedAtMs: BASE_TIME,
      clock: () => BASE_TIME,
    });
    expect(tracker.checkInputTokens(100)).toBeNull();
    expect(tracker.checkInputTokens(101)?.code).toBe('llm_budget_exhausted');
    expect(tracker.checkOutputTokens(50)).toBeNull();
    expect(tracker.checkOutputTokens(51)?.code).toBe('llm_budget_exhausted');

    const first = tracker.recordAttemptUsage({ inputTokens: 60, outputTokens: 20 });
    expect(first.error).toBeNull();
    expect(first.exceeded).toBeNull();
    expect(tracker.remainingInputTokens).toBe(40);
    expect(tracker.remainingOutputTokens).toBe(30);

    const second = tracker.recordAttemptUsage({ inputTokens: 50, outputTokens: 10 });
    expect(second.exceeded).toBe('input_tokens');
    expect(second.error?.code).toBe('llm_budget_exhausted');

    const outputTracker = new TaskBudgetTracker({
      budget: { maxWallMs: 60_000, maxOutputTokens: 50 },
      deadlineAt: iso(BASE_TIME + 60_000),
      acceptedAtMs: BASE_TIME,
      clock: () => BASE_TIME,
    });
    outputTracker.recordAttemptUsage({ inputTokens: 10, outputTokens: 40 });
    const third = outputTracker.recordAttemptUsage({
      inputTokens: 10,
      outputTokens: 20,
    });
    expect(third.exceeded).toBe('output_tokens');
    expect(third.error?.code).toBe('llm_budget_exhausted');
  });

  test('refuses zero remaining output and never clamps an exhausted allowance', () => {
    const tracker = new TaskBudgetTracker({
      budget: { maxWallMs: 60_000, maxOutputTokens: 10 },
      deadlineAt: iso(BASE_TIME + 60_000),
      acceptedAtMs: BASE_TIME,
      clock: () => BASE_TIME,
    });
    expect(tracker.checkRemainingOutput()).toBeNull();
    expect(outputTokenAllowance(tracker, 64)).toBe(10);
    tracker.recordAttemptUsage({ inputTokens: 1, outputTokens: 10 });
    expect(tracker.remainingOutputTokens).toBe(0);
    expect(tracker.checkRemainingOutput()?.code).toBe('llm_budget_exhausted');
    expect(outputTokenAllowance(tracker, 64)).toBe(0);
    const unlimited = new TaskBudgetTracker({
      budget: { maxWallMs: 60_000 },
      deadlineAt: iso(BASE_TIME + 60_000),
      acceptedAtMs: BASE_TIME,
      clock: () => BASE_TIME,
    });
    expect(unlimited.checkRemainingOutput()).toBeNull();
    expect(outputTokenAllowance(unlimited, 64)).toBe(64);
    expect(outputTokenAllowance(unlimited)).toBeUndefined();

    const costTracker = new TaskBudgetTracker({
      budget: { maxWallMs: 60_000, maxCostUsd: 0.004 },
      deadlineAt: iso(BASE_TIME + 60_000),
      acceptedAtMs: BASE_TIME,
      clock: () => BASE_TIME,
    });
    expect(costTracker.checkRemainingCost()).toBeNull();
    costTracker.recordAttemptUsage({ inputTokens: 1, outputTokens: 1, reportedCostUsd: 0.004 });
    expect(costTracker.checkRemainingCost()?.code).toBe('llm_budget_exhausted');
  });

  test('records provider-reported and configured cost, marking unknown cost as unknown', () => {
    expect(
      calculateCost({
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        pricing: { inputPerMillion: 2, outputPerMillion: 8 },
      }),
    ).toEqual({ costUsd: 10, costKnown: true });
    expect(
      calculateCost({
        inputTokens: 100,
        outputTokens: 50,
        reportedCostUsd: 0.25,
        pricing: { inputPerMillion: 2, outputPerMillion: 8 },
      }),
    ).toEqual({ costUsd: 0.25, costKnown: true });
    expect(calculateCost({ inputTokens: 100, outputTokens: 50 })).toEqual({
      costUsd: null,
      costKnown: false,
    });
    expect(
      calculateCost({
        inputTokens: 100,
        outputTokens: 50,
        pricing: { inputPerMillion: 2 },
      }),
    ).toEqual({ costUsd: null, costKnown: false });
    expect(
      calculateCost({
        inputTokens: 0,
        outputTokens: 0,
        pricing: { inputPerMillion: 2, outputPerMillion: 8 },
      }),
    ).toEqual({ costUsd: 0, costKnown: true });

    const priced = buildTaskUsage(
      { inputTokens: 1000, outputTokens: 500 },
      { inputPerMillion: 1, outputPerMillion: 2 },
    );
    expect(priced).toMatchObject({
      inputTokens: 1000,
      outputTokens: 500,
      totalTokens: 1500,
      costUsd: 0.002,
      costKnown: true,
    });
    const unknown = buildTaskUsage({ inputTokens: 10, outputTokens: 5 });
    expect(unknown.costKnown).toBe(false);
    expect(unknown.costUsd).toBeNull();
    expect(unknown.totalTokens).toBe(15);
  });

  test('aggregates usage without converting unknown cost to zero', () => {
    const known1 = taskUsage({ costUsd: 0.1 });
    const known2 = taskUsage({ costUsd: 0.2, inputTokens: 10, outputTokens: 20, totalTokens: 30 });
    expect(aggregateTaskUsage([known1, known2])).toEqual({
      inputTokens: 110,
      outputTokens: 70,
      totalTokens: 180,
      costUsd: 0.30000000000000004,
      costKnown: true,
    });
    const withUnknown = aggregateTaskUsage([
      known1,
      taskUsage({ costUsd: null, costKnown: false }),
    ]);
    expect(withUnknown.costKnown).toBe(false);
    expect(withUnknown.costUsd).toBeNull();
    expect(withUnknown.inputTokens).toBe(200);
    expect(aggregateTaskUsage([]).costKnown).toBe(false);
  });

  test('cost-budget routing accepts only known cost reporting or complete pricing', () => {
    const budget = { maxWallMs: 1000, maxCostUsd: 1 };
    expect(budgetRequiresKnownCost(budget)).toBe(true);
    expect(budgetRequiresKnownCost({ maxWallMs: 1000 })).toBe(false);
    expect(supportsCostBudget({ budget: { maxWallMs: 1000 } })).toBe(true);
    expect(supportsCostBudget({ budget, costReporting: true })).toBe(true);
    expect(supportsCostBudget({ budget, costReporting: false })).toBe(false);
    expect(
      supportsCostBudget({
        budget,
        pricing: { inputPerMillion: 1, outputPerMillion: 2 },
      }),
    ).toBe(true);
    expect(supportsCostBudget({ budget, pricing: { inputPerMillion: 1 } })).toBe(false);
    expect(
      supportsCostBudget({
        budget,
        model: { pricing: { inputPerMillion: 1, outputPerMillion: 2 }, costReporting: false },
      }),
    ).toBe(true);
    expect(supportsCostBudget({ budget, model: {} })).toBe(false);
  });

  test('fails a cost budget when usage cost is unknown or exceeds the cap', () => {
    const unknownTracker = new TaskBudgetTracker({
      budget: { maxWallMs: 60_000, maxCostUsd: 1 },
      deadlineAt: iso(BASE_TIME + 60_000),
      acceptedAtMs: BASE_TIME,
      clock: () => BASE_TIME,
    });
    const unknownUpdate = unknownTracker.recordAttemptUsage({
      inputTokens: 10,
      outputTokens: 5,
    } satisfies ProviderUsageReport);
    expect(unknownUpdate.exceeded).toBe('cost');
    expect(unknownUpdate.error?.code).toBe('llm_budget_exhausted');
    expect(unknownUpdate.totals.costKnown).toBe(false);
    expect(unknownUpdate.totals.costUsd).toBeNull();

    const tracker = new TaskBudgetTracker({
      budget: { maxWallMs: 60_000, maxCostUsd: 0.5 },
      deadlineAt: iso(BASE_TIME + 60_000),
      acceptedAtMs: BASE_TIME,
      clock: () => BASE_TIME,
    });
    const ok = tracker.recordAttemptUsage({
      inputTokens: 10,
      outputTokens: 5,
      reportedCostUsd: 0.4,
    });
    expect(ok.error).toBeNull();
    expect(ok.totals.costUsd).toBeCloseTo(0.4);
    const over = tracker.recordAttemptUsage({
      inputTokens: 10,
      outputTokens: 5,
      reportedCostUsd: 0.2,
    });
    expect(over.exceeded).toBe('cost');
    expect(over.error?.code).toBe('llm_budget_exhausted');
    expect(over.totals.costUsd).toBeCloseTo(0.6);
  });
});

describe('PeriodSpendTracker', () => {
  test('aggregates known spend, counts unknown cost separately and resets on day rollover', () => {
    let now = new Date(2026, 0, 1, 12).getTime();
    const tracker = new PeriodSpendTracker({
      config: { period: 'daily', capUsd: 1 },
      clock: () => now,
    });
    expect(tracker.canStart()).toBe(true);
    expect(tracker.checkCanStart()).toBeNull();
    const first = tracker.recordCost({ costUsd: 0.6, costKnown: true });
    expect(first.crossedCap).toBe(false);
    expect(first.snapshot.knownSpendUsd).toBeCloseTo(0.6);
    const unknown = tracker.recordCost({ costUsd: null, costKnown: false });
    expect(unknown.crossedCap).toBe(false);
    expect(unknown.snapshot.knownSpendUsd).toBeCloseTo(0.6);
    expect(unknown.snapshot.unknownCostCalls).toBe(1);
    const crossing = tracker.recordCost({ costUsd: 0.5, costKnown: true });
    expect(crossing.crossedCap).toBe(true);
    expect(crossing.capReached).toBe(true);
    expect(crossing.snapshot.knownSpendUsd).toBeCloseTo(1.1);
    expect(crossing.snapshot.overshootUsd).toBeCloseTo(0.1);
    expect(tracker.canStart()).toBe(false);
    expect(tracker.checkCanStart()?.code).toBe('llm_budget_exhausted');

    tracker.setCap(2);
    expect(tracker.canStart()).toBe(true);
    expect(tracker.checkCanStart()).toBeNull();

    now = new Date(2026, 0, 2, 0, 1).getTime();
    const reset = tracker.snapshot();
    expect(reset.knownSpendUsd).toBe(0);
    expect(reset.unknownCostCalls).toBe(0);
    expect(reset.capReached).toBe(false);
    expect(tracker.canStart()).toBe(true);
    expect(tracker.checkCanStart()).toBeNull();
  });

  test('bounds in-flight overshoot with reservations', () => {
    const now = new Date(2026, 0, 1, 9).getTime();
    const tracker = new PeriodSpendTracker({
      config: { period: 'daily', capUsd: 1 },
      clock: () => now,
    });
    const first = tracker.reserve(0.6, now);
    expect(first.ok).toBe(true);
    const second = tracker.reserve(0.6, now);
    expect(second.ok).toBe(true);
    const third = tracker.reserve(0.1, now);
    expect(third.ok).toBe(false);
    expect(third.error?.code).toBe('llm_budget_exhausted');
    expect(tracker.snapshot().reservedUsd).toBeCloseTo(1.2);
    const settled = tracker.settle(second.reservation?.id ?? -1, {
      costUsd: 0.7,
      costKnown: true,
    });
    expect(settled.snapshot.knownSpendUsd).toBeCloseTo(0.7);
    expect(settled.snapshot.reservedUsd).toBeCloseTo(0.6);
    const settledFirst = tracker.settle(first.reservation?.id ?? -1, {
      costUsd: 0.5,
      costKnown: true,
    });
    expect(settledFirst.crossedCap).toBe(true);
    expect(settledFirst.snapshot.knownSpendUsd).toBeCloseTo(1.2);
    expect(settledFirst.snapshot.overshootUsd).toBeCloseTo(0.2);
    expect(tracker.reserve(0.1, now).ok).toBe(false);
  });

  test('sums retained task spend for a local calendar day and counts unknown usage', () => {
    const dayOne = new Date(2026, 0, 1, 12).getTime();
    const dayTwo = new Date(2026, 0, 2, 12).getTime();
    expect(localDayKey(dayOne)).not.toBe(localDayKey(dayTwo));
    const tasks = [
      makeTask({
        id: 'a',
        finishedAt: iso(dayOne),
        usage: taskUsage({ costUsd: 0.25, costKnown: true }),
      }),
      makeTask({
        id: 'b',
        finishedAt: iso(dayOne),
        usage: taskUsage({ costUsd: null, costKnown: false }),
      }),
      makeTask({
        id: 'c',
        finishedAt: iso(dayTwo),
        usage: taskUsage({ costUsd: 5, costKnown: true }),
      }),
      makeTask({ id: 'd', finishedAt: iso(dayOne), usage: null }),
    ];
    const spend = sumTaskSpendForPeriod(tasks, dayOne);
    expect(spend.periodKey).toBe(localDayKey(dayOne));
    expect(spend.knownSpendUsd).toBeCloseTo(0.25);
    expect(spend.unknownCostCalls).toBe(1);
    expect(spend.taskCount).toBe(2);

    const tracker = new PeriodSpendTracker({
      config: { period: 'daily', capUsd: 1 },
      clock: () => dayOne,
    });
    const snapshot = tracker.rebuildFromTasks(tasks, dayOne);
    expect(snapshot.knownSpendUsd).toBeCloseTo(0.25);
    expect(snapshot.unknownCostCalls).toBe(1);
    expect(snapshot.remainingUsd).toBeCloseTo(0.75);
  });

  test('syncs durable period totals before admission and honours the latest cap', () => {
    const now = new Date(2026, 0, 1, 10).getTime();
    const tracker = new PeriodSpendTracker({
      config: { period: 'daily', capUsd: 0.005 },
      clock: () => now,
    });
    tracker.syncPeriodTotals({ knownSpendUsd: 0.007, unknownCostCalls: 2 }, now);
    expect(tracker.snapshot().knownSpendUsd).toBeCloseTo(0.007);
    expect(tracker.snapshot().unknownCostCalls).toBe(2);
    expect(tracker.checkCanStart(now)?.code).toBe('llm_budget_exhausted');
    tracker.setCap(0.008, now);
    expect(tracker.checkCanStart(now)).toBeNull();
    tracker.syncPeriodTotals({ knownSpendUsd: 0, unknownCostCalls: 0 }, now + 24 * 60 * 60 * 1000);
    const rolled = tracker.snapshot(now + 24 * 60 * 60 * 1000);
    expect(rolled.knownSpendUsd).toBe(0);
    expect(rolled.unknownCostCalls).toBe(0);
  });

  test('unknown cost does not consume cap and zero cap blocks new starts', () => {
    const now = new Date(2026, 0, 1, 10).getTime();
    const tracker = new PeriodSpendTracker({
      config: { period: 'daily', capUsd: 0 },
      clock: () => now,
    });
    expect(tracker.canStart()).toBe(false);
    expect(tracker.checkCanStart()?.code).toBe('llm_budget_exhausted');
    const zero = new PeriodSpendTracker({
      config: { period: 'daily', capUsd: 0.01 },
      clock: () => now,
    });
    zero.recordCost({ costUsd: null, costKnown: false });
    expect(zero.snapshot().knownSpendUsd).toBe(0);
    expect(zero.snapshot().unknownCostCalls).toBe(1);
    expect(zero.canStart()).toBe(true);
  });
});
