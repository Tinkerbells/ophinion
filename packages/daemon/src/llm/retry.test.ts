import { describe, expect, test } from 'vitest';
import type { LlmErrorEnvelope } from '@ophinion/protocol/llm/descriptor';
import { createLlmErrorEnvelope } from '@ophinion/protocol/llm/errors';
import {
  RetryController,
  isRetryableWorkspaceFresh,
  isTransientFailure,
  isTransientHttpStatus,
  workspaceRetryMode,
  type RetryScheduler,
} from './retry.js';

const BASE_TIME = Date.parse('2026-01-01T12:00:00.000Z');
const DEADLINE = new Date(BASE_TIME + 10_000).toISOString();

function error(
  code: LlmErrorEnvelope['code'],
  overrides: Partial<LlmErrorEnvelope> = {},
): LlmErrorEnvelope {
  return createLlmErrorEnvelope({
    code,
    message: `${code} failure`,
    ...overrides,
  });
}

class FakeRetryScheduler implements RetryScheduler {
  readonly scheduled = new Map<number, { callback: () => void; delayMs: number }>();
  readonly cleared: number[] = [];
  private nextId = 1;

  setTimeout(callback: () => void, delayMs: number): unknown {
    const id = this.nextId;
    this.nextId += 1;
    this.scheduled.set(id, { callback, delayMs });
    return id;
  }

  clearTimeout(handle: unknown): void {
    const id = handle as number;
    this.cleared.push(id);
    this.scheduled.delete(id);
  }

  run(id: number): void {
    const timer = this.scheduled.get(id);
    this.scheduled.delete(id);
    timer?.callback();
  }
}

describe('retry classification', () => {
  test('classifies transient and non-transient failures', () => {
    expect(isTransientFailure(error('llm_rate_limited'))).toBe(true);
    expect(isTransientFailure(error('llm_unavailable'))).toBe(true);
    expect(isTransientFailure(error('llm_interrupted'))).toBe(true);
    expect(isTransientFailure(error('llm_timeout'), { deadlineRemainingMs: 100 })).toBe(true);
    expect(isTransientFailure(error('llm_timeout'), { deadlineRemainingMs: 0 })).toBe(false);
    expect(isTransientFailure(error('llm_timeout'))).toBe(false);
    expect(isTransientFailure(error('llm_auth_failed'))).toBe(false);
    expect(isTransientFailure(error('invalid_request'))).toBe(false);
    expect(isTransientFailure(error('llm_invalid_output'))).toBe(false);
    expect(isTransientFailure(error('permission_denied'))).toBe(false);
    expect(isTransientFailure(error('llm_unavailable'), { transport: true })).toBe(true);
    expect(isTransientFailure(error('llm_unavailable', { retryable: false }))).toBe(false);
    expect(
      isTransientFailure(error('invalid_request', { retryable: true }), { httpStatus: 503 }),
    ).toBe(true);
    expect(isTransientFailure(error('invalid_request'))).toBe(false);
    expect(isTransientFailure(error('internal', { domainCode: 'network', retryable: true }))).toBe(
      true,
    );
    expect(isTransientHttpStatus(429)).toBe(true);
    expect(isTransientHttpStatus(500)).toBe(true);
    expect(isTransientHttpStatus(503)).toBe(true);
    expect(isTransientHttpStatus(400)).toBe(false);
    expect(isTransientHttpStatus(404)).toBe(false);
  });

  test('workspace retry mode distinguishes ephemeral and shared workspaces', () => {
    expect(workspaceRetryMode({ kind: 'ephemeral' })).toBe('ephemeral');
    expect(workspaceRetryMode({ kind: 'shared', id: 'ws' })).toBe('shared');
    expect(workspaceRetryMode(undefined)).toBe('none');
    expect(isRetryableWorkspaceFresh({ kind: 'ephemeral' })).toBe(true);
    expect(isRetryableWorkspaceFresh({ kind: 'shared', id: 'ws' })).toBe(false);
  });
});

