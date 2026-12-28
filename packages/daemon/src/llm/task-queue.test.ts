import { describe, expect, test } from 'vitest';
import type { LlmErrorEnvelope, TaskRecord } from '@ophinion/protocol/llm/descriptor';
import { createLlmErrorEnvelope } from '@ophinion/protocol/llm/errors';
import {
  BoundedRingQueue,
  TaskQueue,
  type TaskQueueRunner,
  type TaskQueueScheduler,
  type TaskQueueState,
  type TaskRunOutcome,
} from './task-queue.js';

const BASE_TIME = Date.parse('2026-01-01T12:00:00.000Z');

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

interface ScheduledTimer {
  id: number;
  callback: () => void;
  delayMs: number;
  cleared: boolean;
}

class FakeScheduler implements TaskQueueScheduler {
  private readonly timers = new Map<number, ScheduledTimer>();
  private nextId = 1;

  get size(): number {
    return this.timers.size;
  }

  get scheduled(): ScheduledTimer[] {
    return [...this.timers.values()];
  }

  setTimeout(callback: () => void, delayMs: number): unknown {
    const id = this.nextId;
    this.nextId += 1;
    this.timers.set(id, { id, callback, delayMs, cleared: false });
    return id;
  }

  clearTimeout(handle: unknown): void {
    const id = handle as number;
    const timer = this.timers.get(id);
    if (!timer) return;
    timer.cleared = true;
    this.timers.delete(id);
  }

  runNext(): ScheduledTimer | null {
    const entry = this.timers.entries().next();
    if (entry.done) return null;
    const [id, timer] = entry.value;
    this.timers.delete(id);
    timer.callback();
    return timer;
  }

  has(id: number): boolean {
    return this.timers.has(id);
  }
}

class MemoryTaskQueueState implements TaskQueueState {
  readonly tasks = new Map<string, TaskRecord>();
  readonly clearedPermissions: string[] = [];
  failSaves = false;
  failAfterWrite = false;
  failReload = false;
  failNextClear = 0;
  saveCalls = 0;
  reloadCalls = 0;
  saveHook: ((record: TaskRecord) => Promise<void> | void) | undefined;
  reloadHook: (() => Promise<void> | void) | undefined;

  get(taskId: string): TaskRecord | undefined {
    return this.tasks.get(taskId);
  }

  list(): readonly TaskRecord[] {
    return [...this.tasks.values()];
  }

  async save(record: TaskRecord): Promise<void> {
    this.saveCalls += 1;
    if (this.saveHook) await this.saveHook(record);
    if (this.failSaves) {
      if (this.failAfterWrite) this.tasks.set(record.id, record);
      throw new Error('disk full');
    }
    this.tasks.set(record.id, record);
  }

  async reload(): Promise<void> {
    this.reloadCalls += 1;
    if (this.reloadHook) await this.reloadHook();
    if (this.failReload) throw new Error('reload failed');
  }

  async clearPermissionsForTask(taskId: string): Promise<void> {
    this.clearedPermissions.push(taskId);
    if (this.failNextClear > 0) {
      this.failNextClear -= 1;
      throw new Error('permission clear failed');
    }
  }
}

function makeTask(id: string, overrides: Partial<TaskRecord> = {}): TaskRecord {
  const request = overrides.request ?? {
    purpose: 'grading',
    messages: [{ role: 'user', content: `task ${id}` }],
  };
  return {
    id,
    callerId: 'caller-1',
    idempotencyKey: `key-${id}`,
    payloadHash: `hash-${id}`,
    purpose: 'grading',
    request,
    routeSnapshot: {
      configId: 'config-1',
      providerType: 'openai-compatible',
      model: 'model-1',
      toolPolicy: { preapproved: [], unmatched: 'deny' },
      fallbacks: [],
    },
    budget: { maxWallMs: 60_000 },
    deadlineAt: iso(BASE_TIME + 60_000),
    status: 'queued',
    attempts: 0,
    createdAt: iso(BASE_TIME),
    startedAt: null,
    finishedAt: null,
    result: null,
    error: null,
    usage: null,
    toolCalls: { total: 0, events: [] },
    permissionSummary: { requested: 0, allowed: 0, denied: 0, timedOut: 0 },
    workspaceId: null,
    schemaVersion: 2,
    ...overrides,
  };
}

function rateLimited(): LlmErrorEnvelope {
  return createLlmErrorEnvelope({
    code: 'llm_rate_limited',
    message: 'slow down',
    retryable: true,
  });
}

function taskResult(text = 'answer'): NonNullable<TaskRecord['result']> {
  return {
    text,
    usage: {
      inputTokens: 1,
      outputTokens: 1,
      totalTokens: 2,
      costUsd: null,
      costKnown: false,
    },
  };
}

interface Harness {
  state: MemoryTaskQueueState;
  scheduler: FakeScheduler;
  started: string[];
  controls: Map<string, Deferred<TaskRunOutcome>>;
  runner: TaskQueueRunner;
  now: { value: number };
  clock: () => number;
}

function createHarness(): Harness {
  const state = new MemoryTaskQueueState();
  const scheduler = new FakeScheduler();
  const started: string[] = [];
  const controls = new Map<string, Deferred<TaskRunOutcome>>();
  const now = { value: BASE_TIME };
  const runner: TaskQueueRunner = (task) => {
    started.push(task.id);
    let control = controls.get(task.id);
    if (!control) {
      control = deferred<TaskRunOutcome>();
      controls.set(task.id, control);
    }
    return control.promise;
  };
  return {
    state,
    scheduler,
    started,
    controls,
    runner,
    now,
    clock: () => now.value,
  };
}

function createQueue(
  harness: Harness,
  options: Partial<ConstructorParameters<typeof TaskQueue>[0]> = {},
): TaskQueue {
  return new TaskQueue({
    state: harness.state,
    scheduler: harness.scheduler,
    clock: harness.clock,
    reporter: () => undefined,
    runTask: harness.runner,
    ...options,
  });
}

describe('BoundedRingQueue', () => {
  test('is a fixed-capacity FIFO with O(1) push/consume and explicit removal', () => {
    const queue = new BoundedRingQueue<string>(3);
    expect(queue.push('a')).toBe(true);
    expect(queue.push('b')).toBe(true);
    expect(queue.push('c')).toBe(true);
    expect(queue.push('d')).toBe(false);
    expect(queue.size).toBe(3);
    expect(queue.isFull).toBe(true);
    expect(queue.peek()).toBe('a');
    expect(queue.toArray()).toEqual(['a', 'b', 'c']);
    expect(queue.remove('b')).toBe(true);
    expect(queue.toArray()).toEqual(['a', 'c']);
    expect(queue.shift()).toBe('a');
    expect(queue.shift()).toBe('c');
    expect(queue.shift()).toBeUndefined();
    expect(queue.isEmpty).toBe(true);
    expect(queue.push('e')).toBe(true);
    expect(queue.shift()).toBe('e');
    queue.push('f');
    queue.push('g');
    queue.clear();
    expect(queue.size).toBe(0);
    expect(queue.isEmpty).toBe(true);
  });
});

