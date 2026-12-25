import { setImmediate as flushImmediate } from 'node:timers/promises';
import { describe, expect, test } from 'vitest';
import type { TaskRecord, TaskStatus } from '@ophinion/protocol/llm/descriptor';
import {
  TaskQueue,
  type TaskQueueScheduler,
  type TaskQueueState,
  type TaskRunOutcome,
} from './task-queue.js';

const BASE_TIME = Date.parse('2026-01-01T12:00:00.000Z');

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

class ManualScheduler implements TaskQueueScheduler {
  private readonly timers = new Map<number, { callback: () => void; delayMs: number }>();
  private nextId = 1;

  get size(): number {
    return this.timers.size;
  }

  get delays(): number[] {
    return [...this.timers.values()].map((timer) => timer.delayMs);
  }

  setTimeout(callback: () => void, delayMs: number): unknown {
    const id = this.nextId;
    this.nextId += 1;
    this.timers.set(id, { callback, delayMs });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  runNext(): { callback: () => void; delayMs: number } | undefined {
    const entry = this.timers.entries().next();
    if (entry.done) return undefined;
    const [id, timer] = entry.value;
    this.timers.delete(id);
    timer.callback();
    return timer;
  }
}

class MemoryQueueState implements TaskQueueState {
  readonly tasks = new Map<string, TaskRecord>();
  readonly saves: TaskRecord[] = [];
  failSaves = false;
  saveHook: ((record: TaskRecord) => Promise<void> | void) | undefined;

  get(taskId: string): TaskRecord | undefined {
    return this.tasks.get(taskId);
  }

  list(): readonly TaskRecord[] {
    return [...this.tasks.values()];
  }

  async save(record: TaskRecord): Promise<void> {
    this.saves.push(record);
    if (this.saveHook) await this.saveHook(record);
    if (this.failSaves) throw new Error('disk full');
    this.tasks.set(record.id, record);
  }

  async reload(): Promise<void> {
    return undefined;
  }

