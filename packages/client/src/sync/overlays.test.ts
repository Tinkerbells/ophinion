/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

// Overlay tests: stacking, commit/settle, rollback, rejection cap/clear and persistence exclusion.

import { describe, expect, test, vi } from 'vitest';
import { OptimisticOverlayStore } from './overlays.js';
import { errorEnvelope } from './test-utils/fake-host.js';
import { SyncedStoreRegistry } from './registry.js';
import { createMemorySyncPersistence } from './persistence.js';
import type { CollectionState } from './collection-reducer.js';
import {
  FakeHost,
  TestItems,
  changesResponse,
  liveFrame,
  snapshotResponse,
  type TestItem,
} from './test-utils/fake-host.js';

type ItemsState = CollectionState<TestItem, { count: number } | null>;

const flush = async (): Promise<void> => {
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
};

const append =
  (item: TestItem) =>
  (state: ItemsState | null): ItemsState => {
    const byId = new Map(state?.byId ?? []);
    byId.set(item.id, item);
    const items = Array.from(byId.values()).sort((a, b) => a.id.localeCompare(b.id));
    return { items, byId, meta: state?.meta ?? null };
  };

describe('OptimisticOverlayStore', () => {
  test('stacks overlays, rolls back independently and clears rejection on new same-key overlay', () => {
    const store = new OptimisticOverlayStore<ItemsState>();
    const first = store.add('p', {
      key: 'b',
      apply: append({ id: 'b' }),
      settled: (s) => s.byId.has('b'),
    });
    const second = store.add('p', { key: 'c', apply: append({ id: 'c' }) });
    expect(store.project('p', null).data?.items.map((i) => i.id)).toEqual(['b', 'c']);
    expect(store.project('p', null).pending).toEqual(new Set(['b', 'c']));
    second.rollback();
    expect(store.project('p', null).data?.items.map((i) => i.id)).toEqual(['b']);
    expect(store.project('p', null).pending).toEqual(new Set(['b']));
    store.reject('p', errorEnvelope('rejected', 'nope', false), 'b', first);
    expect(store.project('p', null).data).toBeNull();
    expect(store.rejectedOf('p').get('b')?.message).toBe('nope');
    const third = store.add('p', { key: 'b', apply: append({ id: 'b' }) });
    expect(store.rejectedOf('p').size).toBe(0);
    third.rollback();
    expect(second).toBeDefined();
  });

  test('caps rejected entries and clearRejection removes one', () => {
    const store = new OptimisticOverlayStore<ItemsState>({ maxRejected: 3 });
    for (let index = 1; index <= 4; index += 1) {
      store.reject('p', errorEnvelope('rejected', `e${index}`, false), `k${index}`);
    }
    expect(Array.from(store.rejectedOf('p').keys())).toEqual(['k2', 'k3', 'k4']);
    store.clearRejection('p', 'k3');
    expect(Array.from(store.rejectedOf('p').keys())).toEqual(['k2', 'k4']);
  });

  test('committed overlays survive until complete authoritative catch-up, including predicate-free ones', () => {
    const store = new OptimisticOverlayStore<ItemsState>();
    const empty: ItemsState = { items: [], byId: new Map(), meta: null };
    store.add('p', { key: 'x', apply: append({ id: 'x' }), settled: (s) => s.byId.has('x') });
    store.commit('p', 1);
    expect(store.project('p', null).pending).toEqual(new Set(['x']));
    store.markCommittedAt('p', 3);
    expect(store.hasUnreconciledCommit('p', 3)).toBe(true);
    store.reconcile('p', empty, { requestSeq: 3, headSyncId: 3, complete: true });
    expect(store.project('p', null).pending).toEqual(new Set(['x']));
    store.reconcile('p', empty, { requestSeq: 4, headSyncId: 4, complete: true });
    expect(store.project('p', null).pending).toEqual(new Set());

    const plain = store.add('p', { key: 'y', apply: append({ id: 'y' }) });
    expect(store.project('p', null).pending).toEqual(new Set(['y']));
    plain.commit();
    expect(store.project('p', null).pending).toEqual(new Set(['y']));
    store.reconcile('p', empty, { requestSeq: 5, headSyncId: 5, complete: true });
    expect(store.project('p', null).pending).toEqual(new Set());
  });

  test('partial, stale and older pages do not settle committed overlays', () => {
    const store = new OptimisticOverlayStore<ItemsState>();
    const state: ItemsState = {
      items: [{ id: 'a' }],
      byId: new Map([['a', { id: 'a' }]]),
      meta: null,
    };
    const handle = store.add('p', { key: 'b', apply: append({ id: 'b' }) });
    handle.commit(8);
    // Partial page, even one already containing the acknowledged change, is not evidence.
    store.reconcile('p', append({ id: 'b' })(state), {
      requestSeq: 1,
      headSyncId: 8,
      complete: false,
    });
    expect(store.project('p', state).pending).toEqual(new Set(['b']));
    // Complete page below the acknowledged sync id is stale for settlement.
    store.reconcile('p', state, { requestSeq: 2, headSyncId: 7, complete: true });
    expect(store.project('p', state).pending).toEqual(new Set(['b']));
    // A stale replay with a lower head than already observed is ignored entirely.
    store.reconcile('p', state, { requestSeq: 3, headSyncId: 8, complete: true });
    expect(store.project('p', state).pending).toEqual(new Set());
    const next = store.add('p', { key: 'c', apply: append({ id: 'c' }) });
    next.commit(9);
    store.reconcile('p', state, { requestSeq: 4, headSyncId: 8, complete: true });
    expect(store.project('p', state).pending).toEqual(new Set(['c']));
  });

  test('predicate-free commit at the cached acknowledged position drops without reapplying', () => {
    const store = new OptimisticOverlayStore<{ count: number }>();
    const increment = (state: { count: number } | null) => ({ count: (state?.count ?? 0) + 1 });
    store.reconcile('p', { count: 1 }, { epoch: 'e1', headSyncId: 8, complete: true });
    const handle = store.add('p', { key: 'inc', apply: increment });
    expect(store.project('p', { count: 1 }).data).toEqual({ count: 2 });
    handle.commit(8);
    expect(store.project('p', { count: 1 }).pending.size).toBe(0);
    expect(store.project('p', { count: 1 }).data).toEqual({ count: 1 });
  });

  test('authoritative cache survives bucket pruning from rollback and rejection clearing', () => {
    const onCommit = vi.fn();
    const store = new OptimisticOverlayStore<{ count: number }>({ onCommit });
    store.reconcile('p', { count: 1 }, { epoch: 'e1', headSyncId: 8, complete: true });
    const unrelated = store.add('p', { key: 'u', apply: (state) => state });
    unrelated.rollback();
    store.reject('p', errorEnvelope('rejected', 'nope', false), 'k');
    store.clearRejection('p', 'k');
    const handle = store.add('p', {
      key: 'inc',
      apply: (state) => ({ count: (state?.count ?? 0) + 1 }),
    });
    handle.commit(8);
    expect(store.project('p', { count: 1 }).pending.size).toBe(0);
    expect(store.project('p', { count: 1 }).data).toEqual({ count: 1 });
    expect(onCommit).not.toHaveBeenCalled();
  });

  test('epoch reset drops committed overlays only when the response follows the commit', () => {
    const store = new OptimisticOverlayStore<{ count: number }>();
    const increment = (state: { count: number } | null) => ({ count: (state?.count ?? 0) + 1 });
    store.reconcile('p', { count: 0 }, { epoch: 'e1', headSyncId: 100, complete: true });
    const kept = store.add('p', { key: 'kept', apply: increment });
    kept.commit(101);
    store.markCommittedAt('p', 2);
    store.reconcile(
      'p',
      { count: 0 },
      { epoch: 'e2', requestSeq: 2, headSyncId: 1, complete: true },
    );
    expect(store.project('p', { count: 1 }).pending).toEqual(new Set(['kept']));
    store.reconcile(
      'p',
      { count: 0 },
      { epoch: 'e2', requestSeq: 3, headSyncId: 101, complete: true },
    );
    expect(store.project('p', { count: 1 }).pending.size).toBe(0);
    const dropped = store.add('p', { key: 'dropped', apply: increment });
    dropped.commit(200);
    store.markCommittedAt('p', 3);
    store.reconcile(
      'p',
      { count: 0 },
      { epoch: 'e3', requestSeq: 4, headSyncId: 1, complete: true },
    );
    expect(store.project('p', { count: 1 }).pending.size).toBe(0);
  });

  test('markCommittedAt does not restamp overlays committed for an earlier request', () => {
    const store = new OptimisticOverlayStore<{ count: number }>();
    const first = store.add('p', {
      key: 'a',
      apply: (state) => ({ count: (state?.count ?? 0) + 1 }),
    });
    first.commit();
    store.markCommittedAt('p', 1);
    const second = store.add('p', {
      key: 'b',
      apply: (state) => ({ count: (state?.count ?? 0) + 1 }),
    });
    second.commit();
    store.markCommittedAt('p', 2);
    store.reconcile(
      'p',
      { count: 0 },
      { epoch: 'e1', requestSeq: 2, headSyncId: 2, complete: true },
    );
    expect(store.project('p', { count: 0 }).pending).toEqual(new Set(['b']));
    store.reconcile(
      'p',
      { count: 0 },
      { epoch: 'e1', requestSeq: 3, headSyncId: 2, complete: true },
    );
    expect(store.project('p', { count: 0 }).pending.size).toBe(0);
  });
});