describe('TaskQueue', () => {
  test('caps queue and active concurrency while preserving FIFO ordering', async () => {
    const harness = createHarness();
    const queue = createQueue(harness, { concurrency: 1, queueCapacity: 4 });
    for (const id of ['t1', 't2', 't3', 't4', 't5', 't6']) {
      harness.state.tasks.set(id, makeTask(id));
    }
    expect(queue.enqueue('t1').ok).toBe(true);
    expect(queue.enqueue('t2').ok).toBe(true);
    expect(queue.enqueue('t3').ok).toBe(true);
    expect(queue.enqueue('t4').ok).toBe(true);
    const rejected = queue.enqueue('t5');
    expect(rejected.ok).toBe(false);
    expect(rejected.error?.code).toBe('queue_full');
    expect(queue.enqueue('t1').deduplicated).toBe(true);
    await queue.pump();
    expect(queue.stats).toMatchObject({ queued: 3, active: 1, awaitingPermission: 0 });
    expect(harness.started).toEqual(['t1']);

    for (const id of ['t1', 't2', 't3', 't4']) {
      harness.controls.get(id)?.resolve({ kind: 'done' });
      await settle();
      await queue.pump();
    }
    expect(harness.started).toEqual(['t1', 't2', 't3', 't4']);
    expect(queue.stats.active).toBe(0);
    expect(queue.stats.queued).toBe(0);
    expect(harness.state.get('t5')).toBeDefined();
    expect(queue.enqueue('t5').ok).toBe(true);
    queue.shutdown();
  });

  test('bounds active runs by the configured concurrency', async () => {
    const harness = createHarness();
    const queue = createQueue(harness, { concurrency: 2, queueCapacity: 10 });
    for (const id of ['a', 'b', 'c', 'd']) {
      harness.state.tasks.set(id, makeTask(id));
      expect(queue.enqueue(id).ok).toBe(true);
    }
    await queue.pump();
    expect(queue.stats.active).toBe(2);
    expect(queue.stats.queued).toBe(2);
    expect(harness.started).toEqual(['a', 'b']);
    harness.controls.get('a')?.resolve({ kind: 'done' });
    await settle();
    expect(queue.stats.active).toBe(2);
    expect(harness.started).toEqual(['a', 'b', 'c']);
    expect(harness.state.get('a')?.status).toBe('succeeded');
    queue.shutdown();
  });

  test('cancels queued and running tasks', async () => {
    const harness = createHarness();
    const queue = createQueue(harness, { concurrency: 1, queueCapacity: 10 });
    harness.state.tasks.set('running', makeTask('running'));
    harness.state.tasks.set('queued', makeTask('queued'));
    queue.enqueue('running');
    queue.enqueue('queued');
    await queue.pump();
    expect(await queue.cancel('queued')).toBe(true);
    expect(harness.state.get('queued')?.status).toBe('cancelled');
    expect(queue.stats.queued).toBe(0);
    expect(await queue.cancel('running')).toBe(true);
    expect(harness.state.get('running')?.status).toBe('cancelled');
    expect(harness.state.get('running')?.error?.code).toBe('llm_cancelled');
    queue.shutdown();
    await settle();
    expect(harness.state.get('running')?.status).toBe('cancelled');
  });

  test('cancelling an active task aborts its signal and ignores the late runner outcome', async () => {
    const harness = createHarness();
    let observedSignal: AbortSignal | undefined;
    const queue = new TaskQueue({
      state: harness.state,
      scheduler: harness.scheduler,
      clock: harness.clock,
      reporter: () => undefined,
      runTask: (task, context) => {
        observedSignal = context.signal;
        return harness.controls.get(task.id)?.promise ?? deferred<TaskRunOutcome>().promise;
      },
    });
    harness.state.tasks.set('t1', makeTask('t1'));
    const control = deferred<TaskRunOutcome>();
    harness.controls.set('t1', control);
    queue.enqueue('t1');
    await queue.pump();
    expect(observedSignal?.aborted).toBe(false);
    expect(await queue.cancel('t1')).toBe(true);
    expect(observedSignal?.aborted).toBe(true);
    expect(harness.state.get('t1')?.status).toBe('cancelled');
    control.resolve({ kind: 'done' });
    await settle();
    expect(harness.state.get('t1')?.status).toBe('cancelled');
    expect(queue.stats.active).toBe(0);
    queue.shutdown();
  });

  test('retries through the scheduler, increments attempts and can be cancelled during backoff', async () => {
    const harness = createHarness();
    let calls = 0;
    const queue = new TaskQueue({
      state: harness.state,
      scheduler: harness.scheduler,
      clock: harness.clock,
      reporter: () => undefined,
      runTask: async () => {
        calls += 1;
        if (calls === 1) {
          return { kind: 'retry', error: rateLimited(), delayMs: 1000 };
        }
        return { kind: 'done' };
      },
    });
    harness.state.tasks.set('retry-task', makeTask('retry-task'));
    queue.enqueue('retry-task');
    await queue.pump();
    await settle();
    expect(calls).toBe(1);
    expect(queue.stats.retryTimers).toBe(1);
    expect(queue.stats.active).toBe(0);
    expect(harness.scheduler.scheduled[0]?.delayMs).toBe(1000);
    expect(harness.state.get('retry-task')?.status).toBe('queued');
    expect(harness.state.get('retry-task')?.error?.code).toBe('llm_rate_limited');
    expect(harness.state.get('retry-task')?.attempts).toBe(1);

    harness.now.value += 1000;
    harness.scheduler.runNext();
    await settle();
    await queue.pump();
    await settle();
    expect(calls).toBe(2);
    expect(harness.state.get('retry-task')?.status).toBe('succeeded');
    expect(harness.state.get('retry-task')?.attempts).toBe(2);
    expect(queue.stats.retryTimers).toBe(0);

    harness.state.tasks.set('cancel-retry', makeTask('cancel-retry'));
    const queue2 = new TaskQueue({
      state: harness.state,
      scheduler: harness.scheduler,
      clock: harness.clock,
      reporter: () => undefined,
      runTask: async () => ({ kind: 'retry', error: rateLimited(), delayMs: 500 }),
    });
    queue2.enqueue('cancel-retry');
    await queue2.pump();
    await settle();
    expect(queue2.stats.retryTimers).toBe(1);
    expect(await queue2.cancel('cancel-retry')).toBe(true);
    expect(queue2.stats.retryTimers).toBe(0);
    expect(harness.scheduler.size).toBe(0);
    expect(harness.state.get('cancel-retry')?.status).toBe('cancelled');
    expect(harness.state.get('cancel-retry')?.nextAttemptAt).toBeNull();
    queue.shutdown();
    queue2.shutdown();
  });

  test('cancelling while a retry transition saves still cancels and clears its timer', async () => {
    const harness = createHarness();
    const retrySaveStarted = deferred<void>();
    const releaseRetrySave = deferred<void>();
    let gated = false;
    harness.state.saveHook = async (record) => {
      if (!gated && record.status === 'queued' && record.nextAttemptAt !== null) {
        gated = true;
        retrySaveStarted.resolve();
        await releaseRetrySave.promise;
      }
    };
    const queue = createQueue(harness, { concurrency: 1 });
    harness.state.tasks.set('retry-race', makeTask('retry-race'));
    queue.enqueue('retry-race');
    await queue.pump();
    await settle();
    expect(harness.started).toEqual(['retry-race']);
    harness.controls.get('retry-race')?.resolve({
      kind: 'retry',
      error: rateLimited(),
      delayMs: 500,
    });
    await retrySaveStarted.promise;

    const cancelling = queue.cancel('retry-race');
    releaseRetrySave.resolve();
    expect(await cancelling).toBe(true);
    await settle();
    expect(harness.state.get('retry-race')?.status).toBe('cancelled');
    expect(queue.stats).toMatchObject({ queued: 0, active: 0, retryTimers: 0, delayed: 0 });
    expect(harness.scheduler.size).toBe(0);

    harness.now.value += 1000;
    harness.scheduler.runNext();
    await settle();
    await queue.pump();
    expect(harness.started).toEqual(['retry-race']);
    queue.shutdown();
  });

  test('defers excess retry timers into the recovery backlog instead of failing work', async () => {
    const harness = createHarness();
    const queue = new TaskQueue({
      state: harness.state,
      scheduler: harness.scheduler,
      clock: harness.clock,
      reporter: () => undefined,
      maxRetryTimers: 1,
      runTask: async () => ({ kind: 'retry', error: rateLimited(), delayMs: 100 }),
    });
    harness.state.tasks.set('r1', makeTask('r1'));
    harness.state.tasks.set('r2', makeTask('r2'));
    queue.enqueue('r1');
    queue.enqueue('r2');
    await queue.pump();
    await settle();
    await queue.pump();
    await settle();
    expect(queue.stats.retryTimers).toBe(1);
    expect(queue.stats.delayed).toBe(1);
    expect(harness.state.get('r1')?.status).toBe('queued');
    expect(harness.state.get('r2')?.status).toBe('queued');
    expect(harness.state.get('r1')?.nextAttemptAt).toBe(iso(BASE_TIME + 100));
    expect(harness.state.get('r2')?.nextAttemptAt).toBe(iso(BASE_TIME + 100));
    queue.shutdown();
  });

  test('recovers queued, interrupted running/awaiting-permission tasks with fresh attempts or llm_interrupted', async () => {
    const harness = createHarness();
    const queue = createQueue(harness, {
      concurrency: 1,
      queueCapacity: 10,
      maxAttempts: 3,
    });
    const sharedWorkspace = { kind: 'shared' as const, id: 'ws-1' };
    const runningFuture = makeTask('running-future', {
      status: 'running',
      attempts: 1,
      startedAt: iso(BASE_TIME),
      request: {
        purpose: 'grading',
        messages: [{ role: 'user', content: 'running' }],
        workspace: { kind: 'ephemeral' },
      },
      workspaceId: 'shared/caller/ephemeral-old',
    });
    const awaitingExhausted = makeTask('awaiting-exhausted', {
      status: 'awaiting_permission',
      attempts: 3,
      startedAt: iso(BASE_TIME),
    });
    const queuedValid = makeTask('queued-valid', {
      status: 'queued',
      request: {
        purpose: 'grading',
        messages: [{ role: 'user', content: 'queued' }],
        workspace: sharedWorkspace,
      },
      workspaceId: 'shared/caller/ws-1',
    });
    const queuedExpired = makeTask('queued-expired', {
      status: 'queued',
      deadlineAt: iso(BASE_TIME - 1),
    });
    const recoveredShared = makeTask('running-shared', {
      status: 'running',
      attempts: 1,
      startedAt: iso(BASE_TIME),
      request: {
        purpose: 'grading',
        messages: [{ role: 'user', content: 'shared' }],
        workspace: sharedWorkspace,
      },
      workspaceId: 'shared/caller/ws-1',
    });
    for (const task of [
      runningFuture,
      awaitingExhausted,
      queuedValid,
      queuedExpired,
      recoveredShared,
    ]) {
      harness.state.tasks.set(task.id, task);
    }

    const summary = await queue.recover();
    expect(summary.retried).toBe(2);
    expect(summary.queued).toBe(1);
    expect(summary.failed).toBe(2);
    expect(harness.state.get('queued-expired')?.status).toBe('failed');
    expect(harness.state.get('queued-expired')?.error?.code).toBe('llm_timeout');
    expect(harness.state.get('awaiting-exhausted')?.status).toBe('failed');
    expect(harness.state.get('awaiting-exhausted')?.error?.code).toBe('llm_interrupted');
    expect(harness.state.clearedPermissions).toContain('running-future');
    expect(harness.state.clearedPermissions).toContain('awaiting-exhausted');
    expect(harness.state.clearedPermissions).toContain('running-shared');
    expect(harness.state.get('queued-valid')?.status).toBe('queued');
    expect(queue.stats.active).toBe(1);
    const launched = harness.state.get('running-future');
    expect(queue.stats.queued).toBe(2);
    expect(launched?.status).toBe('running');
    expect(launched?.attempts).toBe(2);
    expect(launched?.workspaceId).toBeNull();
    expect(harness.state.get('running-shared')?.status).toBe('queued');
    expect(harness.state.get('running-shared')?.workspaceId).toBe('shared/caller/ws-1');

    queue.shutdown();
  });

  test('restores retry delays on the injected clock without early attempts or reset counts', async () => {
    const harness = createHarness();
    const queue = createQueue(harness, { concurrency: 1, maxAttempts: 3 });
    harness.state.tasks.set(
      'delayed',
      makeTask('delayed', {
        status: 'queued',
        attempts: 1,
        nextAttemptAt: iso(BASE_TIME + 5000),
        error: rateLimited(),
      }),
    );
    harness.state.tasks.set(
      'expired',
      makeTask('expired', { status: 'queued', deadlineAt: iso(BASE_TIME - 1) }),
    );
    harness.state.tasks.set('exhausted', makeTask('exhausted', { status: 'queued', attempts: 3 }));

    const summary = await queue.recover();
    expect(summary.queued).toBe(1);
    expect(summary.failed).toBe(2);
    expect(harness.started).toEqual([]);
    expect(harness.scheduler.scheduled).toHaveLength(1);
    expect(harness.scheduler.scheduled[0]?.delayMs).toBe(5000);
    expect(harness.state.get('delayed')?.attempts).toBe(1);
    expect(harness.state.get('expired')?.status).toBe('failed');
    expect(harness.state.get('expired')?.error?.code).toBe('llm_timeout');
    expect(harness.state.get('exhausted')?.status).toBe('failed');

    harness.scheduler.runNext();
    await settle();
    expect(harness.started).toEqual([]);
    expect(harness.scheduler.scheduled[0]?.delayMs).toBe(5000);

    harness.now.value += 2000;
    harness.scheduler.runNext();
    await settle();
    expect(harness.started).toEqual([]);
    expect(harness.scheduler.scheduled[0]?.delayMs).toBe(3000);

    harness.now.value += 3000;
    harness.scheduler.runNext();
    await settle();
    await queue.pump();
    expect(harness.started).toEqual(['delayed']);
    expect(harness.state.get('delayed')?.attempts).toBe(2);
    queue.shutdown();
  });

  test('pages recovery beyond ready capacity with active and delayed work', async () => {
    const harness = createHarness();
    const queue = createQueue(harness, {
      concurrency: 1,
      queueCapacity: 2,
      maxRetryTimers: 1,
      maxAttempts: 3,
    });
    const records = [
      makeTask('a'),
      makeTask('b'),
      makeTask('c'),
      makeTask('active', { status: 'running', attempts: 1, startedAt: iso(BASE_TIME) }),
      makeTask('d1', {
        attempts: 1,
        nextAttemptAt: iso(BASE_TIME + 1000),
        error: rateLimited(),
      }),
      makeTask('d2', {
        attempts: 1,
        nextAttemptAt: iso(BASE_TIME + 1000),
        error: rateLimited(),
      }),
    ];
    for (const record of records) harness.state.tasks.set(record.id, record);

    const summary = await queue.recover();
    expect(summary.failed).toBe(0);
    expect(summary.queued).toBe(5);
    expect(summary.retried).toBe(1);
    expect(queue.stats.retryTimers).toBe(1);
    expect(queue.stats.delayed).toBe(1);
    for (const record of records) expect(harness.state.get(record.id)?.status).not.toBe('failed');
    expect(harness.started).toEqual(['a']);

    for (const id of ['a', 'b', 'c', 'active']) {
      harness.controls.get(id)?.resolve({ kind: 'done' });
      await settle();
      await queue.pump();
      await settle();
    }
    expect(harness.started).toEqual(['a', 'b', 'c', 'active']);
    expect(harness.state.get('active')?.attempts).toBe(2);
    expect(harness.started).not.toContain('d1');
    expect(harness.started).not.toContain('d2');

    harness.now.value += 1000;
    harness.scheduler.runNext();
    await settle();
    await queue.pump();
    await settle();
    const startedDelayed = harness.started.filter((id) => id === 'd1' || id === 'd2');
    expect(startedDelayed).toHaveLength(1);
    expect(queue.stats.retryTimers).toBe(0);

    const first = startedDelayed[0] as string;
    harness.controls.get(first)?.resolve({ kind: 'done' });
    await settle();
    await queue.pump();
    await settle();
    expect(harness.started).toContain(first === 'd1' ? 'd2' : 'd1');
    expect(harness.state.get(first)?.status).toBe('succeeded');
    const second = first === 'd1' ? 'd2' : 'd1';
    expect(harness.state.get(second)?.attempts).toBe(2);
    expect(await queue.cancel(second)).toBe(true);
    expect(harness.state.get(second)?.status).toBe('cancelled');
    expect(harness.state.get(second)?.nextAttemptAt).toBeNull();
    queue.shutdown();
  });

  test('failed launch save starts no provider and resumes after storage recovers', async () => {
    const harness = createHarness();
    const queue = createQueue(harness, { concurrency: 1 });
    harness.state.tasks.set('t1', makeTask('t1'));
    harness.state.failSaves = true;

    expect(queue.enqueue('t1').ok).toBe(true);
    await queue.pump();
    await settle();
    expect(harness.started).toEqual([]);
    expect(queue.isAdmissionPaused).toBe(true);
    expect(queue.storageFailure?.operation).toBe('launch-save');
    expect(queue.getTask('t1')?.status).toBe('queued');
    expect(harness.state.get('t1')?.status).toBe('queued');
    expect(queue.stats.pendingTransitions).toBe(0);

    harness.state.tasks.set('t2', makeTask('t2'));
    const rejected = queue.enqueue('t2');
    expect(rejected.ok).toBe(false);
    expect(rejected.error?.code).toBe('llm_unavailable');

    harness.state.failSaves = false;
    expect(await queue.reopenStorage()).toBe(true);
    await queue.pump();
    await settle();
    expect(harness.started).toContain('t1');
    expect(queue.isAdmissionPaused).toBe(false);
    expect(harness.state.get('t1')?.status).toBe('running');
    harness.controls.get('t1')?.resolve({ kind: 'done' });
    await settle();
    await queue.pump();
    expect(harness.state.get('t1')?.status).toBe('succeeded');
    queue.shutdown();
  });

  test('failed completion save keeps confirmed state and retries persistence only', async () => {
    const harness = createHarness();
    let calls = 0;
    const queue = new TaskQueue({
      state: harness.state,
      scheduler: harness.scheduler,
      clock: harness.clock,
      reporter: () => undefined,
      runTask: async () => {
        calls += 1;
        harness.state.failSaves = true;
        return { kind: 'done' };
      },
    });
    harness.state.tasks.set('t1', makeTask('t1'));
    queue.enqueue('t1');
    await queue.pump();
    await settle();
    await settle();
    expect(calls).toBe(1);
    expect(queue.isAdmissionPaused).toBe(true);
    expect(queue.getTask('t1')?.status).toBe('running');
    expect(harness.state.get('t1')?.status).toBe('running');
    expect(queue.stats.pendingTransitions).toBe(1);

    harness.state.failSaves = false;
    expect(await queue.reopenStorage()).toBe(true);
    expect(queue.getTask('t1')?.status).toBe('succeeded');
    expect(harness.state.get('t1')?.status).toBe('succeeded');
    expect(calls).toBe(1);
    expect(queue.stats.pendingTransitions).toBe(0);
    queue.shutdown();
  });

  test('reconciles an ambiguous write that landed before failing without rewriting', async () => {
    const harness = createHarness();
    let calls = 0;
    const queue = new TaskQueue({
      state: harness.state,
      scheduler: harness.scheduler,
      clock: harness.clock,
      reporter: () => undefined,
      runTask: async () => {
        calls += 1;
        harness.state.failSaves = true;
        harness.state.failAfterWrite = true;
        return { kind: 'done' };
      },
    });
    harness.state.tasks.set('t1', makeTask('t1'));
    queue.enqueue('t1');
    await queue.pump();
    await settle();
    await settle();
    expect(calls).toBe(1);
    expect(harness.state.get('t1')?.status).toBe('succeeded');
    expect(queue.getTask('t1')?.status).toBe('running');
    expect(queue.stats.pendingTransitions).toBe(1);
    const savesBefore = harness.state.saveCalls;

    harness.state.failSaves = false;
    expect(await queue.reopenStorage()).toBe(true);
    expect(queue.getTask('t1')?.status).toBe('succeeded');
    expect(harness.state.saveCalls).toBe(savesBefore);
    expect(calls).toBe(1);
    expect(queue.stats.pendingTransitions).toBe(0);
    queue.shutdown();
  });

  test('fails interrupted tasks with uncertain tool effects explicitly without retrying', async () => {
    const harness = createHarness();
    const queue = createQueue(harness, { concurrency: 1, maxAttempts: 3 });
    harness.state.tasks.set(
      'tool-running',
      makeTask('tool-running', {
        status: 'running',
        attempts: 1,
        startedAt: iso(BASE_TIME),
        toolCalls: {
          total: 1,
          events: [
            {
              callId: 'c1',
              name: 'echo',
              source: { kind: 'core' },
              category: 'other',
              durationMs: 1,
              status: 'succeeded',
            },
          ],
        },
      }),
    );
    harness.state.tasks.set(
      'awaiting',
      makeTask('awaiting', {
        status: 'awaiting_permission',
        attempts: 1,
        startedAt: iso(BASE_TIME),
        permissionSummary: { requested: 1, allowed: 0, denied: 0, timedOut: 0 },
      }),
    );

    const summary = await queue.recover();
    expect(summary.failed).toBe(2);
    expect(summary.retried).toBe(0);
    expect(harness.started).toEqual([]);
    expect(harness.state.get('tool-running')?.error?.code).toBe('llm_interrupted');
    expect(harness.state.get('awaiting')?.error?.code).toBe('llm_interrupted');
    expect(harness.state.clearedPermissions).toContain('awaiting');
    queue.shutdown();
  });

  test('never automatically resends a running answer review with uncertain delivery', async () => {
    const harness = createHarness();
    const queue = createQueue(harness, { concurrency: 1, maxAttempts: 3 });
    const task = makeTask('review', { status: 'running', attempts: 1, startedAt: iso(BASE_TIME) });
    task.request.chat = {
      sessionId: 'lesson',
      turnId: 'review',
      create: false,
      modelId: 'config-1/model-1',
      learnerMessageId: 'submitted',
      assistantMessageId: 'feedback',
      tutor: { intent: 'response', stepId: 'current', revision: 2, operationId: 'submission' },
    };
    harness.state.tasks.set(task.id, task);
    expect(await queue.recover()).toMatchObject({ failed: 1, retried: 0 });
    expect(harness.state.get(task.id)?.error).toMatchObject({
      code: 'llm_interrupted',
      retryable: false,
    });
    expect(harness.started).toEqual([]);
    queue.shutdown();
  });

  test('permission waits count against concurrency and resolve back to running', async () => {
    const harness = createHarness();
    const marked = deferred<void>();
    const permissionControl = deferred<TaskRunOutcome>();
    const queue = new TaskQueue({
      state: harness.state,
      scheduler: harness.scheduler,
      clock: harness.clock,
      reporter: () => undefined,
      concurrency: 1,
      permissionTimeoutMs: 5000,
      runTask: async (task) => {
        if (task.id === 't1') {
          await queue.markAwaitingPermission(task.id, { requestId: 'req-1', timeoutMs: 4000 });
          marked.resolve();
          return permissionControl.promise;
        }
        return deferred<TaskRunOutcome>().promise;
      },
    });
    harness.state.tasks.set('t1', makeTask('t1'));
    harness.state.tasks.set('t2', makeTask('t2'));
    queue.enqueue('t1');
    queue.enqueue('t2');
    await queue.pump();
    await marked.promise;
    expect(queue.stats.awaitingPermission).toBe(1);
    expect(queue.stats.active).toBe(1);
    expect(queue.stats.queued).toBe(1);
    expect(queue.pendingPermissionCount).toBe(1);
    expect(harness.state.get('t1')?.status).toBe('awaiting_permission');
    expect(harness.scheduler.scheduled[0]?.delayMs).toBe(4000);

    expect(await queue.resolvePermission('t1')).toBe(true);
    expect(harness.state.get('t1')?.status).toBe('running');
    expect(queue.pendingPermissionCount).toBe(0);
    expect(harness.scheduler.size).toBe(0);

    permissionControl.resolve({ kind: 'done' });
    await settle();
    expect(harness.state.get('t1')?.status).toBe('succeeded');
    expect(harness.state.get('t2')?.status).toBe('running');
    queue.shutdown();
  });

  test('cancels an awaiting-permission task and clears its permission timer', async () => {
    const harness = createHarness();
    const marked = deferred<void>();
    const queue = new TaskQueue({
      state: harness.state,
      scheduler: harness.scheduler,
      clock: harness.clock,
      reporter: () => undefined,
      permissionTimeoutMs: 5000,
      runTask: async (task) => {
        await queue.markAwaitingPermission(task.id, { requestId: 'req-cancel' });
        marked.resolve();
        return deferred<TaskRunOutcome>().promise;
      },
    });
    harness.state.tasks.set('awaiting-cancel', makeTask('awaiting-cancel'));
    queue.enqueue('awaiting-cancel');
    await queue.pump();
    await marked.promise;
    expect(queue.stats.awaitingPermission).toBe(1);
    expect(queue.pendingPermissionCount).toBe(1);
    expect(await queue.cancel('awaiting-cancel')).toBe(true);
    expect(harness.state.get('awaiting-cancel')?.status).toBe('cancelled');
    expect(queue.stats.active).toBe(0);
    expect(queue.pendingPermissionCount).toBe(0);
    expect(harness.scheduler.size).toBe(0);
    queue.shutdown();
  });

  test('permission timeout fails the task and aborts its signal; deadline caps the wait', async () => {
    const harness = createHarness();
    const marked = deferred<void>();
    let observedSignal: AbortSignal | undefined;
    const timeouts: Array<{ taskId: string; requestId: string | undefined }> = [];
    const queue = new TaskQueue({
      state: harness.state,
      scheduler: harness.scheduler,
      clock: harness.clock,
      reporter: () => undefined,
      permissionTimeoutMs: 1000,
      onPermissionTimeout: (task, requestId) => {
        timeouts.push({ taskId: task.id, requestId });
      },
      runTask: async (task, context) => {
        observedSignal = context.signal;
        await queue.markAwaitingPermission(task.id, { requestId: 'req-1', timeoutMs: 5000 });
        marked.resolve();
        return deferred<TaskRunOutcome>().promise;
      },
    });
    harness.state.tasks.set('t1', makeTask('t1'));
    queue.enqueue('t1');
    await queue.pump();
    await marked.promise;
    expect(harness.scheduler.scheduled[0]?.delayMs).toBe(1000);
    harness.scheduler.runNext();
    await settle();
    expect(harness.state.get('t1')?.status).toBe('failed');
    expect(harness.state.get('t1')?.error?.code).toBe('llm_permission_timeout');
    expect(harness.state.get('t1')?.permissionSummary.timedOut).toBe(1);
    expect(observedSignal?.aborted).toBe(true);
    expect(timeouts).toEqual([{ taskId: 't1', requestId: 'req-1' }]);
    expect(queue.stats.active).toBe(0);
    expect(queue.pendingPermissionCount).toBe(0);

    const harness2 = createHarness();
    const marked2 = deferred<void>();
    const queue2 = new TaskQueue({
      state: harness2.state,
      scheduler: harness2.scheduler,
      clock: harness2.clock,
      reporter: () => undefined,
      permissionTimeoutMs: 5000,
      runTask: async (task) => {
        await queue2.markAwaitingPermission(task.id, { requestId: 'req-2', timeoutMs: 5000 });
        marked2.resolve();
        return deferred<TaskRunOutcome>().promise;
      },
    });
    harness2.state.tasks.set('t2', makeTask('t2', { deadlineAt: iso(BASE_TIME + 100) }));
    queue2.enqueue('t2');
    await queue2.pump();
    await marked2.promise;
    expect(harness2.scheduler.scheduled[0]?.delayMs).toBe(100);
    harness2.now.value += 200;
    harness2.scheduler.runNext();
    await settle();
    expect(harness2.state.get('t2')?.status).toBe('failed');
    expect(harness2.state.get('t2')?.error?.code).toBe('llm_timeout');
    queue2.shutdown();
    queue.shutdown();
  });

  test('bounds all owned work across active, ready, retry and delayed tasks', async () => {
    const harness = createHarness();
    const queue = new TaskQueue({
      state: harness.state,
      scheduler: harness.scheduler,
      clock: harness.clock,
      reporter: () => undefined,
      concurrency: 1,
      queueCapacity: 3,
      maxRetryTimers: 1,
      maxAttempts: 64,
      runTask: async () => ({ kind: 'retry', error: rateLimited(), delayMs: 100 }),
    });
    const owned = (): number =>
      queue.stats.active + queue.stats.queued + queue.stats.pendingTransitions;
    const accepted: string[] = [];
    for (let index = 0; index < 8; index += 1) {
      const id = `t${index}`;
      harness.state.tasks.set(id, makeTask(id));
      const result = queue.enqueue(id);
      if (result.ok) accepted.push(id);
      await settle();
      await queue.pump();
      await settle();
      expect(owned()).toBeLessThanOrEqual(3);
    }
    expect(accepted).toHaveLength(3);

    for (let step = 0; step < 6; step += 1) {
      harness.now.value += 100;
      const timer = harness.scheduler.runNext();
      if (timer) {
        await settle();
        await queue.pump();
        await settle();
      }
      expect(owned()).toBeLessThanOrEqual(3);
      const extra = `extra-${step}`;
      harness.state.tasks.set(extra, makeTask(extra));
      expect(queue.enqueue(extra).error?.code).toBe('queue_full');
    }

    expect(await queue.cancel(accepted[0] as string)).toBe(true);
    const later = makeTask('later');
    harness.state.tasks.set(later.id, later);
    expect(queue.enqueue(later.id).ok).toBe(true);
    expect(owned()).toBeLessThanOrEqual(3);
    queue.shutdown();
  });

  test('context update stays pending across storage failure and resumes on recovery', async () => {
    const harness = createHarness();
    let resolved = false;
    let observed: TaskRecord | undefined;
    const queue = new TaskQueue({
      state: harness.state,
      scheduler: harness.scheduler,
      clock: harness.clock,
      reporter: () => undefined,
      runTask: async (task, context) => {
        harness.state.failSaves = true;
        const updated = await context.update({ result: taskResult() });
        observed = updated;
        resolved = true;
        return { kind: 'done' };
      },
    });
    harness.state.tasks.set('t1', makeTask('t1'));
    queue.enqueue('t1');
    await queue.pump();
    await settle();
    await settle();
    expect(queue.isAdmissionPaused).toBe(true);
    expect(queue.stats.pendingTransitions).toBe(1);
    expect(resolved).toBe(false);
    expect(harness.state.get('t1')?.result).toBeNull();

    harness.state.failSaves = false;
    expect(await queue.reopenStorage()).toBe(true);
    await settle();
    await settle();
    await queue.pump();
    await settle();
    expect(resolved).toBe(true);
    expect(observed?.result?.text).toBe('answer');
    expect(harness.state.get('t1')?.status).toBe('succeeded');
    expect(harness.state.get('t1')?.result?.text).toBe('answer');
    expect(queue.stats.pendingTransitions).toBe(0);
    queue.shutdown();
  });

  test('deadline while context update waits for storage releases active slot and preserves result', async () => {
    const harness = createHarness();
    const deadlineMs = BASE_TIME + 1000;
    let observedSignal: AbortSignal | undefined;
    let resolved = false;
    let observed: TaskRecord | undefined;
    const queue = new TaskQueue({
      state: harness.state,
      scheduler: harness.scheduler,
      clock: harness.clock,
      reporter: () => undefined,
      concurrency: 1,
      runTask: async (task, context) => {
        harness.started.push(task.id);
        observedSignal = context.signal;
        harness.state.failSaves = true;
        observed = await context.update({ result: taskResult() });
        resolved = true;
        return { kind: 'done' };
      },
    });
    harness.state.tasks.set('t1', makeTask('t1', { deadlineAt: iso(deadlineMs) }));
    queue.enqueue('t1');
    await queue.pump();
    await settle();
    await settle();
    expect(queue.isAdmissionPaused).toBe(true);
    expect(queue.stats.active).toBe(1);
    expect(queue.stats.pendingTransitions).toBe(1);
    expect(resolved).toBe(false);
    expect(harness.scheduler.scheduled).toHaveLength(1);
    expect(harness.scheduler.scheduled[0]?.delayMs).toBe(1000);

    harness.now.value = deadlineMs;
    harness.scheduler.runNext();
    await settle();
    await settle();
    expect(observedSignal?.aborted).toBe(true);
    expect(queue.stats.active).toBe(0);
    expect(resolved).toBe(true);
    expect(observed?.status).toBe('failed');
    expect(observed?.error?.code).toBe('llm_timeout');
    expect(observed?.result?.text).toBe('answer');
    expect(queue.stats.pendingTransitions).toBe(1);

    harness.state.failSaves = false;
    expect(await queue.reopenStorage()).toBe(true);
    await settle();
    await queue.pump();
    expect(harness.started).toEqual(['t1']);
    expect(harness.state.get('t1')?.status).toBe('failed');
    expect(harness.state.get('t1')?.error?.code).toBe('llm_timeout');
    expect(harness.state.get('t1')?.result?.text).toBe('answer');
    expect(queue.stats.pendingTransitions).toBe(0);
    queue.shutdown();
  });

  test('cancel merges into pending transitions and settles pending context updates', async () => {
    const harness = createHarness();
    let resolved = false;
    const queue = new TaskQueue({
      state: harness.state,
      scheduler: harness.scheduler,
      clock: harness.clock,
      reporter: () => undefined,
      runTask: async (task, context) => {
        harness.state.failSaves = true;
        await context.update({ result: taskResult() });
        resolved = true;
        return { kind: 'done' };
      },
    });
    harness.state.tasks.set('t1', makeTask('t1'));
    queue.enqueue('t1');
    await queue.pump();
    await settle();
    await settle();
    expect(queue.stats.pendingTransitions).toBe(1);
    expect(await queue.cancel('t1')).toBe(false);
    await settle();
    expect(resolved).toBe(true);
    expect(queue.getTask('t1')?.status).toBe('running');
    expect(queue.stats.pendingTransitions).toBe(1);

    harness.state.failSaves = false;
    expect(await queue.reopenStorage()).toBe(true);
    expect(harness.state.get('t1')?.status).toBe('cancelled');
    expect(queue.stats.pendingTransitions).toBe(0);
    queue.shutdown();
  });

  test('records unconfirmed cancellation of a pending retry while storage is degraded', async () => {
    const harness = createHarness();
    const queue = new TaskQueue({
      state: harness.state,
      scheduler: harness.scheduler,
      clock: harness.clock,
      reporter: () => undefined,
      runTask: async () => {
        harness.state.failSaves = true;
        return { kind: 'retry', error: rateLimited(), delayMs: 500 };
      },
    });
    harness.state.tasks.set('t1', makeTask('t1'));
    queue.enqueue('t1');
    await queue.pump();
    await settle();
    await settle();
    expect(queue.stats.pendingTransitions).toBe(1);
    expect(queue.stats.retryTimers).toBe(0);
    expect(queue.getTask('t1')?.status).toBe('running');
    expect(await queue.cancel('t1')).toBe(false);
    expect(queue.getTask('t1')?.status).toBe('running');
    expect(queue.stats.pendingTransitions).toBe(1);

    harness.state.failSaves = false;
    expect(await queue.reopenStorage()).toBe(true);
    expect(harness.state.get('t1')?.status).toBe('cancelled');
    expect(queue.stats.pendingTransitions).toBe(0);
    queue.shutdown();
  });

  test('cancel during a blocked launch save starts no provider', async () => {
    const harness = createHarness();
    const saveEntered = deferred<void>();
    const gate = deferred<void>();
    let gated = false;
    harness.state.saveHook = async (record) => {
      if (!gated && record.status === 'running') {
        gated = true;
        saveEntered.resolve();
        await gate.promise;
      }
    };
    const queue = createQueue(harness, { concurrency: 1 });
    harness.state.tasks.set('t1', makeTask('t1'));
    queue.enqueue('t1');
    await saveEntered.promise;
    const cancelling = queue.cancel('t1');
    gate.resolve();
    expect(await cancelling).toBe(true);
    await settle();
    await queue.pump();
    expect(harness.started).toEqual([]);
    expect(harness.state.get('t1')?.status).toBe('cancelled');
    queue.shutdown();
  });

  test('shutdown settles pending context updates and retains unconfirmed transitions', async () => {
    const harness = createHarness();
    let resolved = false;
    const queue = new TaskQueue({
      state: harness.state,
      scheduler: harness.scheduler,
      clock: harness.clock,
      reporter: () => undefined,
      runTask: async (task, context) => {
        harness.state.failSaves = true;
        await context.update({ result: taskResult() });
        resolved = true;
        return { kind: 'done' };
      },
    });
    harness.state.tasks.set('t1', makeTask('t1'));
    queue.enqueue('t1');
    await queue.pump();
    await settle();
    await settle();
    expect(queue.stats.pendingTransitions).toBe(1);
    queue.shutdown();
    await settle();
    expect(resolved).toBe(true);
    expect(queue.pendingTransitionCount).toBe(1);
    expect(queue.stats.shutdown).toBe(true);
  });

  test('reopen rejects concurrent reloads and reconciles updates injected during reload', async () => {
    const harness = createHarness();
    const trigger = deferred<void>();
    const updateCalled = deferred<void>();
    const queue = new TaskQueue({
      state: harness.state,
      scheduler: harness.scheduler,
      clock: harness.clock,
      reporter: () => undefined,
      runTask: async (task, context) => {
        await trigger.promise;
        const pending = context.update({ result: taskResult() });
        updateCalled.resolve();
        await pending;
        return { kind: 'done' };
      },
    });
    harness.state.tasks.set('t1', makeTask('t1'));
    queue.enqueue('t1');
    await queue.pump();
    await settle();
    harness.state.reloadHook = async () => {
      trigger.resolve();
      await updateCalled.promise;
      await settle();
    };
    const first = queue.reopenStorage();
    expect(await queue.reopenStorage()).toBe(false);
    expect(await first).toBe(true);
    expect(queue.stats.pendingTransitions).toBe(0);
    expect(harness.state.get('t1')?.result?.text).toBe('answer');
    await settle();
    await settle();
    await queue.pump();
    expect(harness.state.get('t1')?.status).toBe('succeeded');
    expect(queue.isAdmissionPaused).toBe(false);
    queue.shutdown();
  });

  test('drains delayed retries in deterministic earliest-deadline order', async () => {
    const harness = createHarness();
    const queue = createQueue(harness, {
      concurrency: 1,
      queueCapacity: 10,
      maxRetryTimers: 1,
      maxAttempts: 5,
    });
    const delays = [
      ['d500', 500],
      ['d100', 100],
      ['d300', 300],
      ['d200', 200],
    ] as const;
    for (const [id, delay] of delays) {
      harness.state.tasks.set(
        id,
        makeTask(id, {
          attempts: 1,
          nextAttemptAt: iso(BASE_TIME + delay),
          error: rateLimited(),
        }),
      );
    }
    const summary = await queue.recover();
    expect(summary.queued).toBe(4);
    expect(harness.scheduler.scheduled).toHaveLength(1);
    expect(harness.scheduler.scheduled[0]?.delayMs).toBe(100);

    const expectedTimerDelays = [100, 100, 100, 200];
    for (const [index, delay] of [100, 200, 300, 500].entries()) {
      const expectedId = `d${delay}`;
      harness.now.value = BASE_TIME + delay;
      const timer = harness.scheduler.runNext();
      expect(timer?.delayMs).toBe(expectedTimerDelays[index]);
      await settle();
      await queue.pump();
      await settle();
      expect(harness.started[harness.started.length - 1]).toBe(expectedId);
      harness.controls.get(expectedId)?.resolve({ kind: 'done' });
      await settle();
      await queue.pump();
      await settle();
    }
    expect(harness.started).toEqual(['d100', 'd200', 'd300', 'd500']);
    queue.shutdown();
  });

  test('recovered work is not starved by continuous ready admissions', async () => {
    const harness = createHarness();
    const queue = createQueue(harness, { concurrency: 1, queueCapacity: 10, maxAttempts: 3 });
    harness.state.tasks.set('blocker', makeTask('blocker'));
    queue.enqueue('blocker');
    await queue.pump();
    await settle();
    expect(harness.started).toEqual(['blocker']);

    harness.state.tasks.set('recovered', makeTask('recovered'));
    const summary = await queue.recover();
    expect(summary.queued).toBe(1);
    for (const id of ['n1', 'n2', 'n3', 'n4']) {
      harness.state.tasks.set(id, makeTask(id));
      expect(queue.enqueue(id).ok).toBe(true);
    }
    harness.controls.get('blocker')?.resolve({ kind: 'done' });
    await settle();
    await queue.pump();
    await settle();
    if (!harness.started.includes('recovered')) {
      const launchedReady = harness.started[harness.started.length - 1] as string;
      harness.controls.get(launchedReady)?.resolve({ kind: 'done' });
      await settle();
      await queue.pump();
      await settle();
    }
    expect(harness.started).toContain('recovered');
    expect(harness.started.indexOf('recovered')).toBeLessThanOrEqual(2);
    queue.shutdown();
  });

  test('ambiguous final-attempt launch save still runs once after reopen', async () => {
    const harness = createHarness();
    const queue = createQueue(harness, { concurrency: 1, maxAttempts: 1 });
    harness.state.tasks.set('t1', makeTask('t1'));
    harness.state.failSaves = true;
    harness.state.failAfterWrite = true;
    queue.enqueue('t1');
    await queue.pump();
    await settle();
    expect(harness.started).toEqual([]);
    expect(harness.state.get('t1')?.status).toBe('running');
    expect(harness.state.get('t1')?.startedAt).toBe(iso(BASE_TIME));
    expect(queue.isAdmissionPaused).toBe(true);

    harness.state.failSaves = false;
    expect(await queue.reopenStorage()).toBe(true);
    await settle();
    await queue.pump();
    await settle();
    expect(harness.started).toEqual(['t1']);
    expect(harness.state.get('t1')?.attempts).toBe(1);
    harness.controls.get('t1')?.resolve({ kind: 'done' });
    await settle();
    await settle();
    await queue.pump();
    expect(harness.state.get('t1')?.status).toBe('succeeded');
    expect(harness.started).toEqual(['t1']);
    queue.shutdown();
  });

  test('hard restart after provider start without progress respects attempt budget and tool safety', async () => {
    const finalHarness = createHarness();
    finalHarness.state.tasks.set('final', makeTask('final'));
    const finalQueue = createQueue(finalHarness, { concurrency: 1, maxAttempts: 1 });
    finalQueue.enqueue('final');
    await finalQueue.pump();
    await settle();
    expect(finalHarness.started).toEqual(['final']);
    expect(finalHarness.state.get('final')?.status).toBe('running');
    expect(finalHarness.state.get('final')?.startedAt).toBe(iso(BASE_TIME));
    finalQueue.shutdown();

    const restartedFinal = createQueue(finalHarness, { concurrency: 1, maxAttempts: 1 });
    const finalSummary = await restartedFinal.recover();
    expect(finalSummary.failed).toBe(1);
    expect(finalHarness.started).toEqual(['final']);
    expect(finalHarness.state.get('final')?.status).toBe('failed');
    expect(finalHarness.state.get('final')?.error?.code).toBe('llm_interrupted');
    restartedFinal.shutdown();

    const toolHarness = createHarness();
    const toolBase = makeTask('tool-run');
    toolHarness.state.tasks.set(
      'tool-run',
      makeTask('tool-run', {
        routeSnapshot: {
          ...toolBase.routeSnapshot,
          toolPolicy: { preapproved: [], unmatched: 'deny', web: true },
        },
      }),
    );
    const toolQueue = createQueue(toolHarness, { concurrency: 1, maxAttempts: 3 });
    toolQueue.enqueue('tool-run');
    await toolQueue.pump();
    await settle();
    expect(toolHarness.started).toEqual(['tool-run']);
    expect(toolHarness.state.get('tool-run')?.startedAt).toBe(iso(BASE_TIME));
    toolQueue.shutdown();

    const restartedTool = createQueue(toolHarness, { concurrency: 1, maxAttempts: 3 });
    const toolSummary = await restartedTool.recover();
    expect(toolSummary.failed).toBe(1);
    expect(toolHarness.started).toEqual(['tool-run']);
    expect(toolHarness.state.get('tool-run')?.status).toBe('failed');
    expect(toolHarness.state.get('tool-run')?.error?.code).toBe('llm_interrupted');
    restartedTool.shutdown();
  });

  test('replays permission cleanup on matched terminal pending transitions', async () => {
    const harness = createHarness();
    let calls = 0;
    const queue = new TaskQueue({
      state: harness.state,
      scheduler: harness.scheduler,
      clock: harness.clock,
      reporter: () => undefined,
      runTask: async () => {
        calls += 1;
        harness.state.failSaves = true;
        harness.state.failAfterWrite = true;
        return { kind: 'done' };
      },
    });
    harness.state.tasks.set('t1', makeTask('t1'));
    queue.enqueue('t1');
    await queue.pump();
    await settle();
    await settle();
    expect(calls).toBe(1);
    expect(harness.state.get('t1')?.status).toBe('succeeded');
    expect(queue.stats.pendingTransitions).toBe(1);

    harness.state.failSaves = false;
    harness.state.failNextClear = 1;
    expect(await queue.reopenStorage()).toBe(false);
    expect(queue.isAdmissionPaused).toBe(true);
    expect(queue.storageFailure?.operation).toBe('clear-permissions');
    expect(queue.stats.pendingTransitions).toBe(1);

    expect(await queue.reopenStorage()).toBe(true);
    expect(
      harness.state.clearedPermissions.filter((id) => id === 't1').length,
    ).toBeGreaterThanOrEqual(2);
    expect(queue.stats.pendingTransitions).toBe(0);
    expect(queue.getTask('t1')?.status).toBe('succeeded');
    expect(calls).toBe(1);
    queue.shutdown();
  });

  test('propagates permission cleanup failure during recovery and retries on reopen', async () => {
    const harness = createHarness();
    const queue = createQueue(harness, { concurrency: 1, maxAttempts: 3 });
    harness.state.tasks.set(
      'running',
      makeTask('running', { status: 'running', attempts: 1, startedAt: iso(BASE_TIME) }),
    );
    harness.state.failNextClear = 1;
    const summary = await queue.recover();
    expect(summary.skipped).toBe(1);
    expect(queue.isAdmissionPaused).toBe(true);
    expect(queue.storageFailure?.operation).toBe('clear-permissions');
    expect(harness.started).toEqual([]);

    expect(await queue.reopenStorage()).toBe(true);
    await settle();
    await queue.pump();
    await settle();
    expect(harness.started).toEqual(['running']);
    expect(harness.state.get('running')?.attempts).toBe(2);
    expect(
      harness.state.clearedPermissions.filter((id) => id === 'running').length,
    ).toBeGreaterThanOrEqual(2);
    queue.shutdown();
  });

  test('reserves capacity before enqueue and holds admission until released', async () => {
    const harness = createHarness();
    const queue = createQueue(harness, { concurrency: 1, queueCapacity: 2 });
    harness.state.tasks.set('a', makeTask('a'));
    harness.state.tasks.set('b', makeTask('b'));
    const first = queue.reserveCapacity('a');
    const second = queue.reserveCapacity('b');
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    const rejected = queue.reserveCapacity('c');
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.error.code).toBe('queue_full');

    queue.holdAdmission();
    expect(queue.enqueue('a', first.reservation)).toMatchObject({
      ok: true,
      deduplicated: false,
    });
    expect(queue.enqueue('b', second.reservation)).toMatchObject({
      ok: true,
      deduplicated: false,
    });
    await queue.pump();
    await settle();
    expect(harness.started).toEqual([]);
    queue.resumeAdmission();
    await queue.pump();
    await settle();
    expect(harness.started).toEqual(['a']);
    queue.shutdown();

    const harness2 = createHarness();
    const queue2 = createQueue(harness2, { concurrency: 1, queueCapacity: 1 });
    harness2.state.tasks.set('a', makeTask('a'));
    harness2.state.tasks.set('b', makeTask('b'));
    const reservation = queue2.reserveCapacity('a');
    expect(reservation.ok).toBe(true);
    if (!reservation.ok) return;
    expect(queue2.reserveCapacity('b').ok).toBe(false);
    expect(queue2.releaseCapacityReservation(reservation.reservation)).toBe(true);
    const replacement = queue2.reserveCapacity('b');
    expect(replacement.ok).toBe(true);
    queue2.shutdown();
  });

  test('shutdown clears queues, active runs, permission waits and retry timers', async () => {
    const harness = createHarness();
    const marked = deferred<void>();
    const signals = new Map<string, AbortSignal>();
    const queue = new TaskQueue({
      state: harness.state,
      scheduler: harness.scheduler,
      clock: harness.clock,
      reporter: () => undefined,
      concurrency: 2,
      runTask: async (task, context) => {
        signals.set(task.id, context.signal);
        if (task.id === 'permission') {
          await queue.markAwaitingPermission(task.id);
          marked.resolve();
        }
        if (task.id === 'retry') {
          return { kind: 'retry', error: rateLimited(), delayMs: 1000 };
        }
        return deferred<TaskRunOutcome>().promise;
      },
    });
    harness.state.tasks.set('permission', makeTask('permission'));
    harness.state.tasks.set('retry', makeTask('retry'));
    harness.state.tasks.set('queued', makeTask('queued'));
    queue.enqueue('permission');
    queue.enqueue('retry');
    queue.enqueue('queued');
    await queue.pump();
    await marked.promise;
    await settle();
    expect(harness.scheduler.size).toBeGreaterThan(0);
    queue.shutdown();
    expect(queue.stats).toMatchObject({
      queued: 0,
      active: 0,
      awaitingPermission: 0,
      retryTimers: 0,
      shutdown: true,
    });
    expect(harness.scheduler.size).toBe(0);
    expect(signals.get('permission')?.aborted).toBe(true);
    for (const signal of signals.values()) {
      if (signal !== signals.get('retry')) expect(signal.aborted).toBe(true);
    }
    const enqueuedAfterShutdown = queue.enqueue('queued');
    expect(enqueuedAfterShutdown.ok).toBe(false);
    expect(enqueuedAfterShutdown.error?.code).toBe('llm_cancelled');
    await expect(queue.recover()).rejects.toThrow('Cannot recover a shut down TaskQueue');
  });
});
