// MobX adapter tests: observable updates via autorun/reaction, actions and disposal.

import { autorun, reaction } from 'mobx';
import { describe, expect, test } from 'vitest';
import { MobxSyncedModel } from './synced-model.js';
import { SyncedStoreRegistry } from '../sync/registry.js';
import { FakeHost, TestItems, snapshotResponse } from '../sync/test-utils/fake-host.js';

const flush = async (turns = 8): Promise<void> => {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
};

describe('MobxSyncedModel', () => {
  test('observes status, data, pending and rejected changes; actions delegate; dispose stops reactions', async () => {
    const host = new FakeHost();
    const registry = new SyncedStoreRegistry({ host });
    const store = registry.store(TestItems, { list: 'l' });
    const model = new MobxSyncedModel(store);
    const statuses: string[] = [];
    const disposeAutorun = autorun(() => {
      statuses.push(model.status);
      expect(model.status === 'ready').toBe(model.isReady);
    });
    const dataSeen: Array<string[] | null> = [];
    const disposeReaction = reaction(
      () => model.data,
      (data) => dataSeen.push(data ? data.items.map((item) => item.id) : null),
    );
    expect(model.status).toBe('loading');
    expect(model.isReady).toBe(false);
    expect(model.isStale).toBe(false);
    expect(model.pending.size).toBe(0);
    expect(model.rejected.size).toBe(0);

    store.subscribe(() => {});
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(0, snapshotResponse('e1', 1, [{ id: 'a' }], { hasOlder: true }));
    await flush();
    expect(model.status).toBe('ready');
    expect(model.isReady).toBe(true);
    expect(model.data?.items.map((item) => item.id)).toEqual(['a']);
    expect(model.hasOlder).toBe(true);
    expect(statuses).toContain('ready');
    expect(dataSeen.at(-1)).toEqual(['a']);

    const key = JSON.stringify(['test.items', 'l']);
    const handle = store.optimistic({
      key: 'pendingkey',
      apply: (state) => state,
      settled: () => false,
    });
    expect(model.pending).toEqual(new Set(['pendingkey']));
    registry.rejectTransaction(
      key,
      { code: 'rejected', message: 'bad', retryable: false },
      'pendingkey',
      handle,
    );
    expect(model.pending.size).toBe(0);
    expect(model.rejected.get('pendingkey')?.message).toBe('bad');

    model.clearRejection('pendingkey');
    expect(model.rejected.size).toBe(0);

    model.retry();
    expect(host.subscribeCount).toBe(1);

    registry.disconnected();
    expect(model.isStale).toBe(true);
    expect(model.status).toBe('stale');

    model.dispose();
    expect(model.isDisposed).toBe(true);
    const statusCount = statuses.length;
    registry.connected();
    await flush();
    expect(statuses).toHaveLength(statusCount);
    model.retry();
    model.dispose();
    disposeAutorun();
    disposeReaction();
    registry.clear();
  });
});
