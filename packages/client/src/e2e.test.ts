// End-to-end client test over the fake host: snapshot, live update, gap catch-up, reconnect,
// transaction acceptance/rejection and MobX observation, with no daemon imports.

import { autorun } from 'mobx';
import { describe, expect, test } from 'vitest';
import { SyncedStoreRegistry } from './sync/registry.js';
import { SyncTransactionClient } from './sync/transactions.js';
import {
  FakeHost,
  TestItems,
  TestTransaction,
  changesResponse,
  createManualScheduler,
  errorEnvelope,
  liveFrame,
  requestIdOf,
  snapshotResponse,
  transactionAccepted,
  transactionRejected,
} from './sync/test-utils/fake-host.js';
import { MobxSyncedModel } from './mobx/synced-model.js';

const flush = async (turns = 8): Promise<void> => {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
};

describe('client end-to-end', () => {
  test('snapshot, live update, gap catch-up, reconnect, transactions and MobX observation', async () => {
    const host = new FakeHost();
    const scheduler = createManualScheduler();
    const registry = new SyncedStoreRegistry({ host, scheduler });
    const transactions = new SyncTransactionClient({
      host,
      clientId: 'e2e',
      registry,
      scheduler,
    });
    const store = registry.store(TestItems, { list: 'l' });
    const model = new MobxSyncedModel(store);
    const seen: string[][] = [];
    const stopAutorun = autorun(() => {
      seen.push(model.data?.items.map((item) => item.id) ?? []);
    });
    store.subscribe(() => {});
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(0, snapshotResponse('e1', 1, [{ id: 'a' }]));
    await flush();
    expect(model.status).toBe('ready');
    expect(model.data?.items.map((item) => item.id)).toEqual(['a']);

    const sub = host.subscriptions[0]!;
    sub.emit(liveFrame('e1', 1, 2, { id: 'b' }, sub.subscriptionId ?? 'sub-1'));
    await flush();
    expect(model.data?.items.map((item) => item.id)).toEqual(['a', 'b']);

    // gap: dropped frame
    sub.emit(liveFrame('e1', 4, 5, { id: 'd' }, sub.subscriptionId ?? 'sub-1'));
    await flush();
    host.requests
      .at(-1)!
      .resolve(
        changesResponse('e1', 3, [{ syncId: 3, value: { id: 'c' } }], [], { hasNewer: true }),
      );
    await flush();
    expect(model.data?.items.map((item) => item.id)).toEqual(['a', 'b', 'c']);
    host.requests.at(-1)!.resolve(
      changesResponse('e1', 5, [
        { syncId: 4, value: { id: 'd' } },
        { syncId: 5, value: { id: 'e' } },
      ]),
    );
    await flush();
    expect(model.status).toBe('ready');
    expect(model.data?.items.map((item) => item.id)).toEqual(['a', 'b', 'c', 'd', 'e']);

    // reconnect with cursor
    registry.disconnected();
    transactions.disconnected();
    expect(model.status).toBe('stale');
    registry.connected();
    transactions.connected();
    await host.subscriptions[1]?.waitForObserver();
    host.acceptObserve(1, changesResponse('e1', 6, [{ syncId: 6, value: { id: 'f' } }]));
    await flush();
    expect(model.data?.items.map((item) => item.id)).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);

    // transaction accepted
    const accepted = transactions.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: { kind: 'append', item: { id: 'g' } },
      overlay: {
        key: 'g',
        apply: (state) => {
          const current = state as { items?: { id: string }[] } | null;
          const byId = new Map<string, { id: string }>();
          for (const item of current?.items ?? []) byId.set(item.id, item);
          byId.set('g', { id: 'g' });
          return {
            items: [...byId.values()].sort((x, y) => x.id.localeCompare(y.id)),
            byId,
            meta: null,
          } as never;
        },
        settled: (state) => (state as unknown as { byId: Map<string, unknown> }).byId.has('g'),
      },
    });
    await flush();
    expect(model.pending).toEqual(new Set(['g']));
    const acceptedRequest = host.requests.at(-1)!;
    acceptedRequest.resolve(transactionAccepted(1, 8, requestIdOf(acceptedRequest)));
    expect((await accepted).status).toBe('accepted');
    await flush();
    host.requests.at(-1)!.resolve(changesResponse('e1', 8, [{ syncId: 8, value: { id: 'g' } }]));
    await flush();
    expect(model.pending.size).toBe(0);
    expect(model.data?.items.map((item) => item.id)).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g']);

    // transaction rejected
    const rejected = transactions.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: { kind: 'append', item: { id: 'h' } },
      overlay: { key: 'h', apply: (state) => state },
    });
    await flush();
    const rejectedRequest = host.requests.at(-1)!;
    rejectedRequest.resolve(
      transactionRejected(
        2,
        errorEnvelope('rejected', 'denied', false),
        requestIdOf(rejectedRequest),
      ),
    );
    const rejectedValue = await rejected;
    expect(rejectedValue.status).toBe('rejected');
    expect(rejectedValue.error?.code).toBe('rejected');
    expect(model.rejected.get('h')?.message).toBe('denied');
    expect(model.pending.size).toBe(0);

    expect(seen.length).toBeGreaterThan(0);
    stopAutorun();
    model.dispose();
    transactions.dispose();
    registry.clear();
  });
});