describe('registry overlays', () => {
  test('projects across shared subscribers, never persists overlays, settles and clears rejections', async () => {
    const host = new FakeHost();
    const persistence = createMemorySyncPersistence(8);
    const registry = new SyncedStoreRegistry({ host, persistence });
    const store = registry.store(TestItems, { list: 'l' });
    const first = vi.fn();
    const second = vi.fn();
    const unsubA = store.subscribe(first);
    const unsubB = registry.store(TestItems, { list: 'l' }).subscribe(second);
    expect(host.subscribeCount).toBe(1);
    await Promise.resolve();
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(0, snapshotResponse('e1', 1, [{ id: 'a' }]));
    await flush();
    expect(store.getSnapshot().status).toBe('ready');
    expect(first).toHaveBeenCalled();
    const key = JSON.stringify(['test.items', 'l']);
    const persisted = await persistence.load(key);
    expect((persisted?.state as ItemsState | undefined)?.items.map((i) => i.id)).toEqual(['a']);

    const handle = store.optimistic({
      key: 'b',
      apply: append({ id: 'b' }) as never,
      settled: (s) => s.byId.has('b'),
    });
    expect(store.getSnapshot().data?.items.map((i) => i.id)).toEqual(['a', 'b']);
    expect(store.getSnapshot().pending).toEqual(new Set(['b']));
    expect((await persistence.load(key))?.state).toBe(persisted?.state);
    expect(second).toHaveBeenCalled();

    handle.rollback();
    expect(store.getSnapshot().data?.items.map((i) => i.id)).toEqual(['a']);
    expect(store.getSnapshot().pending.size).toBe(0);

    // commit drops ghost when catch-up proves host did not keep it
    const ghost = store.optimistic({
      key: 'c',
      apply: append({ id: 'c' }) as never,
      settled: (s) => s.byId.has('c'),
    });
    ghost.commit();
    await flush();
    const catchUpReq = host.requests.at(-1)!;
    expect(catchUpReq.message.sync).toEqual({ epoch: 'e1', afterSyncId: 1 });
    catchUpReq.resolve(changesResponse('e1', 1));
    await flush();
    await flush();
    expect(store.getSnapshot().data?.items.map((i) => i.id)).toEqual(['a']);
    expect(store.getSnapshot().pending.size).toBe(0);

    const sub = host.subscriptions[0];
    sub?.emit(liveFrame('e1', 1, 2, { id: 'z' }, sub.subscriptionId ?? 'sub-1'));
    await Promise.resolve();
    expect(store.getSnapshot().data?.items.map((i) => i.id)).toEqual(['a', 'z']);

    registry.rejectTransaction(key, errorEnvelope('rejected', 'bad', false), 'k');
    expect(store.getSnapshot().rejected.get('k')?.message).toBe('bad');
    registry.clearRejection(key, 'k');
    expect(store.getSnapshot().rejected.size).toBe(0);

    registry.disconnected();
    expect(store.getSnapshot().status).toBe('stale');
    registry.clear();
    unsubA();
    unsubB();
  });
});
