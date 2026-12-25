import { describe, expect, test } from 'vitest';
import type { TaskContentDelta, TaskContentSnapshot } from '@ophinion/protocol/llm';
import { SyncedStoreRegistry, type SyncPersistence } from '../sync/index.js';
import { FakeHost, createManualScheduler } from '../sync/test-utils/fake-host.js';
import {
  createTaskContentReducer,
  openTaskContentStream,
  parseTaskContentDelta,
  parseTaskContentSnapshot,
  taskContentReducer,
  taskContentStateFromResult,
} from './task-content.js';
import { openLlmSyncStores } from './index.js';

const flush = async (turns = 12): Promise<void> => {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
};

function snapshot(overrides: Partial<TaskContentSnapshot> = {}): TaskContentSnapshot {
  return {
    attempt: 1,
    segment: 1,
    seq: 0,
    text: '',
    reasoning: '',
    status: 'running',
    truncated: false,
    ...overrides,
  };
}

function delta(overrides: Partial<TaskContentDelta> = {}): TaskContentDelta {
  return {
    attempt: 1,
    segment: 1,
    seq: 1,
    kind: 'text',
    delta: 'A',
    ...overrides,
  };
}

function snapshotResponse(
  epoch: string,
  headSyncId: number,
  payload: unknown,
  reason?: string,
): Record<string, unknown> {
  return {
    requestId: `snapshot-${headSyncId}`,
    sync: {
      mode: 'snapshot',
      epoch,
      headSyncId,
      ...(reason !== undefined ? { reason } : {}),
    },
    snapshot: payload,
    error: null,
  };
}

function updateFrame(
  subscriptionId: string,
  epoch: string,
  prevSyncId: number,
  syncId: number,
  event: unknown,
): Record<string, unknown> {
  return { subscriptionId, epoch, prevSyncId, syncId, event };
}

const SUCCEEDED_RESULT = {
  text: 'Authoritative answer',
  usage: {
    inputTokens: null,
    outputTokens: null,
    totalTokens: null,
    costUsd: null,
    costKnown: false,
  },
} as const;