describe('RetryController', () => {
  test('computes bounded exponential backoff with injected jitter and cap', () => {
    const calls: Array<{ delay: number; attempt: number }> = [];
    const controller = new RetryController({
      maxAttempts: 5,
      initialBackoffMs: 1000,
      multiplier: 2,
      maxBackoffMs: 5000,
      random: () => 0.5,
      jitter: (delay, context) => {
        calls.push({ delay, attempt: context.attempt });
        return delay;
      },
      clock: () => BASE_TIME,
    });
    expect(controller.attemptsLimit).toBe(5);
    expect(controller.delayForAttempt(1)).toBe(1000);
    expect(controller.delayForAttempt(2)).toBe(2000);
    expect(controller.delayForAttempt(3)).toBe(4000);
    expect(controller.delayForAttempt(4)).toBe(5000);
    expect(controller.delayForAttempt(10)).toBe(5000);
    expect(calls.map((entry) => entry.attempt)).toEqual([1, 2, 3, 4, 10]);
    expect(() => controller.delayForAttempt(0)).toThrow(RangeError);

    const jittered = new RetryController({
      initialBackoffMs: 1000,
      maxBackoffMs: 1000,
      jitterRatio: 0.5,
      random: () => 0,
      clock: () => BASE_TIME,
    });
    expect(jittered.delayForAttempt(1)).toBe(500);
    const noJitter = new RetryController({
      initialBackoffMs: 1000,
      maxBackoffMs: 1000,
      jitterRatio: 0,
      clock: () => BASE_TIME,
    });
    expect(noJitter.delayForAttempt(1)).toBe(1000);
  });

  test('retries transient failures within attempts and deadline caps', () => {
    const controller = new RetryController({
      maxAttempts: 3,
      initialBackoffMs: 1000,
      multiplier: 2,
      maxBackoffMs: 30_000,
      jitterRatio: 0,
      clock: () => BASE_TIME,
    });
    const decision = controller.decide({
      error: error('llm_rate_limited'),
      attemptsMade: 1,
      deadlineAt: DEADLINE,
      now: BASE_TIME,
    });
    expect(decision).toMatchObject({
      action: 'retry',
      delayMs: 1000,
      nextAttempt: 2,
      workspaceMode: 'none',
      freshWorkspace: true,
      replayTools: false,
      replayPermissions: false,
    });
    const timeoutDecision = controller.decide({
      error: error('llm_timeout'),
      attemptsMade: 1,
      deadlineAt: DEADLINE,
      now: BASE_TIME,
    });
    expect(timeoutDecision.action).toBe('retry');
    const exhausted = controller.decide({
      error: error('llm_unavailable'),
      attemptsMade: 3,
      deadlineAt: DEADLINE,
      now: BASE_TIME,
    });
    expect(exhausted).toMatchObject({ action: 'stop', reason: 'attempts_exhausted' });
    const deadlineTooShort = controller.decide({
      error: error('llm_unavailable'),
      attemptsMade: 1,
      deadlineAt: new Date(BASE_TIME + 500).toISOString(),
      now: BASE_TIME,
    });
    expect(deadlineTooShort).toMatchObject({
      action: 'stop',
      reason: 'backoff_exceeds_deadline',
    });
    const deadlinePassed = controller.decide({
      error: error('llm_timeout'),
      attemptsMade: 1,
      deadlineAt: new Date(BASE_TIME).toISOString(),
      now: BASE_TIME,
    });
    expect(deadlinePassed).toMatchObject({ action: 'stop', reason: 'deadline_exceeded' });
  });

  test('stops immediately on non-transient failures', () => {
    const controller = new RetryController({
      clock: () => BASE_TIME,
      jitterRatio: 0,
    });
    for (const failure of [
      error('llm_auth_failed'),
      error('invalid_request'),
      error('llm_invalid_output'),
      error('permission_denied'),
    ]) {
      const decision = controller.decide({
        error: failure,
        attemptsMade: 1,
        deadlineAt: DEADLINE,
        now: BASE_TIME,
        hasFallback: true,
      });
      expect(decision).toMatchObject({ action: 'stop', reason: 'non_transient' });
      expect(decision.error).toEqual(failure);
    }
  });

  test('allows fallback only before output or tool call and records workspace/replay flags', () => {
    const controller = new RetryController({
      maxAttempts: 2,
      initialBackoffMs: 1000,
      maxBackoffMs: 30_000,
      jitterRatio: 0,
      clock: () => BASE_TIME,
    });
    const base = {
      error: error('llm_unavailable'),
      attemptsMade: 2,
      deadlineAt: DEADLINE,
      now: BASE_TIME,
      hasFallback: true,
      workspace: { kind: 'shared' as const, id: 'ws-1' },
    };
    expect(controller.decide(base)).toMatchObject({
      action: 'fallback',
      reason: 'attempts_exhausted',
      workspaceMode: 'shared',
      freshWorkspace: false,
      replayTools: false,
      replayPermissions: false,
    });
    expect(controller.decide({ ...base, outputEmitted: true })).toMatchObject({
      action: 'stop',
      reason: 'side_effect',
    });
    expect(controller.decide({ ...base, toolCalled: true })).toMatchObject({
      action: 'stop',
      reason: 'side_effect',
    });
    expect(controller.decide({ ...base, permissionInterrupted: true })).toMatchObject({
      action: 'stop',
      reason: 'side_effect',
    });
    expect(controller.decide({ ...base, permissionRequested: true })).toMatchObject({
      action: 'stop',
      reason: 'side_effect',
    });
    expect(controller.decide({ ...base, hasFallback: false })).toMatchObject({
      action: 'stop',
      reason: 'attempts_exhausted',
    });
    const fallbackBeforeDeadline = controller.decide({
      ...base,
      attemptsMade: 1,
      deadlineAt: new Date(BASE_TIME + 500).toISOString(),
      workspace: { kind: 'ephemeral' },
    });
    expect(fallbackBeforeDeadline).toMatchObject({
      action: 'fallback',
      reason: 'backoff_exceeds_deadline',
      workspaceMode: 'ephemeral',
      freshWorkspace: true,
    });
  });

  test('permission interruption retries without replay and blocks fallback', () => {
    const controller = new RetryController({
      maxAttempts: 3,
      initialBackoffMs: 1000,
      maxBackoffMs: 30_000,
      jitterRatio: 0,
      clock: () => BASE_TIME,
    });
    const retry = controller.decide({
      error: error('llm_interrupted'),
      attemptsMade: 1,
      deadlineAt: DEADLINE,
      now: BASE_TIME,
      permissionInterrupted: true,
      permissionRequested: true,
      hasFallback: true,
      workspace: { kind: 'ephemeral' },
    });
    expect(retry).toMatchObject({
      action: 'retry',
      nextAttempt: 2,
      workspaceMode: 'ephemeral',
      freshWorkspace: true,
      replayTools: false,
      replayPermissions: false,
    });
    const exhausted = controller.decide({
      error: error('llm_interrupted'),
      attemptsMade: 3,
      deadlineAt: DEADLINE,
      now: BASE_TIME,
      permissionInterrupted: true,
      hasFallback: true,
    });
    expect(exhausted).toMatchObject({ action: 'stop', reason: 'side_effect' });
  });

  test('schedules retry through the injected scheduler and clears on abort', () => {
    const scheduler = new FakeRetryScheduler();
    const controller = new RetryController({
      clock: () => BASE_TIME,
      scheduler,
      jitterRatio: 0,
    });
    const decision = controller.decide({
      error: error('llm_rate_limited'),
      attemptsMade: 1,
      deadlineAt: DEADLINE,
      now: BASE_TIME,
    });
    expect(decision.action).toBe('retry');
    if (decision.action !== 'retry') throw new Error('expected retry decision');
    const fired: string[] = [];
    const abort = new AbortController();
    const cancel = controller.scheduleRetry(decision, () => fired.push('fired'), abort.signal);
    expect(scheduler.scheduled.size).toBe(1);
    expect([...scheduler.scheduled.values()][0]?.delayMs).toBe(1000);
    abort.abort();
    expect(scheduler.scheduled.size).toBe(0);
    expect(scheduler.cleared).toHaveLength(1);
    cancel();

    const cancel2 = controller.scheduleRetry(decision, () => fired.push('second'));
    const id = [...scheduler.scheduled.keys()][0];
    expect(id).toBeDefined();
    scheduler.run(id as number);
    expect(fired).toEqual(['second']);
    cancel2();
  });

  test('validates policy bounds', () => {
    expect(() => new RetryController({ maxAttempts: 0 })).toThrow(RangeError);
    expect(() => new RetryController({ maxAttempts: 100 })).toThrow(RangeError);
    expect(() => new RetryController({ multiplier: 0.5 })).toThrow(RangeError);
    expect(() => new RetryController({ jitterRatio: 2 })).toThrow(RangeError);
    expect(() => new RetryController({ maxBackoffMs: 1_000_000 })).toThrow(RangeError);
    expect(() =>
      new RetryController({ clock: () => BASE_TIME }).decide({
        error: error('llm_unavailable'),
        attemptsMade: 0,
        deadlineAt: DEADLINE,
      }),
    ).toThrow(RangeError);
  });
});
