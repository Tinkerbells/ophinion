import { describe, expect, test } from 'vitest';
import {
  llmSyncResources,
  type TaskContentDelta,
  type TaskContentSnapshot,
  type TaskContentSyncArgs,
  type TaskStatus,
} from '@ophinion/protocol/llm';
import { SyncSequencer } from '../sync/index.js';
import { createInMemorySyncDelivery } from '../sync/delivery.js';
import { handleSyncRequest, type SyncBackend, type SyncLiveFrame } from '../sync/handler.js';
import {
  TaskContentBuffer,
  TaskContentService,
  TASK_CONTENT_COALESCE_WINDOW_MS,
} from './task-content.js';

class FakeScheduler {
  private readonly timers = new Map<number, { callback: () => void; delayMs: number }>();
  private nextId = 1;

  get size(): number {
    return this.timers.size;
  }

  delays(): number[] {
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

  runAll(): void {
    for (const [id, timer] of [...this.timers]) {
      this.timers.delete(id);
      timer.callback();
    }
  }
}

function makeBuffer(
  scheduler: FakeScheduler,
  now: { value: number },
  overrides: Partial<ConstructorParameters<typeof TaskContentBuffer>[0]> = {},
) {
  const deltas: TaskContentDelta[] = [];
  const buffer = new TaskContentBuffer({
    scheduler,
    now: () => now.value,
    onDelta: (delta) => deltas.push(delta),
    ...overrides,
  });
  return { buffer, deltas };
}

function deltaEvent(
  taskId: string,
  attempt: number,
  segment: number,
  kind: 'text' | 'reasoning',
  delta: string,
) {
  return { type: 'delta' as const, taskId, attempt, segment, kind, delta };
}

function segmentEvent(taskId: string, attempt: number, segment: number) {
  return { type: 'segment_start' as const, taskId, attempt, segment };
}

describe('TaskContentBuffer', () => {
  test('flushes the leading delta immediately and coalesces the trailing burst', () => {
    const scheduler = new FakeScheduler();
    const now = { value: 1000 };
    const { buffer, deltas } = makeBuffer(scheduler, now);
    buffer.startSegment(1, 1);

    buffer.apply(deltaEvent('t1', 1, 1, 'text', 'a'));
    expect(deltas).toEqual([{ attempt: 1, segment: 1, seq: 1, kind: 'text', delta: 'a' }]);
    expect(scheduler.size).toBe(0);

    buffer.apply(deltaEvent('t1', 1, 1, 'text', 'b'));
    now.value += 10;
    buffer.apply(deltaEvent('t1', 1, 1, 'text', 'c'));
    expect(deltas).toHaveLength(1);
    expect(scheduler.size).toBe(1);
    expect(scheduler.delays()).toEqual([TASK_CONTENT_COALESCE_WINDOW_MS]);

    scheduler.runAll();
    expect(deltas).toEqual([
      { attempt: 1, segment: 1, seq: 1, kind: 'text', delta: 'a' },
      { attempt: 1, segment: 1, seq: 2, kind: 'text', delta: 'bc' },
    ]);
    expect(buffer.snapshot()).toMatchObject({ seq: 2, text: 'abc', reasoning: '' });
  });

  test('flushes pending content on segment boundaries and keeps sequence monotonic', () => {
    const scheduler = new FakeScheduler();
    const now = { value: 1000 };
    const { buffer, deltas } = makeBuffer(scheduler, now);
    buffer.startSegment(1, 1);
    buffer.apply(deltaEvent('t1', 1, 1, 'text', 'old'));

    buffer.apply(deltaEvent('t1', 1, 1, 'text', ' tail'));
    expect(deltas).toHaveLength(1);
    buffer.startSegment(2, 1);

    expect(deltas).toEqual([
      { attempt: 1, segment: 1, seq: 1, kind: 'text', delta: 'old' },
      { attempt: 1, segment: 1, seq: 2, kind: 'text', delta: ' tail' },
    ]);
    expect(buffer.snapshot()).toMatchObject({
      attempt: 2,
      segment: 1,
      seq: 2,
      text: '',
      reasoning: '',
      truncated: false,
    });

    // Late deltas from the abandoned attempt are ignored.
    buffer.apply(deltaEvent('t1', 1, 1, 'text', 'stale'));
    expect(deltas).toHaveLength(2);

    buffer.apply(deltaEvent('t1', 2, 1, 'reasoning', 'why'));
    expect(deltas.at(-1)).toEqual({
      attempt: 2,
      segment: 1,
      seq: 3,
      kind: 'reasoning',
      delta: 'why',
    });
  });

  test('snapshot flushes pending content so late subscribers start after the last delta', () => {
    const scheduler = new FakeScheduler();
    const now = { value: 1000 };
    const { buffer, deltas } = makeBuffer(scheduler, now);
    buffer.startSegment(1, 1);
    buffer.apply(deltaEvent('t1', 1, 1, 'text', 'hi'));
    buffer.apply(deltaEvent('t1', 1, 1, 'text', ' there'));

    const snapshot = buffer.snapshot();
    expect(snapshot).toEqual({
      attempt: 1,
      segment: 1,
      seq: 2,
      text: 'hi there',
      reasoning: '',
      truncated: false,
    });
    expect(deltas).toHaveLength(2);
    expect(scheduler.size).toBe(0);
  });

  test('bounds pending bursts and truncates accumulated content with a marker', () => {
    const scheduler = new FakeScheduler();
    const now = { value: 1000 };
    const { buffer, deltas } = makeBuffer(scheduler, now, {
      maxAccumulatedBytes: 5,
      maxPendingEvents: 2,
    });
    buffer.startSegment(1, 1);
    buffer.apply(deltaEvent('t1', 1, 1, 'text', 'ab'));

    // Alternating kinds cannot merge and exceed maxPendingEvents, forcing a bounded flush.
    buffer.apply(deltaEvent('t1', 1, 1, 'text', 'c'));
    buffer.apply(deltaEvent('t1', 1, 1, 'reasoning', 'r'));
    buffer.apply(deltaEvent('t1', 1, 1, 'text', 'd'));
    expect(deltas.map((delta) => [delta.kind, delta.delta])).toEqual([
      ['text', 'ab'],
      ['text', 'c'],
      ['reasoning', 'r'],
      ['text', 'd'],
    ]);
    expect(scheduler.size).toBe(0);

    // Exceeding the accumulated byte bound keeps the bounded prefix and stops later deltas.
    buffer.apply(deltaEvent('t1', 1, 1, 'text', 'EFG'));
    scheduler.runAll();
    expect(deltas.map((delta) => delta.delta)).toEqual(['ab', 'c', 'r', 'd', 'E']);
    const deltaCount = deltas.length;
    buffer.apply(deltaEvent('t1', 1, 1, 'text', 'more'));
    expect(deltas).toHaveLength(deltaCount);
    expect(buffer.isTruncated).toBe(true);
    expect(buffer.snapshot()).toMatchObject({ text: 'abcdE', truncated: true });
  });

  test('flushes pending content at the maxPendingBytes bound before the trailing timer', () => {
    const scheduler = new FakeScheduler();
    const now = { value: 1000 };
    const { buffer, deltas } = makeBuffer(scheduler, now, { maxPendingBytes: 4 });
    buffer.startSegment(1, 1);
    buffer.apply(deltaEvent('t1', 1, 1, 'text', 'a'));
    now.value += 10;
    buffer.apply(deltaEvent('t1', 1, 1, 'text', 'bc'));
    buffer.apply(deltaEvent('t1', 1, 1, 'text', 'de'));
    expect(scheduler.size).toBe(1);
    buffer.apply(deltaEvent('t1', 1, 1, 'text', 'f'));
    expect(scheduler.size).toBe(0);
    expect(deltas.map((delta) => delta.delta)).toEqual(['a', 'bcdef']);
  });

  test('keeps text and reasoning within protocol character limits at truncation', () => {
    const scheduler = new FakeScheduler();
    const now = { value: 1000 };
    const { buffer, deltas } = makeBuffer(scheduler, now);
    buffer.startSegment(1, 1);
    const first = 'a'.repeat(600_000);
    const second = 'b'.repeat(600_000);
    buffer.apply(deltaEvent('t1', 1, 1, 'text', first));
    buffer.apply(deltaEvent('t1', 1, 1, 'text', second));
    const snapshot = buffer.snapshot();
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.text).toBe(`${first}${'b'.repeat(400_000)}`);
    expect(snapshot.text).toHaveLength(1_000_000);
    expect(deltas.every((delta) => delta.delta.length <= 1_000_000)).toBe(true);
    expect(deltas.map((delta) => delta.delta.length)).toEqual([600_000, 400_000]);
  });

  test('holds back secret prefixes across flush boundaries for text and reasoning', () => {
    const scheduler = new FakeScheduler();
    const now = { value: 1000 };
    const secret = 'supersecret';
    const { buffer, deltas } = makeBuffer(scheduler, now, {
      secretValues: () => [secret],
    });
    buffer.startSegment(1, 1);

    // Leading flush holds the prefix; the next delta completes and redacts the secret.
    buffer.apply(deltaEvent('t1', 1, 1, 'text', 'lead sup'));
    expect(deltas.map((delta) => delta.delta)).toEqual(['lead ']);
    expect(buffer.snapshot().text).toBe('lead ');
    expect(buffer.snapshot().reasoning).toBe('');
    now.value += 60;
    buffer.apply(deltaEvent('t1', 1, 1, 'text', 'ersecret tail'));
    expect(deltas.map((delta) => delta.delta)).toEqual(['lead ', '[redacted] tail']);
    expect(JSON.stringify(deltas)).not.toContain('sup');
    expect(JSON.stringify(buffer.snapshot())).not.toContain('sup');

    // Reasoning secret split across two trailing intervals.
    now.value += 10;
    buffer.apply(deltaEvent('t1', 1, 1, 'reasoning', 'why sup'));
    scheduler.runAll();
    const reasoningBefore = buffer.snapshot().reasoning;
    expect(reasoningBefore).toBe('why ');
    expect(JSON.stringify(buffer.snapshot())).not.toContain('sup');
    now.value += 60;
    buffer.apply(deltaEvent('t1', 1, 1, 'reasoning', 'ersecret!'));
    const snapshot = buffer.snapshot();
    expect(snapshot.reasoning).toBe('why [redacted]!');
    expect(snapshot.text).toBe('lead [redacted] tail');
    expect(JSON.stringify(snapshot)).not.toContain(secret);
    expect(JSON.stringify(snapshot)).not.toContain('sup');
    expect(JSON.stringify(deltas)).not.toContain(secret);
    expect(JSON.stringify(deltas)).not.toContain('sup');
  });

  test('does not re-redact replacement markers from an earlier redaction pass', () => {
    const scheduler = new FakeScheduler();
    const now = { value: 1000 };
    const { buffer, deltas } = makeBuffer(scheduler, now, {
      redact: () => '[redacted]',
      secretValues: () => ['redacted'],
    });
    buffer.startSegment(1, 1);
    buffer.apply(deltaEvent('t1', 1, 1, 'text', 'ignored'));
    expect(deltas.map((delta) => delta.delta)).toEqual(['[redacted]']);
    expect(buffer.snapshot().text).toBe('[redacted]');
  });

  test('redacts coalesced content including secrets split across delta boundaries', () => {
    const scheduler = new FakeScheduler();
    const now = { value: 1000 };
    const { buffer, deltas } = makeBuffer(scheduler, now, {
      redact: (text) => text.replaceAll('secret', '[redacted]'),
    });
    buffer.startSegment(1, 1);
    buffer.apply(deltaEvent('t1', 1, 1, 'text', 'ok'));
    buffer.apply(deltaEvent('t1', 1, 1, 'text', 'sec'));
    buffer.apply(deltaEvent('t1', 1, 1, 'text', 'ret'));
    scheduler.runAll();

    expect(deltas.map((delta) => delta.delta)).toEqual(['ok', '[redacted]']);
    expect(buffer.snapshot().text).toBe('ok[redacted]');
  });

  test('releases timers, pending content and late deltas on release', () => {
    const scheduler = new FakeScheduler();
    const now = { value: 1000 };
    const { buffer, deltas } = makeBuffer(scheduler, now);
    buffer.startSegment(1, 1);
    buffer.apply(deltaEvent('t1', 1, 1, 'text', 'a'));
    buffer.apply(deltaEvent('t1', 1, 1, 'text', 'b'));
    expect(scheduler.size).toBe(1);
    buffer.release({ flush: false });
    expect(scheduler.size).toBe(0);
    const count = deltas.length;
    buffer.apply(deltaEvent('t1', 1, 1, 'text', 'later'));
    buffer.startSegment(1, 2);
    expect(deltas).toHaveLength(count);
    expect(buffer.isReleased).toBe(true);
  });
});