describe('task content reducer', () => {
  test('folds snapshot and ordered text/reasoning deltas immutably', () => {
    const base = taskContentReducer.applySnapshot(
      snapshot({ attempt: 2, segment: 3, seq: 4, text: 'Hello', reasoning: 'Plan' }),
      { mode: 'snapshot', epoch: 'e1', headSyncId: 10 },
    );
    expect(base).toEqual({
      attempt: 2,
      segment: 3,
      seq: 4,
      text: 'Hello',
      reasoning: 'Plan',
      status: 'running',
      truncated: false,
    });

    const text = taskContentReducer.applyDelta(
      base,
      delta({ attempt: 2, segment: 3, seq: 5, kind: 'text', delta: ' world' }),
      { mode: 'changes', epoch: 'e1', headSyncId: 11 },
    );
    expect(text).toMatchObject({ text: 'Hello world', reasoning: 'Plan', seq: 5 });
    expect(base.text).toBe('Hello');

    const reasoning = taskContentReducer.applyLive(
      text,
      delta({ attempt: 2, segment: 3, seq: 6, kind: 'reasoning', delta: ' more' }),
      {
        epoch: 'e1',
        prevSyncId: 11,
        syncId: 12,
        event: delta({ attempt: 2, segment: 3, seq: 6, kind: 'reasoning', delta: ' more' }),
      },
    );
    expect(reasoning).toMatchObject({
      text: 'Hello world',
      reasoning: 'Plan more',
      seq: 6,
    });
  });

  test('ignores duplicate, stale and terminal frames', () => {
    const base = taskContentReducer.applySnapshot(
      snapshot({ attempt: 2, segment: 3, seq: 5, text: 'Live', status: 'running' }),
      { mode: 'snapshot', epoch: 'e1', headSyncId: 10 },
    );
    const duplicate = taskContentReducer.applyLive(
      base,
      delta({
        attempt: 2,
        segment: 3,
        seq: 5,
        delta: 'dup',
      }),
      {
        epoch: 'e1',
        prevSyncId: 10,
        syncId: 11,
        event: delta({ attempt: 2, segment: 3, seq: 5, delta: 'dup' }),
      },
    );
    expect(duplicate).toBe(base);
    const lateSeq = taskContentReducer.applyLive(
      base,
      delta({ attempt: 2, segment: 3, seq: 4, delta: 'late' }),
      {
        epoch: 'e1',
        prevSyncId: 10,
        syncId: 11,
        event: delta({ attempt: 2, segment: 3, seq: 4, delta: 'late' }),
      },
    );
    expect(lateSeq).toBe(base);
    const lateAttempt = taskContentReducer.applyLive(
      base,
      delta({ attempt: 1, segment: 3, seq: 9, delta: 'old attempt' }),
      {
        epoch: 'e1',
        prevSyncId: 10,
        syncId: 11,
        event: delta({ attempt: 1, segment: 3, seq: 9, delta: 'old attempt' }),
      },
    );
    expect(lateAttempt).toBe(base);
    const lateSegment = taskContentReducer.applyLive(
      base,
      delta({ attempt: 2, segment: 2, seq: 9, delta: 'old segment' }),
      {
        epoch: 'e1',
        prevSyncId: 10,
        syncId: 11,
        event: delta({ attempt: 2, segment: 2, seq: 9, delta: 'old segment' }),
      },
    );
    expect(lateSegment).toBe(base);

    const terminal = taskContentReducer.applySnapshot(
      snapshot({ attempt: 2, segment: 3, seq: 5, text: 'Done', status: 'succeeded' }),
      { mode: 'snapshot', epoch: 'e1', headSyncId: 10 },
    );
    const afterTerminal = taskContentReducer.applyLive(
      terminal,
      delta({ attempt: 2, segment: 3, seq: 6, delta: 'late' }),
      {
        epoch: 'e1',
        prevSyncId: 10,
        syncId: 11,
        event: delta({ attempt: 2, segment: 3, seq: 6, delta: 'late' }),
      },
    );
    expect(afterTerminal).toBe(terminal);
  });

  test('resets accumulated content on a new segment or attempt', () => {
    const base = taskContentReducer.applySnapshot(
      snapshot({
        attempt: 1,
        segment: 1,
        seq: 3,
        text: 'first',
        reasoning: 'reason',
        truncated: true,
      }),
      { mode: 'snapshot', epoch: 'e1', headSyncId: 4 },
    );
    const nextSegment = taskContentReducer.applyLive(
      base,
      delta({ attempt: 1, segment: 2, seq: 4, kind: 'text', delta: 'second' }),
      {
        epoch: 'e1',
        prevSyncId: 4,
        syncId: 5,
        event: delta({ attempt: 1, segment: 2, seq: 4, kind: 'text', delta: 'second' }),
      },
    );
    expect(nextSegment).toEqual({
      attempt: 1,
      segment: 2,
      seq: 4,
      text: 'second',
      reasoning: '',
      status: 'running',
      truncated: false,
    });
    const reasoning = taskContentReducer.applyLive(
      nextSegment,
      delta({ attempt: 1, segment: 2, seq: 5, kind: 'reasoning', delta: 'thought' }),
      {
        epoch: 'e1',
        prevSyncId: 5,
        syncId: 6,
        event: delta({ attempt: 1, segment: 2, seq: 5, kind: 'reasoning', delta: 'thought' }),
      },
    );
    expect(reasoning).toMatchObject({ text: 'second', reasoning: 'thought' });
    const nextAttempt = taskContentReducer.applyLive(
      reasoning,
      delta({ attempt: 2, segment: 1, seq: 6, kind: 'text', delta: 'retry' }),
      {
        epoch: 'e1',
        prevSyncId: 6,
        syncId: 7,
        event: delta({ attempt: 2, segment: 1, seq: 6, kind: 'text', delta: 'retry' }),
      },
    );
    expect(nextAttempt).toEqual({
      attempt: 2,
      segment: 1,
      seq: 6,
      text: 'retry',
      reasoning: '',
      status: 'running',
      truncated: false,
    });
  });

  test('replaces accumulated text with the authoritative result and supports final-only fallback', () => {
    const live = taskContentReducer.applySnapshot(
      snapshot({ attempt: 1, segment: 2, seq: 4, text: 'partial', reasoning: 'thinking' }),
      { mode: 'snapshot', epoch: 'e1', headSyncId: 4 },
    );
    const completed = taskContentReducer.applyResult(live, {
      status: 'succeeded',
      result: SUCCEEDED_RESULT,
    });
    expect(completed).toEqual({
      attempt: 1,
      segment: 2,
      seq: 4,
      text: 'Authoritative answer',
      reasoning: 'thinking',
      status: 'succeeded',
      truncated: false,
    });
    expect(
      taskContentReducer.applyResult(null, { status: 'succeeded', result: SUCCEEDED_RESULT }),
    ).toEqual({
      attempt: 0,
      segment: 0,
      seq: 0,
      text: 'Authoritative answer',
      reasoning: '',
      status: 'succeeded',
      truncated: false,
    });
    expect(
      taskContentStateFromResult({ status: 'succeeded', result: SUCCEEDED_RESULT }),
    ).toMatchObject({ text: 'Authoritative answer', reasoning: '' });
    expect(
      taskContentStateFromResult({ status: 'succeeded', result: SUCCEEDED_RESULT }, live),
    ).toEqual(completed);
    expect(() => taskContentReducer.applyResult(live, { status: 'running', result: null })).toThrow(
      /not terminal/,
    );
  });

  test('rejects malformed snapshots, deltas and live frames safely', () => {
    expect(() => parseTaskContentSnapshot({ ...snapshot(), seq: -1 })).toThrow(/Malformed/);
    expect(() => parseTaskContentSnapshot({ ...snapshot(), status: 'paused' })).toThrow(
      /Malformed/,
    );
    expect(() => parseTaskContentSnapshot({ ...snapshot(), truncated: 'no' })).toThrow(/Malformed/);
    expect(() => parseTaskContentDelta({ ...delta(), kind: 'tool' })).toThrow(/Malformed/);
    expect(() => parseTaskContentDelta({ ...delta(), seq: 0 })).toThrow(/Malformed/);
    expect(() => parseTaskContentDelta({ ...delta(), delta: undefined })).toThrow(/Malformed/);

    const malformed: unknown[] = [];
    const reducer = createTaskContentReducer({ onMalformed: (error) => malformed.push(error) });
    const base = reducer.applySnapshot(snapshot({ text: 'kept' }), {
      mode: 'snapshot',
      epoch: 'e1',
      headSyncId: 1,
    });
    const ignored = reducer.applyLive(base, { ...delta(), kind: 'unknown' } as never, {
      epoch: 'e1',
      prevSyncId: 1,
      syncId: 2,
      event: { ...delta(), kind: 'unknown' } as never,
    });
    expect(ignored).toBe(base);
    expect(malformed).toHaveLength(1);
    expect(() =>
      reducer.applySnapshot({ ...snapshot(), attempt: 'one' } as never, {
        mode: 'snapshot',
        epoch: 'e1',
        headSyncId: 1,
      }),
    ).toThrow(/Malformed/);
  });
});

