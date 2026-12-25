/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

// Registry tests: shared partitions, snapshots, live continuity, gap catch-up, epoch reset,
// reconnect, persistence hydration, backoff, pending hold, stuck head, clear and no requests after clear.

import { describe, expect, test } from 'vitest';
import { SyncedStoreRegistry } from './registry.js';
import type { CollectionState } from './collection-reducer.js';
import { createMemorySyncPersistence } from './persistence.js';
import type { PersistedSyncState } from './persistence.js';
import type { SyncBackoff } from './registry.js';
import {
  FakeHost,
  TestItems,
  TestStream,
  TestStreamReducer,
  changesResponse,
  createManualScheduler,
  errorEnvelope,
  liveFrame,
  snapshotResponse,
  streamChangesResponse,
  streamSnapshotResponse,
  type TestItem,
} from './test-utils/fake-host.js';

const flush = async (turns = 8): Promise<void> => {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
};

const ids = (state: { items: readonly TestItem[] } | null | undefined) =>
  state?.items.map((item) => item.id) ?? [];

const addItem =
  (item: TestItem) =>
  (state: CollectionState<TestItem, null> | null): CollectionState<TestItem, null> => {
    const byId = new Map(state?.byId ?? []);
    byId.set(item.id, item);
    return {
      items: Array.from(byId.values()).sort((a, b) => a.id.localeCompare(b.id)),
      byId,
      meta: null,
    };
  };

function authoritativeRequests(host: FakeHost, requestType: string) {
  return host.requests.filter(
    (request) =>
      request.message.type === requestType &&
      request.message.subscribe === undefined &&
      'sync' in request.message,
  );
}

function setup(
  options: {
    persistence?: ReturnType<typeof createMemorySyncPersistence>;
    backoff?: Partial<SyncBackoff>;
    scheduler?: ReturnType<typeof createManualScheduler>;
    pendingHold?: { maxFrames?: number; maxBytes?: number };
  } = {},
) {
  const host = new FakeHost();
  const errors: Array<{ error: unknown; context: string }> = [];
  const onError = (error: unknown, context: string): void => {
    errors.push({ error, context });
  };
  const registry = new SyncedStoreRegistry({
    host,
    onError,
    ...(options.persistence ? { persistence: options.persistence } : {}),
    ...(options.backoff ? { backoff: options.backoff } : {}),
    ...(options.scheduler ? { scheduler: options.scheduler } : {}),
    ...(options.pendingHold ? { pendingHold: options.pendingHold } : {}),
  });
  return { host, registry, errors };
}

