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

  get(taskId: string): TaskRecord | undefined {
    return this.tasks.get(taskId);
  }

  list(): readonly TaskRecord[] {
    return [...this.tasks.values()];
  }

  async save(record: TaskRecord): Promise<void> {
    this.tasks.set(record.id, record);
  }

  async clearPermissionsForTask(taskId: string): Promise<void> {
    this.clearedPermissions.push(taskId);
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
    schemaVersion: 1,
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
    const queue = createQueue(harness, { concurrency: 1, queueCapacity: 3 });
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
    queue.shutdown();
    queue2.shutdown();
  });

  test('fails retries when the retry timer bound is reached', async () => {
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
    const statuses = [harness.state.get('r1'), harness.state.get('r2')];
    expect(statuses.some((record) => record?.status === 'failed')).toBe(true);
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
