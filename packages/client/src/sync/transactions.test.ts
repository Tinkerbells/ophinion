// Transaction client tests: accept/reject/duplicate/conflict/timeout/offline/queue bounds.

import { describe, expect, test } from 'vitest';
import { SyncedStoreRegistry } from './registry.js';
import { SyncTransactionClient } from './transactions.js';
import {
  FakeHost,
  TestItems,
  TestTransaction,
  createManualScheduler,
  errorEnvelope,
  snapshotResponse,
  transactionAccepted,
  transactionRejected,
} from './test-utils/fake-host.js';

const flush = async (turns = 8): Promise<void> => {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
};

function setup(options: { maxQueuedPerPartition?: number } = {}) {
  const host = new FakeHost();
  const errors: string[] = [];
  const registry = new SyncedStoreRegistry({
    host,
    onError: (_error, context) => errors.push(context),
  });
  const scheduler = createManualScheduler();
  const client = new SyncTransactionClient({
    host,
    clientId: 'c1',
    registry,
    scheduler,
    onError: (_error, context) => errors.push(context),
    ...(options.maxQueuedPerPartition
      ? { maxQueuedPerPartition: options.maxQueuedPerPartition }
      : {}),
  });
  return { host, registry, client, scheduler, errors };
}

describe('SyncTransactionClient', () => {
  test('accepted commits overlay, triggers catch-up and uses monotonic ids', async () => {
    const { host, registry, client } = setup();
    const store = registry.store(TestItems, { list: 'l' });
    store.subscribe(() => {});
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(0, snapshotResponse('e1', 1, [{ id: 'a' }]));
    await flush();
    const appended = store.optimistic({
      key: 'b',
      apply: (state) => {
        const byId = new Map(state?.byId ?? []);
        byId.set('b', { id: 'b' });
        return {
          items: [...byId.values()].sort((x, y) => x.id.localeCompare(y.id)),
          byId,
          meta: null,
        };
      },
      settled: (state) => state.byId.has('b'),
    });
    // register directly through submit overlay path
    appended.rollback();
    const result = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: { kind: 'append', item: { id: 'b' } },
      baseSyncId: 3,
      overlay: {
        key: 'b',
        apply: (state) => {
          const current = state as { items?: { id: string }[] } | null;
          const byId = new Map<string, { id: string }>();
          for (const item of current?.items ?? []) byId.set(item.id, item);
          byId.set('b', { id: 'b' });
          return {
            items: [...byId.values()].sort((x, y) => x.id.localeCompare(y.id)),
            byId,
            meta: null,
          } as never;
        },
        settled: (state) => (state as unknown as { byId: Map<string, unknown> }).byId.has('b'),
      },
    });
    await flush();
    expect(store.getSnapshot().pending).toEqual(new Set(['b']));
    const txReq = host.requests.at(-1)!;
    expect(txReq.responseType).toBe('test.items.transaction.response');
    expect(txReq.message).toMatchObject({
      type: 'test.items.transaction.request',
      clientId: 'c1',
      transactionId: 1,
      baseSyncId: 3,
      args: { list: 'l' },
      intent: { kind: 'append', item: { id: 'b' } },
    });
    txReq.resolve(transactionAccepted(1, 7));
    await flush();
    const resultValue = await result;
    expect(resultValue.status).toBe('accepted');
    expect(resultValue.syncId).toBe(7);
    const catchUp = host.requests.at(-1)!;
    expect(catchUp.message.sync).toEqual({ epoch: 'e1', afterSyncId: 1 });
    catchUp.resolve({
      requestId: 'req',
      sync: { mode: 'changes', epoch: 'e1', headSyncId: 7 },
      delta: { upserts: [{ syncId: 7, value: { id: 'b' } }], removals: [] },
      error: null,
    });
    await flush();
    expect(store.getSnapshot().pending.size).toBe(0);
    expect(store.getSnapshot().data?.items.map((i) => i.id)).toEqual(['a', 'b']);
    registry.clear();
  });

  test('rejected rolls back overlay and records rejected state; conflict envelope preserved', async () => {
    const { host, registry, client } = setup();
    const key = JSON.stringify(['test.items', 'l']);
    const result = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: { kind: 'append', item: { id: 'x' } },
      overlay: {
        key: 'x',
        apply: (state) => state,
        settled: () => false,
      },
    });
    await flush();
    const txReq = host.requests.at(-1)!;
    txReq.resolve(transactionRejected(1, errorEnvelope('conflict', 'duplicate', false)));
    const value = await result;
    expect(value.status).toBe('rejected');
    expect(value.error?.code).toBe('conflict');
    expect(registry.getRejected(key).get('x')?.message).toBe('duplicate');
    expect(registry.project(key, null).pending.size).toBe(0);
    registry.clearRejection(key, 'x');
    expect(registry.getRejected(key).size).toBe(0);
    registry.clear();
  });

  test('duplicate id after unknown outcome retries with the same clientId:transactionId', async () => {
    const { host, registry, client, scheduler } = setup();
    const result = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: { kind: 'append', item: { id: 'x' } },
    });
    await flush();
    const first = host.requests.at(-1)!;
    first.reject(new Error('timeout'));
    await flush();
    expect(scheduler.pending).toBe(1);
    scheduler.runNext();
    await flush();
    const retry = host.requests.at(-1)!;
    expect(retry).not.toBe(first);
    expect(retry.message).toMatchObject({ clientId: 'c1', transactionId: 1 });
    expect(first.message).toMatchObject({ clientId: 'c1', transactionId: 1 });
    retry.resolve(transactionAccepted(1, 3));
    expect((await result).status).toBe('accepted');
    registry.clear();
  });

  test('offline fails fast with unavailable, rolls back, keeps no offline queue; reconnect retries in-flight same id', async () => {
    const { host, registry, client } = setup();
    client.disconnected();
    const offline = await client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: { kind: 'append', item: { id: 'y' } },
      overlay: {
        key: 'y',
        apply: (state) => state,
        settled: () => false,
      },
    });
    expect(offline.status).toBe('rejected');
    expect(offline.error?.code).toBe('unavailable');
    expect(offline.error?.retryable).toBe(true);
    expect(host.requests).toHaveLength(0);
    expect(registry.project(JSON.stringify(['test.items', 'l']), null).pending.size).toBe(0);

    client.connected();
    const inFlight = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: { kind: 'append', item: { id: 'z' } },
    });
    await flush();
    const first = host.requests.at(-1)!;
    client.disconnected();
    client.connected();
    await flush();
    const retry = host.requests.at(-1)!;
    expect(retry).not.toBe(first);
    expect(retry.message).toMatchObject({ clientId: 'c1', transactionId: 2 });
    expect(first.message).toMatchObject({ transactionId: 2 });
    retry.resolve(transactionAccepted(2, 4));
    expect((await inFlight).status).toBe('accepted');
    registry.clear();
  });

  test('bounded per-partition FIFO queue rejects overflow and preserves order', async () => {
    const { host, registry, client } = setup({ maxQueuedPerPartition: 2 });
    const results = [
      client.submit({ transaction: TestTransaction, args: { list: 'l' }, intent: 1 }),
      client.submit({ transaction: TestTransaction, args: { list: 'l' }, intent: 2 }),
      client.submit({ transaction: TestTransaction, args: { list: 'l' }, intent: 3 }),
    ];
    const overflow = await results[2]!;
    expect(overflow.status).toBe('rejected');
    expect(overflow.error?.code).toBe('too_large');
    await flush();
    expect(host.requests).toHaveLength(1);
    host.requests[0]!.resolve(transactionAccepted(1, 5));
    await flush();
    expect(host.requests).toHaveLength(2);
    expect(host.requests[1]!.message).toMatchObject({ transactionId: 2, intent: 2 });
    host.requests[1]!.resolve(transactionAccepted(2, 6));
    expect((await results[0]!).status).toBe('accepted');
    expect((await results[1]!).status).toBe('accepted');
    registry.clear();
  });

  test('retryable RPC envelope retries after backoff; non-retryable rolls back and rejects', async () => {
    const { host, registry, client, scheduler } = setup();
    const retryable = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: 1,
    });
    await flush();
    host.requests
      .at(-1)!
      .resolve({ requestId: 'tx', error: errorEnvelope('unavailable', 'busy', true) });
    await flush();
    expect(scheduler.pending).toBe(1);
    scheduler.runNext();
    await flush();
    expect(host.requests).toHaveLength(2);
    host.requests.at(-1)!.resolve(transactionAccepted(1, 9));
    expect((await retryable).status).toBe('accepted');

    const refused = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: 2,
      overlay: {
        key: 'r',
        apply: (state) => state,
        settled: () => false,
      },
    });
    await flush();
    host.requests
      .at(-1)!
      .resolve({ requestId: 'tx', error: errorEnvelope('invalid_request', 'bad', false) });
    const refusedValue = await refused;
    expect(refusedValue.status).toBe('rejected');
    expect(refusedValue.error?.code).toBe('invalid_request');
    expect(scheduler.pending).toBe(0);
    registry.clear();
  });
});