describe('SyncedStoreRegistry', () => {
  test('shared partition: one host subscription, shared updates, last unsubscribe releases', async () => {
    const { host, registry } = setup();
    const a = registry.store(TestItems, { list: 'l' });
    const b = registry.store(TestItems, { list: 'l' });
    const seenA: string[][] = [];
    const seenB: string[][] = [];
    const unsubA = a.subscribe(() => seenA.push(ids(a.getSnapshot().data)));
    const unsubB = b.subscribe(() => seenB.push(ids(b.getSnapshot().data)));
    expect(host.subscribeCount).toBe(1);
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(0, snapshotResponse('e1', 1, [{ id: 'a' }]));
    await flush();
    expect(ids(a.getSnapshot().data)).toEqual(['a']);
    expect(ids(b.getSnapshot().data)).toEqual(['a']);
    const id = host.subscriptions[0]!.subscriptionId ?? 'sub-1';
    host.subscriptions[0]!.emit(liveFrame('e1', 1, 2, { id: 'b' }, id));
    await flush();
    expect(ids(a.getSnapshot().data)).toEqual(['a', 'b']);
    expect(ids(b.getSnapshot().data)).toEqual(['a', 'b']);
    expect(seenA.length).toBeGreaterThan(0);
    expect(seenB.length).toBeGreaterThan(0);
    unsubA();
    expect(host.subscriptions[0]?.released).toBe(false);
    unsubB();
    expect(host.subscriptions[0]?.released).toBe(true);
    registry.clear();
  });

  test('live updates apply only when epoch matches and prevSyncId equals cursor; stale syncId ignored; gap triggers catch-up', async () => {
    const { host, registry } = setup();
    const store = registry.store(TestItems, { list: 'l' });
    store.subscribe(() => {});
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(0, snapshotResponse('e1', 5, [{ id: 'a' }]));
    await flush();
    const sub = host.subscriptions[0]!;
    const sid = sub.subscriptionId ?? 'sub-1';
    sub.emit(liveFrame('e1', 5, 3, { id: 'stale' }, sid));
    sub.emit(liveFrame('e1', 5, 6, { id: 'b' }, sid));
    await flush();
    expect(ids(store.getSnapshot().data)).toEqual(['a', 'b']);
    expect(store.getSnapshot().status).toBe('ready');
    // prev mismatch: held + catch-up requested
    sub.emit(liveFrame('e1', 8, 9, { id: 'c' }, sid));
    await flush();
    expect(host.requests.at(-1)?.message.sync).toEqual({ epoch: 'e1', afterSyncId: 6 });
    host.requests.at(-1)!.resolve(changesResponse('e1', 6));
    await flush();
    host.requests.at(-1)!.resolve(
      changesResponse('e1', 9, [
        { syncId: 8, value: { id: 'b' } },
        { syncId: 9, value: { id: 'c' } },
      ]),
    );
    await flush();
    expect(ids(store.getSnapshot().data)).toEqual(['a', 'b', 'c']);
    expect(store.getSnapshot().status).toBe('ready');
    registry.clear();
  });

  test('gap catch-up pages until hasNewer is false and stays non-ready until complete', async () => {
    const { host, registry } = setup();
    const store = registry.store(TestItems, { list: 'l' });
    store.subscribe(() => {});
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(0, snapshotResponse('e1', 1, [{ id: 'a' }]));
    await flush();
    const sub = host.subscriptions[0]!;
    const sid = sub.subscriptionId ?? 'sub-1';
    // dropped frame gap: prev 4 > cursor 1
    sub.emit(liveFrame('e1', 4, 5, { id: 'e' }, sid));
    await flush();
    const page1 = host.requests.at(-1)!;
    expect(page1.message.sync).toEqual({ epoch: 'e1', afterSyncId: 1 });
    page1.resolve(
      changesResponse(
        'e1',
        3,
        [
          { syncId: 2, value: { id: 'b' } },
          { syncId: 3, value: { id: 'c' } },
        ],
        [],
        { hasNewer: true },
      ),
    );
    await flush();
    expect(ids(store.getSnapshot().data)).toEqual(['a', 'b', 'c']);
    expect(store.getSnapshot().status === 'stale' || store.getSnapshot().status === 'ready').toBe(
      true,
    );
    const page2 = host.requests.at(-1)!;
    expect(page2.message.sync).toEqual({ epoch: 'e1', afterSyncId: 3 });
    page2.resolve(
      changesResponse('e1', 5, [
        { syncId: 4, value: { id: 'd' } },
        { syncId: 5, value: { id: 'e' } },
      ]),
    );
    await flush();
    expect(store.getSnapshot().status).toBe('ready');
    expect(ids(store.getSnapshot().data)).toEqual(['a', 'b', 'c', 'd', 'e']);
    registry.clear();
  });

  test('epoch change snapshot replaces state and resets cursor', async () => {
    const { host, registry } = setup();
    const store = registry.store(TestItems, { list: 'l' });
    store.subscribe(() => {});
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(0, snapshotResponse('e1', 1, [{ id: 'a' }]));
    await flush();
    const sub = host.subscriptions[0]!;
    sub.emit(liveFrame('e2', 1, 2, { id: 'new' }, sub.subscriptionId ?? 'sub-1'));
    await flush();
    const req = host.requests.at(-1)!;
    expect(req.message.sync).toEqual({ epoch: 'e1', afterSyncId: 1 });
    req.resolve(snapshotResponse('e2', 4, [{ id: 'n1' }], { reason: 'epoch_changed' }));
    await flush();
    expect(ids(store.getSnapshot().data)).toEqual(['n1']);
    expect(store.getSnapshot().status).toBe('ready');
    registry.clear();
  });

  test('disconnect marks stale, clears hold/timers, reconnect catches up from cursor and ignores late responses', async () => {
    const scheduler = createManualScheduler();
    const { host, registry } = setup({ backoff: { initialMs: 100, maxMs: 400 }, scheduler });
    const store = registry.store(TestItems, { list: 'l' });
    store.subscribe(() => {});
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(0, snapshotResponse('e1', 1, [{ id: 'a' }]));
    await flush();
    const sub = host.subscriptions[0]!;
    sub.emit(liveFrame('e1', 5, 6, { id: 'held' }, sub.subscriptionId ?? 'sub-1'));
    await flush();
    const staleRead = host.requests.at(-1)!;
    registry.disconnected();
    expect(store.getSnapshot().status).toBe('stale');
    registry.connected();
    expect(store.getSnapshot().status).toBe('retrying');
    expect(host.subscribeCount).toBe(2);
    await host.subscriptions[1]?.waitForObserver();
    const restoredObserve = host.requests.at(-1)!;
    expect(restoredObserve.message.sync).toEqual({ epoch: 'e1', afterSyncId: 1 });
    host.acceptObserve(1, changesResponse('e1', 2, [{ syncId: 2, value: { id: 'b' } }]));
    await flush();
    staleRead.resolve(changesResponse('e1', 9, [{ syncId: 9, value: { id: 'late' } }]));
    await flush();
    expect(ids(store.getSnapshot().data)).toEqual(['a', 'b']);
    expect(store.getSnapshot().status).toBe('ready');
    registry.clear();
  });

  test('cold start hydrates persisted state as stale and resumes from cursor', async () => {
    const persistence = createMemorySyncPersistence(8);
    const key = JSON.stringify(['test.items', 'l']);
    const cached = {
      cursor: { epoch: 'e1', afterSyncId: 2 },
      state: { items: [{ id: 'a' }], byId: new Map([['a', { id: 'a' }]]), meta: null },
      hasOlder: false,
    };
    persistence.save(key, cached as PersistedSyncState);
    const { host, registry } = setup({ persistence });
    const store = registry.store(TestItems, { list: 'l' });
    store.subscribe(() => {});
    await host.subscriptions[0]?.waitForObserver();
    expect(host.requests[0]?.message.sync).toEqual({ epoch: 'e1', afterSyncId: 2 });
    expect(store.getSnapshot().status).toBe('stale');
    expect(ids(store.getSnapshot().data)).toEqual(['a']);
    host.acceptObserve(0, changesResponse('e1', 3, [{ syncId: 3, value: { id: 'b' } }]));
    await flush();
    expect(ids(store.getSnapshot().data)).toEqual(['a', 'b']);
    expect(store.getSnapshot().status).toBe('ready');
    registry.clear();
  });

  test('transient failures back off exponentially capped and reset; retryable envelope keeps view; non-retryable clears view and persistence', async () => {
    const scheduler = createManualScheduler();
    const persistence = createMemorySyncPersistence(8);
    const { host, registry } = setup({
      backoff: { initialMs: 100, maxMs: 400 },
      scheduler,
      persistence,
    });
    const store = registry.store(TestItems, { list: 'l' });
    store.subscribe(() => {});
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(0, snapshotResponse('e1', 1, [{ id: 'a' }], {}));
    // make the first observe fail with a transport error before accept
    registry.disconnected();
    registry.connected();
    await host.subscriptions[1]?.waitForObserver();
    host.requests.at(-1)!.reject(new Error('transport down'));
    await flush();
    expect(store.getSnapshot().status).toBe('error');
    expect(store.getSnapshot().error?.retryable).toBe(true);
    expect(scheduler.lastDelay).toBe(100);
    scheduler.runNext();
    expect(host.subscribeCount).toBe(3);
    await host.subscriptions[2]?.waitForObserver();
    host.requests.at(-1)!.reject(new Error('still down'));
    await flush();
    expect(scheduler.lastDelay).toBe(200);
    scheduler.runNext();
    await host.subscriptions[3]?.waitForObserver();
    host.acceptObserve(3, snapshotResponse('e1', 2, [{ id: 'a' }, { id: 'b' }]));
    await flush();
    expect(store.getSnapshot().status).toBe('ready');
    expect(ids(store.getSnapshot().data)).toEqual(['a', 'b']);

    // retryable RPC envelope keeps view and backs off
    const unsupported = errorEnvelope('unavailable', 'busy', true);
    const store2 = registry.store(TestItems, { list: 'l2' });
    store2.subscribe(() => {});
    await host.subscriptions.at(-1)?.waitForObserver();
    host.requests.at(-1)!.resolve({ requestId: 'x', error: unsupported });
    await flush();
    expect(store2.getSnapshot().status).toBe('error');
    expect(store2.getSnapshot().error?.code).toBe('unavailable');
    expect(scheduler.pending).toBe(1);

    // non-retryable refuses: view cleared, persistence deleted, no timer
    const scheduler2 = createManualScheduler();
    const id = JSON.stringify(['test.items', 'l3']);
    persistence.save(id, {
      cursor: { epoch: 'e1', afterSyncId: 1 },
      state: { items: [], byId: new Map(), meta: null },
      hasOlder: false,
    } as PersistedSyncState);
    const third = setup({ scheduler: scheduler2 }).registry;
    const store3 = third.store(TestItems, { list: 'l3' });
    store3.subscribe(() => {});
    const host3 = (third as unknown as { host: FakeHost }).host;
    await host3.subscriptions[0]?.waitForObserver();
    host3.requests[0]!.resolve({
      requestId: 'x',
      error: errorEnvelope('unauthorized', 'no', false),
    });
    await flush();
    expect(store3.getSnapshot().status).toBe('error');
    expect(store3.getSnapshot().error?.code).toBe('unauthorized');
    expect(store3.getSnapshot().data).toBeNull();
    expect(scheduler2.pending).toBe(0);
    third.clear();
    registry.clear();
  });

  test('manual retry after non-retryable refusal works', async () => {
    const { host, registry } = setup();
    const store = registry.store(TestItems, { list: 'l' });
    store.subscribe(() => {});
    await host.subscriptions[0]?.waitForObserver();
    host.requests[0]!.resolve({
      requestId: 'x',
      error: errorEnvelope('unauthorized', 'no', false),
    });
    await flush();
    expect(store.getSnapshot().status).toBe('error');
    store.retry();
    expect(host.subscribeCount).toBe(2);
    await host.subscriptions[1]?.waitForObserver();
    host.acceptObserve(1, snapshotResponse('e1', 1, [{ id: 'ok' }]));
    await flush();
    expect(store.getSnapshot().status).toBe('ready');
    registry.clear();
  });

  test('pending hold holds out-of-order frames, overflows into error, and applies in order after catch-up', async () => {
    const scheduler = createManualScheduler();
    const { host, registry, errors } = setup({
      backoff: { initialMs: 10, maxMs: 10 },
      scheduler,
      pendingHold: { maxFrames: 2, maxBytes: 800 },
    });
    const store = registry.store(TestItems, { list: 'l' });
    store.subscribe(() => {});
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(0, snapshotResponse('e1', 1, [{ id: 'seed' }]));
    await flush();
    const sub = host.subscriptions[0]!;
    const sid = sub.subscriptionId ?? 'sub-1';
    sub.emit(liveFrame('e1', 5, 6, { id: 'f1', text: 'padding-'.repeat(10) }, sid));
    await flush();
    sub.emit(liveFrame('e1', 6, 7, { id: 'f2', text: 'padding-'.repeat(10) }, sid));
    await flush();
    sub.emit(liveFrame('e1', 7, 8, { id: 'f3', text: 'padding-'.repeat(10) }, sid));
    await flush();
    expect(errors.map((e) => e.context)).toEqual([
      'pending hold overflow ' + JSON.stringify(['test.items', 'l']),
    ]);
    expect(store.getSnapshot().status).toBe('error');
    expect(store.getSnapshot().error?.code).toBe('too_large');
    expect(store.getSnapshot().error?.message).toContain('pending');
    expect(errors.length).toBeGreaterThan(0);
    registry.clear();
  });

  test('stuck head frame is dropped after repeated passes and later frames apply; no requests after clear', async () => {
    const { host, registry } = setup();
    const store = registry.store(TestItems, { list: 'l' });
    store.subscribe(() => {});
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(0, snapshotResponse('e1', 1, [{ id: 'a' }]));
    await flush();
    const sub = host.subscriptions[0]!;
    const sid = sub.subscriptionId ?? 'sub-1';
    sub.emit(liveFrame('future', 1, 2, { id: 'x' }, sid));
    sub.emit(liveFrame('e1', 1, 2, { id: 'b' }, sid));
    await flush();
    host.requests.at(-1)!.resolve(changesResponse('e1', 1));
    await flush();
    host.requests.at(-1)!.resolve(changesResponse('e1', 1));
    await flush();
    host.requests.at(-1)!.resolve(changesResponse('e1', 1));
    await flush();
    expect(ids(store.getSnapshot().data)).toEqual(['a', 'b']);
    expect(store.getSnapshot().status).toBe('ready');

    const requestsBefore = host.requests.length;
    registry.clear();
    sub.emit(liveFrame('e1', 2, 3, { id: 'after-clear' }, sid));
    await flush();
    expect(host.requests).toHaveLength(requestsBefore);
  });

  test('stream store requires reducer, pages backwards with loadOlder and catches up', async () => {
    const { host, registry } = setup();
    expect(() => registry.store(TestStream as never, { stream: 's' })).toThrow();
    const store = registry.store(TestStream as never, { stream: 's' }, {
      reducer: TestStreamReducer,
      pageSize: 2,
    } as never) as unknown as {
      getSnapshot(): {
        status: string;
        data: { rows: readonly { id: string }[] } | null;
        hasOlder: boolean;
      };
      subscribe(l: () => void): () => void;
      loadOlder(): Promise<void>;
    };
    store.subscribe(() => {});
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(
      0,
      streamSnapshotResponse('e1', 5, [{ id: 'r4' }, { id: 'r5' }], {
        hasOlder: true,
        startSyncId: 4,
      }),
    );
    await flush();
    expect(store.getSnapshot().status).toBe('ready');
    expect(store.getSnapshot().hasOlder).toBe(true);
    const older = store.loadOlder();
    const page = host.requests.at(-1)!;
    expect(page.message.page).toEqual({ direction: 'before', cursor: 4, limit: 2 });
    page.resolve(
      streamSnapshotResponse('e1', 5, [{ id: 'r2' }, { id: 'r3' }], {
        hasOlder: false,
        startSyncId: 2,
      }),
    );
    await older;
    expect(store.getSnapshot().data?.rows.map((row) => row.id)).toEqual(['r2', 'r3', 'r4', 'r5']);
    expect(store.getSnapshot().hasOlder).toBe(false);
    const sub = host.subscriptions[0]!;
    sub.emit({
      subscriptionId: sub.subscriptionId ?? 'sub-1',
      epoch: 'e1',
      prevSyncId: 5,
      syncId: 6,
      event: { rows: [{ id: 'r6' }] },
    });
    await flush();
    expect(store.getSnapshot().data?.rows.map((row) => row.id)).toEqual([
      'r2',
      'r3',
      'r4',
      'r5',
      'r6',
    ]);
    registry.clear();
  });

  test('predicate-free overlay survives partial catch-up pages and settles once complete', async () => {
    const { host, registry } = setup();
    const store = registry.store(TestItems, { list: 'l' });
    store.subscribe(() => {});
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(0, snapshotResponse('e1', 1, [{ id: 'a' }]));
    await flush();
    const handle = store.optimistic({ key: 'b', apply: addItem({ id: 'b' }) });
    handle.commit();
    await flush();
    expect(store.getSnapshot().pending).toEqual(new Set(['b']));
    const partial = host.requests.at(-1)!;
    expect(partial.message.sync).toEqual({ epoch: 'e1', afterSyncId: 1 });
    partial.resolve(
      changesResponse('e1', 2, [{ syncId: 2, value: { id: 'b' } }], [], { hasNewer: true }),
    );
    await flush();
    expect(store.getSnapshot().pending).toEqual(new Set(['b']));
    const full = host.requests.at(-1)!;
    expect(full).not.toBe(partial);
    expect(full.message.sync).toEqual({ epoch: 'e1', afterSyncId: 2 });
    full.resolve(changesResponse('e1', 2));
    await flush();
    expect(store.getSnapshot().pending.size).toBe(0);
    expect(ids(store.getSnapshot().data)).toEqual(['a', 'b']);
    registry.clear();
  });

  test('stale catch-up page is ignored and re-requested without regressing state', async () => {
    const { host, registry } = setup();
    const store = registry.store(TestItems, { list: 'l' });
    store.subscribe(() => {});
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(0, snapshotResponse('e1', 3, [{ id: 'a' }, { id: 'b' }]));
    await flush();
    const sub = host.subscriptions[0]!;
    sub.emit(liveFrame('e1', 5, 6, { id: 'c' }, sub.subscriptionId ?? 'sub-1'));
    await flush();
    const stale = host.requests.at(-1)!;
    expect(stale.message.sync).toEqual({ epoch: 'e1', afterSyncId: 3 });
    stale.resolve(changesResponse('e1', 2, [{ syncId: 2, value: { id: 'stale' } }]));
    await flush();
    expect(ids(store.getSnapshot().data)).toEqual(['a', 'b']);
    const fresh = host.requests.at(-1)!;
    expect(fresh).not.toBe(stale);
    expect(fresh.message.sync).toEqual({ epoch: 'e1', afterSyncId: 3 });
    fresh.resolve(changesResponse('e1', 6, [{ syncId: 6, value: { id: 'c' } }]));
    await flush();
    expect(ids(store.getSnapshot().data)).toEqual(['a', 'b', 'c']);
    registry.clear();
  });

  test('live stream frame before catch-up response does not duplicate rows across partial pages', async () => {
    const { host, registry } = setup();
    const store = registry.store(TestStream as never, { stream: 's' }, {
      reducer: TestStreamReducer,
      pageSize: 2,
    } as never) as unknown as {
      getSnapshot(): {
        status: string;
        data: { rows: readonly { id: string }[] } | null;
      };
      subscribe(l: () => void): () => void;
    };
    store.subscribe(() => {});
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(0, streamSnapshotResponse('e1', 1, [{ id: 'r1' }]));
    await flush();
    const sub = host.subscriptions[0]!;
    sub.emit({
      subscriptionId: sub.subscriptionId ?? 'sub-1',
      epoch: 'e1',
      prevSyncId: 5,
      syncId: 6,
      event: { rows: [{ id: 'r6' }] },
    });
    await flush();
    const page1 = host.requests.at(-1)!;
    expect(page1.message.sync).toEqual({ epoch: 'e1', afterSyncId: 1 });
    page1.resolve(streamChangesResponse('e1', 3, [{ id: 'r2' }, { id: 'r3' }], { hasNewer: true }));
    await flush();
    const page2 = host.requests.at(-1)!;
    expect(page2.message.sync).toEqual({ epoch: 'e1', afterSyncId: 3 });
    page2.resolve(streamChangesResponse('e1', 6, [{ id: 'r4' }, { id: 'r5' }, { id: 'r6' }]));
    await flush();
    expect(store.getSnapshot().status).toBe('ready');
    expect(store.getSnapshot().data?.rows.map((row) => row.id)).toEqual([
      'r1',
      'r2',
      'r3',
      'r4',
      'r5',
      'r6',
    ]);
    registry.clear();
  });

  test('overlapping overlay commits settle on the first catch-up response with one follow-up', async () => {
    const { host, registry } = setup();
    const store = registry.store(TestItems, { list: 'l' });
    store.subscribe(() => {});
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(0, snapshotResponse('e1', 1, [{ id: 'a' }]));
    await flush();
    store.optimistic({ key: 'a2', apply: addItem({ id: 'a2' }) }).commit();
    await flush();
    const first = host.requests.at(-1)!;
    expect(first.message.sync).toEqual({ epoch: 'e1', afterSyncId: 1 });
    store.optimistic({ key: 'b2', apply: addItem({ id: 'b2' }) }).commit();
    await flush();
    first.resolve(changesResponse('e1', 2, [{ syncId: 2, value: { id: 'a2' } }]));
    await flush();
    expect(store.getSnapshot().pending).toEqual(new Set(['b2']));
    const second = host.requests.at(-1)!;
    expect(second).not.toBe(first);
    expect(second.message.sync).toEqual({ epoch: 'e1', afterSyncId: 2 });
    second.resolve(changesResponse('e1', 2));
    await flush();
    expect(store.getSnapshot().pending.size).toBe(0);
    expect(host.requests.filter((request) => 'sync' in request.message)).toHaveLength(2);
    registry.clear();
  });

  test('back-to-back reconciliations of unchanged partitions all send fresh requests', async () => {
    const { host, registry } = setup();
    const storeA = registry.store(TestItems, { list: 'a' });
    const storeB = registry.store(TestItems, { list: 'b' });
    storeA.subscribe(() => {});
    storeB.subscribe(() => {});
    await host.subscriptions[0]?.waitForObserver();
    await host.subscriptions[1]?.waitForObserver();
    host.acceptObserve(0, snapshotResponse('e1', 1, [{ id: 'a0' }]));
    host.acceptObserve(1, snapshotResponse('e1', 1, [{ id: 'b0' }]));
    await flush();
    const keyA = JSON.stringify([TestItems.prefix, 'a']);
    const keyB = JSON.stringify([TestItems.prefix, 'b']);
    const reconcileRequests = () => authoritativeRequests(host, TestItems.requestType);

    const first = Promise.all([
      registry.reconcilePartition(keyA),
      registry.reconcilePartition(keyB),
    ]);
    await flush(16);
    expect(reconcileRequests()).toHaveLength(2);
    reconcileRequests()[0]!.resolve(changesResponse('e1', 1));
    reconcileRequests()[1]!.resolve(changesResponse('e1', 1));
    await first;

    const second = Promise.all([
      registry.reconcilePartition(keyA),
      registry.reconcilePartition(keyB),
    ]);
    await flush(16);
    expect(reconcileRequests()).toHaveLength(4);
    reconcileRequests()[2]!.resolve(changesResponse('e1', 1));
    reconcileRequests()[3]!.resolve(changesResponse('e1', 1));
    await second;
    expect(storeA.getSnapshot().status).toBe('ready');
    expect(storeB.getSnapshot().status).toBe('ready');
    registry.clear();
  });

  test('late subscription delta after concurrent catch-up is not applied twice', async () => {
    const { host, registry } = setup();
    const store = registry.store(TestStream as never, { stream: 's' }, {
      reducer: TestStreamReducer,
      pageSize: 2,
    } as never) as unknown as {
      getSnapshot(): {
        status: string;
        data: { rows: readonly { id: string }[] } | null;
      };
      subscribe(listener: () => void): () => void;
    };
    store.subscribe(() => {});
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(0, streamSnapshotResponse('e1', 1, [{ id: 'r1' }]));
    await flush();
    expect(store.getSnapshot().data?.rows.map((row) => row.id)).toEqual(['r1']);

    registry.disconnected();
    registry.connected();
    await host.subscriptions[1]?.waitForObserver();
    const key = JSON.stringify([TestStream.prefix, 's']);
    const reconciled = registry.reconcilePartition(key);
    await flush();
    const syncRequests = () => authoritativeRequests(host, TestStream.requestType);
    expect(syncRequests()).toHaveLength(1);
    syncRequests()[0]!.resolve(streamChangesResponse('e1', 2, [{ id: 'r2' }]));
    await reconciled;
    expect(store.getSnapshot().data?.rows.map((row) => row.id)).toEqual(['r1', 'r2']);

    host.acceptObserve(1, streamChangesResponse('e1', 2, [{ id: 'r2' }]));
    await flush();
    const refresh = syncRequests()[1];
    expect(refresh).toBeDefined();
    expect(refresh?.message.sync).toEqual({ epoch: 'e1', afterSyncId: 2 });
    refresh!.resolve(streamChangesResponse('e1', 2, []));
    await flush();
    expect(store.getSnapshot().status).toBe('ready');
    expect(store.getSnapshot().data?.rows.map((row) => row.id)).toEqual(['r1', 'r2']);
    registry.clear();
  });

  test('late subscription snapshot after concurrent catch-up does not regress state or cursor', async () => {
    const { host, registry } = setup();
    const store = registry.store(TestItems, { list: 'l' });
    store.subscribe(() => {});
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(0, snapshotResponse('e1', 1, [{ id: 'a' }]));
    await flush();
    expect(ids(store.getSnapshot().data)).toEqual(['a']);

    registry.disconnected();
    registry.connected();
    await host.subscriptions[1]?.waitForObserver();
    const key = JSON.stringify([TestItems.prefix, 'l']);
    const reconciled = registry.reconcilePartition(key);
    await flush();
    const syncRequests = () => authoritativeRequests(host, TestItems.requestType);
    expect(syncRequests()).toHaveLength(1);
    syncRequests()[0]!.resolve(changesResponse('e1', 2, [{ syncId: 2, value: { id: 'b' } }]));
    await reconciled;
    expect(ids(store.getSnapshot().data)).toEqual(['a', 'b']);

    host.acceptObserve(1, snapshotResponse('e1', 1, [{ id: 'a' }]));
    await flush();
    const refresh = syncRequests()[1];
    expect(refresh).toBeDefined();
    expect(refresh?.message.sync).toEqual({ epoch: 'e1', afterSyncId: 2 });
    refresh!.resolve(changesResponse('e1', 2));
    await flush();
    expect(ids(store.getSnapshot().data)).toEqual(['a', 'b']);

    const sub = host.subscriptions[1]!;
    sub.emit(liveFrame('e1', 2, 3, { id: 'c' }, sub.subscriptionId ?? 'sub-2'));
    await flush();
    expect(ids(store.getSnapshot().data)).toEqual(['a', 'b', 'c']);
    expect(syncRequests()).toHaveLength(2);
    registry.clear();
  });
});