describe('task content stream binding', () => {
  test('streams snapshot and deltas, catches up a cursor gap and resets on a new epoch', async () => {
    const host = new FakeHost();
    const scheduler = createManualScheduler();
    const registry = new SyncedStoreRegistry({ host, scheduler });
    const binding = openTaskContentStream(registry, 'task-1');
    const seen: string[] = [];
    const unsubscribe = binding.subscribe((state) => seen.push(state.text));
    await host.subscriptions[0]?.waitForObserver();
    expect(host.requests[0]?.message).toMatchObject({
      type: 'llm.taskContent.sync.request',
      args: { taskId: 'task-1' },
      subscribe: {},
    });
    host.acceptObserve(0, snapshotResponse('e1', 1, snapshot({ text: 'A', seq: 0 })));
    await flush();
    expect(binding.getState()).toMatchObject({ text: 'A', attempt: 1, segment: 1, seq: 0 });
    expect(seen).toEqual(['A']);

    const sub = host.subscriptions[0]!;
    sub.emit(
      updateFrame(
        sub.subscriptionId ?? 'sub-1',
        'e1',
        1,
        2,
        delta({ seq: 1, kind: 'text', delta: 'B' }),
      ) as never,
    );
    await flush();
    expect(binding.getState()).toMatchObject({ text: 'AB', seq: 1 });

    // Missing sync ids 3 and 4: the partition catches up from its cursor.
    sub.emit(
      updateFrame(
        sub.subscriptionId ?? 'sub-1',
        'e1',
        4,
        5,
        delta({ seq: 4, kind: 'text', delta: 'skipped' }),
      ) as never,
    );
    await flush();
    const catchUp = host.requests.at(-1)!;
    expect(catchUp.message.sync).toEqual({ epoch: 'e1', afterSyncId: 2 });
    catchUp.resolve(snapshotResponse('e1', 5, snapshot({ text: 'ABC', seq: 3 }), 'cursor_expired'));
    await flush();
    expect(binding.getState()).toMatchObject({ text: 'ABC', seq: 3 });

    // Daemon restart: a new epoch replaces the state with a fresh snapshot.
    sub.emit(
      updateFrame(
        sub.subscriptionId ?? 'sub-1',
        'e2',
        5,
        6,
        delta({ attempt: 2, segment: 1, seq: 1, kind: 'text', delta: 'fresh' }),
      ) as never,
    );
    await flush();
    const epochRequest = host.requests.at(-1)!;
    expect(epochRequest.message.sync).toEqual({ epoch: 'e1', afterSyncId: 5 });
    epochRequest.resolve(
      snapshotResponse(
        'e2',
        6,
        snapshot({ attempt: 2, segment: 1, seq: 0, text: 'Reset', status: 'running' }),
        'epoch_changed',
      ),
    );
    await flush();
    expect(binding.getState()).toMatchObject({ text: 'Reset', attempt: 2, segment: 1, seq: 0 });

    unsubscribe();
    binding.close();
    await flush();
    expect(host.subscriptions[0]?.released).toBe(true);
  });

  test('ignores malformed live frames and continues streaming valid updates', async () => {
    const host = new FakeHost();
    const scheduler = createManualScheduler();
    const registry = new SyncedStoreRegistry({ host, scheduler });
    const binding = openTaskContentStream(registry, 'task-malformed');
    binding.subscribe(() => {});
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(0, snapshotResponse('e1', 1, snapshot({ text: 'ok' })));
    await flush();
    const sub = host.subscriptions[0]!;
    sub.emit(
      updateFrame(sub.subscriptionId ?? 'sub-1', 'e1', 1, 2, {
        ...delta({ seq: 1 }),
        kind: 'unknown',
      }) as never,
    );
    await flush();
    expect(binding.getState()).toMatchObject({ text: 'ok', seq: 0 });
    sub.emit(
      updateFrame(
        sub.subscriptionId ?? 'sub-1',
        'e1',
        2,
        3,
        delta({ seq: 1, kind: 'text', delta: '!' }),
      ) as never,
    );
    await flush();
    expect(binding.getState()).toMatchObject({ text: 'ok!', seq: 1 });
    binding.close();
  });

  test('terminal result replaces live text, retains reasoning and closes the subscription', async () => {
    const host = new FakeHost();
    const scheduler = createManualScheduler();
    const registry = new SyncedStoreRegistry({ host, scheduler });
    const binding = openTaskContentStream(registry, 'task-terminal');
    const seen: string[] = [];
    binding.subscribe((state) => seen.push(state.text));
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(
      0,
      snapshotResponse('e1', 1, snapshot({ text: 'partial', reasoning: 'why' })),
    );
    await flush();
    const finalState = binding.completeWithTask({
      status: 'succeeded',
      result: SUCCEEDED_RESULT,
    });
    expect(finalState).toMatchObject({
      text: 'Authoritative answer',
      reasoning: 'why',
      status: 'succeeded',
    });
    expect(binding.closed).toBe(true);
    expect(seen).toEqual(['partial', 'Authoritative answer']);
    await flush();
    expect(host.subscriptions[0]?.released).toBe(true);
  });

  test('final-only completion works without any live stream state', () => {
    const host = new FakeHost();
    const registry = new SyncedStoreRegistry({ host });
    const binding = openTaskContentStream(registry, 'task-final-only');
    expect(binding.getState()).toBeNull();
    const finalState = binding.completeWithTask({
      status: 'succeeded',
      result: SUCCEEDED_RESULT,
    });
    expect(finalState).toMatchObject({
      text: 'Authoritative answer',
      reasoning: '',
      status: 'succeeded',
    });
    expect(host.requests).toEqual([]);
  });

  test('keeps the task content partition out of persistence and cache', async () => {
    const calls: Array<{ readonly op: string; readonly key: string }> = [];
    const persistence: SyncPersistence = {
      load(key) {
        calls.push({ op: 'load', key });
        return null;
      },
      save(key) {
        calls.push({ op: 'save', key });
      },
      delete(key) {
        calls.push({ op: 'delete', key });
      },
    };
    const host = new FakeHost();
    const scheduler = createManualScheduler();
    const registry = new SyncedStoreRegistry({ host, persistence, scheduler });
    const binding = openTaskContentStream(registry, 'task-transient');
    binding.subscribe(() => {});
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(0, snapshotResponse('e1', 1, snapshot({ text: 'live' })));
    await flush();
    const sub = host.subscriptions[0]!;
    sub.emit(
      updateFrame(
        sub.subscriptionId ?? 'sub-1',
        'e1',
        1,
        2,
        delta({ seq: 1, kind: 'text', delta: '!' }),
      ) as never,
    );
    await flush();
    expect(calls).toEqual([]);

    const stores = openLlmSyncStores(registry);
    const unsubscribe = stores.recovery.subscribe(() => {});
    await flush();
    expect(calls.some((call) => call.key.includes('"llm.taskContent"'))).toBe(false);
    expect(calls.some((call) => call.op === 'load' && call.key.includes('"llm.recovery"'))).toBe(
      true,
    );
    binding.close();
    unsubscribe();
    registry.clear();
  });
});