  async clearPermissionsForTask(): Promise<void> {
    return undefined;
  }
}

function makeTask(id: string, overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id,
    callerId: 'caller-1',
    idempotencyKey: `key-${id}`,
    payloadHash: `hash-${id}`,
    purpose: 'grading',
    request: { purpose: 'grading', messages: [{ role: 'user', content: id }] },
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

describe('task queue transition and permission recovery', () => {
  test('a throwing state listener does not turn a confirmed launch into a second launch', async () => {
    const state = new MemoryQueueState();
    const reported: string[] = [];
    let throwOnRunning = true;
    const queue = new TaskQueue({
      state,
      scheduler: new ManualScheduler(),
      clock: () => BASE_TIME,
      reporter: (_error, context) => reported.push(context.operation),
      runTask: async () => ({ kind: 'done' }),
      onStateChange: (record) => {
        if (record.status === 'running' && throwOnRunning) {
          throwOnRunning = false;
          throw new Error('listener failed');
        }
      },
    });
    state.tasks.set('t1', makeTask('t1'));
    expect(queue.enqueue('t1').ok).toBe(true);
    await queue.pump();
    await flushImmediate();
    await flushImmediate();
    expect(state.saves.map((record) => record.status)).toEqual(['running', 'succeeded']);
    expect(state.get('t1')?.status).toBe('succeeded');
    expect(queue.storageFailure).toBeUndefined();
    expect(queue.isAdmissionPaused).toBe(false);
    expect(reported).toContain('state-change-callback');
    queue.shutdown();
  });

  test('an already expired permission wait reports its request id and fails with timeout', async () => {
    const state = new MemoryQueueState();
    const clock = { now: BASE_TIME };
    const timeouts: Array<{ taskId: string; requestId: string | undefined }> = [];
    const queue = new TaskQueue({
      state,
      scheduler: new ManualScheduler(),
      clock: () => clock.now,
      reporter: () => undefined,
      permissionTimeoutMs: 1000,
      onPermissionTimeout: (task, requestId) => timeouts.push({ taskId: task.id, requestId }),
      runTask: async (task) => {
        clock.now = BASE_TIME + 5000;
        await queue.markAwaitingPermission(task.id, { requestId: 'req-expired' });
        return new Promise<TaskRunOutcome>(() => undefined);
      },
    });
    state.tasks.set('t1', makeTask('t1', { deadlineAt: iso(BASE_TIME + 1000) }));
    queue.enqueue('t1');
    await queue.pump();
    await flushImmediate();
    expect(state.get('t1')?.status).toBe('failed');
    expect(state.get('t1')?.error?.code).toBe('llm_timeout');
    expect(timeouts).toEqual([{ taskId: 't1', requestId: 'req-expired' }]);
    queue.shutdown();
  });

  test('a failed awaiting-permission save still bounds the wait and keeps the request id', async () => {
    const state = new MemoryQueueState();
    const scheduler = new ManualScheduler();
    const clock = { now: BASE_TIME };
    const timeouts: Array<{ taskId: string; requestId: string | undefined }> = [];
    let marked!: () => void;
    const markedPromise = new Promise<void>((resolve) => {
      marked = resolve;
    });
    const queue = new TaskQueue({
      state,
      scheduler,
      clock: () => clock.now,
      reporter: () => undefined,
      permissionTimeoutMs: 1000,
      onPermissionTimeout: (task, requestId) => timeouts.push({ taskId: task.id, requestId }),
      runTask: async (task) => {
        state.failSaves = true;
        await queue
          .markAwaitingPermission(task.id, { requestId: 'req-fail', timeoutMs: 1000 })
          .catch(() => undefined);
        marked();
        return new Promise<TaskRunOutcome>(() => undefined);
      },
    });
    state.tasks.set('t1', makeTask('t1'));
    queue.enqueue('t1');
    await queue.pump();
    await markedPromise;
    expect(queue.isAdmissionPaused).toBe(true);
    expect(queue.pendingPermissionCount).toBe(1);
    expect(scheduler.delays).toEqual([1000]);

    clock.now += 1000;
    expect(scheduler.runNext()?.delayMs).toBe(1000);
    await flushImmediate();
    await flushImmediate();
    expect(timeouts).toEqual([{ taskId: 't1', requestId: 'req-fail' }]);

    state.failSaves = false;
    expect(await queue.reopenStorage()).toBe(true);
    await flushImmediate();
    expect(state.get('t1')?.status).toBe('failed');
    expect(state.get('t1')?.error?.code).toBe('llm_permission_timeout');
    queue.shutdown();
  });

  test('a failed permission resolution keeps the original timeout armed', async () => {
    const state = new MemoryQueueState();
    const scheduler = new ManualScheduler();
    const clock = { now: BASE_TIME };
    const timeouts: Array<{ taskId: string; requestId: string | undefined }> = [];
    let marked!: () => void;
    const markedPromise = new Promise<void>((resolve) => {
      marked = resolve;
    });
    const queue = new TaskQueue({
      state,
      scheduler,
      clock: () => clock.now,
      reporter: () => undefined,
      permissionTimeoutMs: 5000,
      onPermissionTimeout: (task, requestId) => timeouts.push({ taskId: task.id, requestId }),
      runTask: async (task) => {
        await queue.markAwaitingPermission(task.id, { requestId: 'req-resolve', timeoutMs: 4000 });
        marked();
        return new Promise<TaskRunOutcome>(() => undefined);
      },
    });
    state.tasks.set('t1', makeTask('t1'));
    queue.enqueue('t1');
    await queue.pump();
    await markedPromise;
    expect(scheduler.delays).toEqual([4000]);

    state.failSaves = true;
    await expect(queue.resolvePermission('t1')).rejects.toThrow('disk full');
    expect(queue.pendingPermissionCount).toBe(1);
    expect(scheduler.delays).toEqual([4000]);

    clock.now += 4000;
    expect(scheduler.runNext()?.delayMs).toBe(4000);
    await flushImmediate();
    await flushImmediate();
    expect(timeouts).toEqual([{ taskId: 't1', requestId: 'req-resolve' }]);

    state.failSaves = false;
    expect(await queue.reopenStorage()).toBe(true);
    await flushImmediate();
    expect(state.get('t1')?.status).toBe('failed');
    expect(state.get('t1')?.error?.code).toBe('llm_permission_timeout');
    queue.shutdown();
  });

  test('storage recovery reconciles unmanaged tasks before admission resumes', async () => {
    const state = new MemoryQueueState();
    const scheduler = new ManualScheduler();
    const clock = { now: BASE_TIME };
    const pausedDuringRecovery: boolean[] = [];
    const recovered: Array<{ status: TaskStatus | undefined; paused: boolean }> = [];
    const queue = new TaskQueue({
      state,
      scheduler,
      clock: () => clock.now,
      reporter: () => undefined,
      concurrency: 1,
      runTask: async () => new Promise<TaskRunOutcome>(() => undefined),
      onStorageRecovered: () => {
        recovered.push({ status: state.get('t2')?.status, paused: queue.isAdmissionPaused });
      },
    });
    state.tasks.set(
      't2',
      makeTask('t2', { status: 'running', attempts: 1, startedAt: iso(BASE_TIME) }),
    );
    state.saveHook = (record) => {
      if (record.id === 't2' && record.status === 'queued') {
        pausedDuringRecovery.push(queue.isAdmissionPaused);
      }
    };
    queue.noteStorageFailure(new Error('disk full'), { operation: 'launch-save', taskId: 't2' });
    expect(queue.isAdmissionPaused).toBe(true);

    expect(await queue.reopenStorage()).toBe(true);
    expect(pausedDuringRecovery).toEqual([true]);
    expect(recovered).toEqual([{ status: 'queued', paused: false }]);
    expect(queue.isAdmissionPaused).toBe(false);
    await flushImmediate();
    await queue.pump();
    expect(state.get('t2')?.status).toBe('running');
    expect(state.get('t2')?.attempts).toBe(2);
    queue.shutdown();
  });
});