function makeService(overrides: Partial<ConstructorParameters<typeof TaskContentService>[0]> = {}) {
  const scheduler = new FakeScheduler();
  const now = { value: 1000 };
  const task = { callerId: 'owner', status: 'running' as TaskStatus, attempts: 1 };
  const service = new TaskContentService({
    sequencer: new SyncSequencer(),
    resolveTask: (taskId) => (taskId === 'task-1' ? { ...task } : undefined),
    scheduler,
    now: () => now.value,
    onError: () => undefined,
    ...overrides,
  });
  return { service, scheduler, now, task };
}

async function readSnapshot(
  service: TaskContentService,
  cursor?: { epoch: string; afterSyncId: number },
): Promise<{ snapshot: TaskContentSnapshot; epoch: string; headSyncId: number; reason?: string }> {
  const result = await service.read({ taskId: 'task-1' }, cursor);
  expect(result.mode).toBe('snapshot');
  if (result.mode !== 'snapshot') throw new Error('expected snapshot');
  return {
    snapshot: result.snapshot,
    epoch: result.epoch,
    headSyncId: result.headSyncId,
    ...(result.reason !== undefined ? { reason: result.reason } : {}),
  };
}

describe('TaskContentService', () => {
  test('flushes pending deltas before terminal release and observer teardown', () => {
    const { service } = makeService();
    const frames: TaskContentDelta[] = [];
    let ends = 0;
    service.subscribe(
      { taskId: 'task-1' },
      (frame) => frames.push(frame.event),
      () => {
        ends += 1;
      },
    );
    service.apply(segmentEvent('task-1', 1, 1));
    service.apply(deltaEvent('task-1', 1, 1, 'text', 'a'));
    service.apply(deltaEvent('task-1', 1, 1, 'text', 'b'));
    expect(frames.map((delta) => delta.delta)).toEqual(['a']);
    service.updateStatus('task-1', 'failed', 1);
    expect(frames.map((delta) => delta.delta)).toEqual(['a', 'b']);
    expect(ends).toBe(1);
    expect(service.hasActiveEntry('task-1')).toBe(false);
    expect(service.subscriberCount('task-1')).toBe(0);
  });

  test('returns snapshots for late subscribers, ordered live frames and gap catch-up', async () => {
    const { service, scheduler, now } = makeService();
    const frames: SyncLiveFrame<TaskContentDelta>[] = [];
    let ended = 0;
    service.apply(segmentEvent('task-1', 1, 1));
    service.apply(deltaEvent('task-1', 1, 1, 'text', 'Hel'));
    const initial = await readSnapshot(service);
    expect(initial).toMatchObject({
      reason: 'no_cursor',
      snapshot: { attempt: 1, segment: 1, seq: 1, text: 'Hel', status: 'running' },
    });
    expect(service.hasActiveEntry('task-1')).toBe(true);

    const detach = service.subscribe(
      { taskId: 'task-1' },
      (frame) => frames.push(frame),
      () => {
        ended += 1;
      },
    );
    service.apply(deltaEvent('task-1', 1, 1, 'text', 'lo'));
    service.apply(deltaEvent('task-1', 1, 1, 'reasoning', 'plan'));
    scheduler.runAll();
    expect(frames.map((frame) => frame.event)).toEqual([
      { attempt: 1, segment: 1, seq: 2, kind: 'text', delta: 'lo' },
      { attempt: 1, segment: 1, seq: 3, kind: 'reasoning', delta: 'plan' },
    ]);
    expect(frames.every((frame) => frame.epoch === initial.epoch)).toBe(true);
    expect(frames[1]!.syncId).toBeGreaterThan(frames[0]!.syncId);

    const sameEpoch = await readSnapshot(service, {
      epoch: initial.epoch,
      afterSyncId: initial.headSyncId,
    });
    expect(sameEpoch.reason).toBe('cursor_expired');
    expect(sameEpoch.snapshot).toMatchObject({
      seq: 3,
      text: 'Hello',
      reasoning: 'plan',
    });

    // A stale cursor recovers strictly from the accumulated snapshot without duplicates.
    now.value += 100;
    service.apply(deltaEvent('task-1', 1, 1, 'text', '!'));
    const caughtUp = await readSnapshot(service, {
      epoch: initial.epoch,
      afterSyncId: initial.headSyncId,
    });
    expect(caughtUp.snapshot).toMatchObject({ seq: 4, text: 'Hello!', reasoning: 'plan' });
    detach();
    expect(ended).toBe(0);
    service.shutdown();
  });

  test('new attempt resets accumulated content but keeps sequence ordering', async () => {
    const { service } = makeService();
    service.apply(segmentEvent('task-1', 1, 1));
    service.apply(deltaEvent('task-1', 1, 1, 'text', 'bad'));
    await readSnapshot(service);

    service.apply(segmentEvent('task-1', 2, 1));
    const reset = await readSnapshot(service);
    expect(reset.snapshot).toMatchObject({
      attempt: 2,
      segment: 1,
      seq: 1,
      text: '',
      reasoning: '',
      truncated: false,
    });
    service.apply(deltaEvent('task-1', 1, 1, 'text', 'late old attempt'));
    service.apply(deltaEvent('task-1', 2, 1, 'text', 'good'));
    const next = await readSnapshot(service);
    expect(next.snapshot).toMatchObject({ attempt: 2, seq: 2, text: 'good' });
  });

  test('private question generation content is not a client stream, even for the local administrator', () => {
    const { service, task } = makeService();
    task.callerId = 'ophinion.exercise-generation';
    expect(service.allow('task-1', { callerId: 'local', admin: true })).toBe(false);
    expect(() => service.authorize('task-1', { callerId: task.callerId })).toThrow(
      'Task was not found',
    );
    service.shutdown();
  });

  test('isolates slow or failing subscribers from task content production', async () => {
    const { service } = makeService();
    const received: TaskContentDelta[] = [];
    const failures: unknown[] = [];
    const isolated = new TaskContentService({
      sequencer: new SyncSequencer(),
      resolveTask: (taskId) =>
        taskId === 'task-1' ? { callerId: 'owner', status: 'running', attempts: 1 } : undefined,
      onError: (error) => failures.push(error),
    });
    isolated.apply(segmentEvent('task-1', 1, 1));
    isolated.subscribe({ taskId: 'task-1' }, () => {
      throw new Error('slow subscriber');
    });
    isolated.subscribe({ taskId: 'task-1' }, (frame) => received.push(frame.event));
    isolated.apply(deltaEvent('task-1', 1, 1, 'text', 'live'));
    expect(received.map((delta) => delta.delta)).toEqual(['live']);
    expect(failures).toHaveLength(1);
    service.shutdown();
    isolated.shutdown();
  });

  test('redacts live updates and releases state on terminal status, cancel and shutdown', async () => {
    const { service, scheduler, task } = makeService({
      redact: (text) => text.replaceAll('secret', '[redacted]'),
    });
    const frames: TaskContentDelta[] = [];
    let ends = 0;
    service.apply(segmentEvent('task-1', 1, 1));
    service.apply(deltaEvent('task-1', 1, 1, 'text', 'ok'));
    service.subscribe(
      { taskId: 'task-1' },
      (frame) => frames.push(frame.event),
      () => {
        ends += 1;
      },
    );
    service.apply(deltaEvent('task-1', 1, 1, 'text', 'sec'));
    service.apply(deltaEvent('task-1', 1, 1, 'text', 'ret'));
    scheduler.runAll();
    expect(frames.map((delta) => delta.delta)).toEqual(['[redacted]']);
    expect(service.snapshot('task-1')).toMatchObject({
      text: 'ok[redacted]',
      seq: 2,
    });

    task.status = 'cancelled';
    service.updateStatus('task-1', 'cancelled', 1);
    expect(ends).toBe(1);
    expect(service.hasActiveEntry('task-1')).toBe(false);
    const deltaCount = frames.length;
    service.apply(deltaEvent('task-1', 1, 1, 'text', 'late'));
    expect(frames).toHaveLength(deltaCount);
    expect(await service.read({ taskId: 'task-1' })).toMatchObject({
      mode: 'snapshot',
      snapshot: { status: 'cancelled', text: '', seq: 0 },
    });

    // Active entries and subscribers are released on shutdown.
    task.status = 'running';
    service.apply(segmentEvent('task-1', 2, 1));
    let shutdownEnded = 0;
    service.subscribe(
      { taskId: 'task-1' },
      () => undefined,
      () => {
        shutdownEnded += 1;
      },
    );
    expect(service.hasActiveEntry('task-1')).toBe(true);
    service.shutdown();
    expect(service.hasActiveEntry('task-1')).toBe(false);
    expect(shutdownEnded).toBe(1);
    let closedEnded = 0;
    service.subscribe(
      { taskId: 'task-1' },
      () => undefined,
      () => {
        closedEnded += 1;
      },
    );
    expect(closedEnded).toBe(1);
  });

  test('overflowing task content subscription releases and recovers from a snapshot', async () => {
    const { service, scheduler } = makeService();
    service.apply(segmentEvent('task-1', 1, 1));
    const delivery = createInMemorySyncDelivery();
    const sent: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const emitForSource = (message: { type: string; payload: object }): void => {
      sent.push({ type: message.type, payload: message.payload as Record<string, unknown> });
    };
    let releaseRead: (() => void) | undefined;
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const backend: SyncBackend<
      TaskContentSyncArgs,
      TaskContentSnapshot,
      TaskContentDelta,
      TaskContentDelta
    > = {
      read: async (args, cursor) => {
        await readGate;
        return service.read(args, cursor);
      },
      subscribe: (args, emit, end) => service.subscribe(args, emit, end),
    };
    const pending = handleSyncRequest({
      resource: llmSyncResources.taskContent,
      backend,
      delivery,
      emitForSource,
      request: { requestId: 'sub-overflow', args: { taskId: 'task-1' }, subscribe: {} },
      authorize: () => {},
      maxBufferedFrames: 1,
    });
    await expect.poll(() => service.subscriberCount('task-1')).toBe(1);
    service.apply(deltaEvent('task-1', 1, 1, 'text', 'a'));
    service.apply(deltaEvent('task-1', 1, 1, 'text', 'b'));
    scheduler.runAll();
    await expect.poll(() => service.subscriberCount('task-1')).toBe(0);
    releaseRead?.();
    await pending;
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      type: llmSyncResources.taskContent.responseType,
      payload: { requestId: 'sub-overflow', error: { code: 'too_large', retryable: true } },
    });
    expect(delivery.owners()).toHaveLength(0);
    expect(service.snapshot('task-1')).toMatchObject({ text: 'ab' });

    await handleSyncRequest({
      resource: llmSyncResources.taskContent,
      backend: service,
      delivery,
      emitForSource,
      request: { requestId: 'recover', args: { taskId: 'task-1' } },
      authorize: () => {},
    });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({
      type: llmSyncResources.taskContent.responseType,
      payload: {
        requestId: 'recover',
        error: null,
        snapshot: { text: 'ab', status: 'running' },
      },
    });
    service.shutdown();
  });

  test('authorizes owners and administrators without revealing missing or foreign tasks', () => {
    const { service, task } = makeService();
    task.callerId = 'owner';
    expect(() => service.authorize('task-1', { callerId: 'owner', admin: false })).not.toThrow();
    expect(() => service.authorize('task-1', { callerId: 'other', admin: false })).toThrow(
      'Task was not found',
    );
    expect(() => service.authorize('task-1', { callerId: 'other', admin: true })).not.toThrow();
    expect(() => service.authorize('missing', { callerId: 'owner', admin: true })).toThrow(
      'Task was not found',
    );
    expect(service.allow('task-1', { callerId: 'other', admin: false })).toBe(false);
    expect(service.allow('task-1', { callerId: 'owner', admin: false })).toBe(true);
    expect(service.allow('task-1', { admin: true })).toBe(true);
    service.shutdown();
  });
});
