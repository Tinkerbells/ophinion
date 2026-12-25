// Transaction client tests: accept/reject/duplicate/conflict/timeout/offline/queue bounds,
// session identities, reconnect races, malformed replies, reconciliation gating and disposal.

import { describe, expect, test } from 'vitest';
import type { SyncErrorEnvelope } from '@ophinion/protocol/sync/descriptor';
import type { CollectionState } from './collection-reducer.js';
import { SyncRpcError } from './host.js';
import { SyncedStoreRegistry } from './registry.js';
import { SyncTransactionClient } from './transactions.js';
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
  type TestItem,
} from './test-utils/fake-host.js';

type ItemsState = CollectionState<TestItem, { count: number } | null>;

const flush = async (turns = 8): Promise<void> => {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
};

const appendItem =
  (item: TestItem) =>
  (state: unknown): unknown => {
    const current = state as ItemsState | null;
    const byId = new Map(current?.byId ?? []);
    byId.set(item.id, item);
    return {
      items: Array.from(byId.values()).sort((a, b) => a.id.localeCompare(b.id)),
      byId,
      meta: current?.meta ?? null,
    };
  };

const appendItemNonIdempotent =
  (item: TestItem) =>
  (state: unknown): unknown => {
    const current = state as ItemsState | null;
    const items = [...(current?.items ?? []), item];
    const byId = new Map(current?.byId ?? []);
    byId.set(item.id, item);
    return { items, byId, meta: current?.meta ?? null };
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

async function readyStore(host: FakeHost, registry: SyncedStoreRegistry) {
  const store = registry.store(TestItems, { list: 'l' });
  store.subscribe(() => {});
  await host.subscriptions[0]?.waitForObserver();
  host.acceptObserve(0, snapshotResponse('e1', 1, [{ id: 'a' }]));
  await flush();
  return store;
}

describe('SyncTransactionClient', () => {
  test('accepted commits overlay, triggers catch-up and uses monotonic ids', async () => {
    const { host, registry, client } = setup();
    const store = await readyStore(host, registry);
    const result = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: { kind: 'append', item: { id: 'b' } },
      baseSyncId: 3,
      overlay: {
        key: 'b',
        apply: appendItem({ id: 'b' }),
        settled: (state) => (state as ItemsState).byId.has('b'),
      },
    });
    await flush();
    expect(store.getSnapshot().pending).toEqual(new Set(['b']));
    const txReq = host.requests.at(-1)!;
    expect(txReq.responseType).toBe('test.items.transaction.response');
    const clientId = txReq.message.clientId;
    expect(typeof clientId).toBe('string');
    expect(String(clientId)).toMatch(/^c1-[\w-]+:v2$/);
    expect(String(clientId)).not.toContain('~');
    expect(String(clientId).length).toBeLessThanOrEqual(128);
    expect(txReq.message).toMatchObject({
      type: 'test.items.transaction.request',
      clientId,
      transactionId: 1,
      baseSyncId: 3,
      args: { list: 'l' },
      intent: { kind: 'append', item: { id: 'b' } },
    });
    expect(String(txReq.message.requestId).length).toBeLessThanOrEqual(128);
    txReq.resolve(transactionAccepted(1, 7, requestIdOf(txReq)));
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
    txReq.resolve(
      transactionRejected(1, errorEnvelope('conflict', 'duplicate', false), requestIdOf(txReq)),
    );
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
    expect(retry.message).toMatchObject({
      clientId: first.message.clientId,
      transactionId: 1,
      requestId: first.message.requestId,
    });
    retry.resolve(transactionAccepted(1, 3, requestIdOf(retry)));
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
    expect(retry.message).toMatchObject({
      clientId: first.message.clientId,
      transactionId: 2,
      requestId: first.message.requestId,
    });
    retry.resolve(transactionAccepted(2, 4, requestIdOf(retry)));
    expect((await inFlight).status).toBe('accepted');
    registry.clear();
  });

  test('fresh sessions use new identities and bounded ids even with long configured prefixes', async () => {
    const host = new FakeHost();
    const registry = new SyncedStoreRegistry({ host });
    const longBase = 'c'.repeat(220);
    const first = new SyncTransactionClient({ host, clientId: longBase, registry });
    const second = new SyncTransactionClient({ host, clientId: longBase, registry });
    const firstResult = first.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: 1,
    });
    await flush();
    const firstRequest = host.requests.at(-1)!;
    const secondResult = second.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: 2,
    });
    await flush();
    const secondRequest = host.requests.at(-1)!;
    expect(firstRequest.message.transactionId).toBe(1);
    expect(secondRequest.message.transactionId).toBe(1);
    expect(firstRequest.message.clientId).not.toBe(secondRequest.message.clientId);
    for (const request of [firstRequest, secondRequest]) {
      expect(String(request.message.clientId).length).toBeLessThanOrEqual(128);
      expect(String(request.message.requestId).length).toBeLessThanOrEqual(128);
    }
    firstRequest.resolve(transactionAccepted(1, 2, requestIdOf(firstRequest)));
    secondRequest.resolve(transactionAccepted(1, 3, requestIdOf(secondRequest)));
    expect((await firstResult).status).toBe('accepted');
    expect((await secondResult).status).toBe('accepted');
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
    host.requests[0]!.resolve(transactionAccepted(1, 5, requestIdOf(host.requests[0]!)));
    await flush();
    expect(host.requests).toHaveLength(2);
    expect(host.requests[1]!.message).toMatchObject({ transactionId: 2, intent: 2 });
    host.requests[1]!.resolve(transactionAccepted(2, 6, requestIdOf(host.requests[1]!)));
    expect((await results[0]!).status).toBe('accepted');
    expect((await results[1]!).status).toBe('accepted');
    registry.clear();
  });

  test('retryable RPC failure retries after backoff; non-retryable rolls back and rejects', async () => {
    const { host, registry, client, scheduler } = setup();
    const retryable = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: 1,
    });
    await flush();
    const first = host.requests.at(-1)!;
    first.reject(new SyncRpcError(errorEnvelope('unavailable', 'busy', true)));
    await flush();
    expect(scheduler.pending).toBe(1);
    scheduler.runNext();
    await flush();
    expect(host.requests).toHaveLength(2);
    const retry = host.requests.at(-1)!;
    retry.resolve(transactionAccepted(1, 9, requestIdOf(retry)));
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
    const refusedRequest = host.requests.at(-1)!;
    refusedRequest.reject(new SyncRpcError(errorEnvelope('invalid_request', 'bad', false)));
    const refusedValue = await refused;
    expect(refusedValue.status).toBe('rejected');
    expect(refusedValue.error?.code).toBe('invalid_request');
    expect(scheduler.pending).toBe(0);
    registry.clear();
  });

  test('missing status is malformed even with a valid error envelope', async () => {
    const { host, registry, client, scheduler, errors } = setup();
    let settled = false;
    const result = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: 1,
    });
    void result.then(() => {
      settled = true;
    });
    await flush();
    const first = host.requests.at(-1)!;
    first.resolve({
      requestId: requestIdOf(first),
      transactionId: 1,
      error: errorEnvelope('unauthorized', 'not a rejection envelope', false),
    });
    await flush();
    expect(scheduler.pending).toBe(1);
    expect(settled).toBe(false);
    scheduler.runNext();
    await flush();
    const retry = host.requests.at(-1)!;
    expect(retry.message.requestId).toBe(first.message.requestId);
    retry.resolve(transactionAccepted(1, 4, requestIdOf(retry)));
    expect((await result).status).toBe('accepted');
    expect(errors.some((context) => context.includes('malformed reply'))).toBe(true);
    registry.clear();
  });

  test('expired outcome is unknown, records no rejection and reconciles before the successor', async () => {
    const { host, registry, client } = setup();
    const store = await readyStore(host, registry);
    const first = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: 1,
      overlay: { key: 'b', apply: appendItem({ id: 'b' }) },
    });
    const second = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: 2,
    });
    await flush();
    const txReq = host.requests.at(-1)!;
    const sessionClientId = txReq.message.clientId;
    const expired: SyncErrorEnvelope = {
      code: 'conflict',
      message: 'Transaction id expired from the session replay window',
      retryable: false,
      domainCode: 'sync.transaction_expired',
    };
    txReq.resolve(transactionRejected(1, expired, requestIdOf(txReq)));
    const value = await first;
    expect(value.status).toBe('unknown');
    expect(value.error).toMatchObject({ domainCode: 'sync.transaction_expired' });
    expect(store.getSnapshot().pending.size).toBe(0);
    expect(store.getSnapshot().rejected.size).toBe(0);
    expect(registry.getRejected(JSON.stringify(['test.items', 'l'])).size).toBe(0);
    const transactionRequests = () =>
      host.requests.filter((request) => request.message.type === 'test.items.transaction.request');
    expect(transactionRequests()).toHaveLength(1);
    const catchUp = host.requests.at(-1)!;
    expect(catchUp.message.sync).toEqual({ epoch: 'e1', afterSyncId: 1 });
    catchUp.resolve(changesResponse('e1', 2));
    await flush(12);
    expect(transactionRequests()).toHaveLength(2);
    const successor = transactionRequests()[1]!;
    expect(successor.message).toMatchObject({
      transactionId: 2,
      intent: 2,
      clientId: sessionClientId,
    });
    successor.resolve(transactionAccepted(2, 3, requestIdOf(successor)));
    expect((await second).status).toBe('accepted');
    registry.clear();
  });

  test('retired session outcome rotates identity and reconciles before subsequent operations', async () => {
    const { host, registry, client } = setup();
    const store = await readyStore(host, registry);
    const first = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: 1,
      overlay: { key: 'b', apply: appendItem({ id: 'b' }) },
    });
    const second = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: 2,
    });
    await flush();
    const txReq = host.requests.at(-1)!;
    const retiredClientId = txReq.message.clientId;
    const retired: SyncErrorEnvelope = {
      code: 'conflict',
      message: 'Transaction session is retired',
      retryable: false,
      domainCode: 'sync.transaction_session_retired',
    };
    txReq.resolve(transactionRejected(1, retired, requestIdOf(txReq)));
    const value = await first;
    expect(value.status).toBe('unknown');
    expect(value.error).toMatchObject({ domainCode: 'sync.transaction_session_retired' });
    expect(store.getSnapshot().pending.size).toBe(0);
    expect(store.getSnapshot().rejected.size).toBe(0);
    const transactionRequests = () =>
      host.requests.filter((request) => request.message.type === 'test.items.transaction.request');
    expect(transactionRequests()).toHaveLength(1);
    const catchUp = host.requests.at(-1)!;
    expect(catchUp.message.sync).toEqual({ epoch: 'e1', afterSyncId: 1 });
    const third = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: 3,
    });
    await flush();
    expect(transactionRequests()).toHaveLength(1);
    catchUp.resolve(changesResponse('e1', 2));
    await flush(12);
    expect(transactionRequests()).toHaveLength(2);
    const successor = transactionRequests()[1]!;
    expect(successor.message).toMatchObject({ transactionId: 2, intent: 2 });
    const rotatedClientId = successor.message.clientId;
    expect(String(rotatedClientId)).not.toBe(retiredClientId);
    expect(String(rotatedClientId)).toMatch(/^c1-[\w-]+:v2$/);
    expect(String(rotatedClientId).length).toBeLessThanOrEqual(128);
    successor.resolve(transactionAccepted(2, 3, requestIdOf(successor)));
    expect((await second).status).toBe('accepted');
    await flush();
    expect(transactionRequests()).toHaveLength(3);
    const thirdRequest = transactionRequests()[2]!;
    expect(thirdRequest.message).toMatchObject({
      transactionId: 3,
      intent: 3,
      clientId: rotatedClientId,
    });
    thirdRequest.resolve(transactionAccepted(3, 4, requestIdOf(thirdRequest)));
    expect((await third).status).toBe('accepted');
    registry.clear();
  });

  test('session retirement aborts old-session work across partitions and rotates only unsent work', async () => {
    const { host, registry, client } = setup();
    const storeA = registry.store(TestItems, { list: 'a' });
    const storeB = registry.store(TestItems, { list: 'b' });
    const storeC = registry.store(TestItems, { list: 'c' });
    storeA.subscribe(() => {});
    storeB.subscribe(() => {});
    storeC.subscribe(() => {});
    await host.subscriptions[0]?.waitForObserver();
    await host.subscriptions[1]?.waitForObserver();
    await host.subscriptions[2]?.waitForObserver();
    host.acceptObserve(0, snapshotResponse('e1', 10, [{ id: 'a0' }]));
    host.acceptObserve(1, snapshotResponse('e1', 10, [{ id: 'b0' }]));
    host.acceptObserve(2, snapshotResponse('e1', 10, [{ id: 'c0' }]));
    await flush();
    const transactionRequests = () =>
      host.requests.filter((request) => request.message.type === 'test.items.transaction.request');
    const listOf = (request: (typeof host.requests)[number]) =>
      (request.message.args as { list?: string } | undefined)?.list;
    const txA = client.submit({
      transaction: TestTransaction,
      args: { list: 'a' },
      intent: 1,
      overlay: { key: 'a1', apply: appendItem({ id: 'a1' }) },
    });
    const txB1 = client.submit({
      transaction: TestTransaction,
      args: { list: 'b' },
      intent: 2,
      overlay: { key: 'b1', apply: appendItem({ id: 'b1' }) },
    });
    const txB2 = client.submit({
      transaction: TestTransaction,
      args: { list: 'b' },
      intent: 3,
    });
    await flush();
    expect(transactionRequests()).toHaveLength(2);
    const reqA = transactionRequests().find((request) => listOf(request) === 'a')!;
    const reqB1 = transactionRequests().find((request) => listOf(request) === 'b')!;
    const originalClientId = reqA.message.clientId;
    expect(reqB1.message.clientId).toBe(originalClientId);
    expect(storeA.getSnapshot().pending).toEqual(new Set(['a1']));
    expect(storeB.getSnapshot().pending).toEqual(new Set(['b1']));

    const retired: SyncErrorEnvelope = {
      code: 'conflict',
      message: 'Transaction session is retired',
      retryable: false,
      domainCode: 'sync.transaction_session_retired',
    };
    reqB1.resolve(transactionRejected(2, retired, requestIdOf(reqB1)));
    const [resultA, resultB1] = await Promise.all([txA, txB1]);
    expect(resultA.status).toBe('unknown');
    expect(resultA.error).toMatchObject({ domainCode: 'sync.transaction_session_retired' });
    expect(resultB1.status).toBe('unknown');
    expect(storeA.getSnapshot().pending.size).toBe(0);
    expect(storeB.getSnapshot().pending.size).toBe(0);
    expect(storeA.getSnapshot().rejected.size).toBe(0);
    expect(storeB.getSnapshot().rejected.size).toBe(0);
    expect(transactionRequests()).toHaveLength(2);

    const txC = client.submit({
      transaction: TestTransaction,
      args: { list: 'c' },
      intent: 4,
    });
    await flush();
    expect(transactionRequests()).toHaveLength(2);
    const syncRequestFor = (list: string) =>
      host.requests.find(
        (request) =>
          request.message.type === 'test.items.sync.request' &&
          listOf(request) === list &&
          !('subscribe' in request.message) &&
          'sync' in request.message,
      )!;
    const catchUpA = syncRequestFor('a');
    const catchUpB = syncRequestFor('b');
    expect(catchUpA).toBeDefined();
    expect(catchUpB).toBeDefined();
    catchUpA.resolve(changesResponse('e1', 11, [{ syncId: 11, value: { id: 'a1' } }]));
    await flush(12);
    expect(transactionRequests()).toHaveLength(2);
    catchUpB.resolve(changesResponse('e1', 11, [{ syncId: 11, value: { id: 'b1' } }]));
    await flush(12);
    expect(transactionRequests()).toHaveLength(4);
    const sentAfterRetirement = transactionRequests().slice(2);
    const reqB2 = sentAfterRetirement.find((request) => listOf(request) === 'b')!;
    const reqC = sentAfterRetirement.find((request) => listOf(request) === 'c')!;
    expect(reqB2.message).toMatchObject({ transactionId: 3, intent: 3 });
    expect(reqC.message).toMatchObject({ transactionId: 4, intent: 4 });
    const rotatedClientId = reqB2.message.clientId;
    expect(String(rotatedClientId)).not.toBe(originalClientId);
    expect(reqC.message.clientId).toBe(rotatedClientId);
    expect(sentAfterRetirement.some((request) => listOf(request) === 'a')).toBe(false);
    expect(transactionRequests().filter((request) => listOf(request) === 'a')).toHaveLength(1);
    reqA.resolve(transactionAccepted(1, 11, requestIdOf(reqA)));
    await flush();
    expect(transactionRequests()).toHaveLength(4);
    reqB2.resolve(transactionAccepted(3, 12, requestIdOf(reqB2)));
    reqC.resolve(transactionAccepted(4, 13, requestIdOf(reqC)));
    expect((await txB2).status).toBe('accepted');
    expect((await txC).status).toBe('accepted');
    registry.clear();
  });

  test('disconnect invalidates late completions and stale retry timers', async () => {
    const { host, registry, client, scheduler } = setup();
    let settled = false;
    const result = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: 1,
    });
    void result.then(() => {
      settled = true;
    });
    await flush();
    const first = host.requests.at(-1)!;
    first.reject(new Error('old connection'));
    await flush();
    expect(scheduler.pending).toBe(1);
    const staleTimer = scheduler.scheduled.at(-1)!;
    client.disconnected();
    expect(scheduler.pending).toBe(0);
    client.connected();
    await flush();
    const retry = host.requests.at(-1)!;
    expect(retry).not.toBe(first);
    expect(retry.message).toMatchObject({
      clientId: first.message.clientId,
      transactionId: 1,
      requestId: first.message.requestId,
    });
    staleTimer.handler();
    await flush();
    expect(host.requests).toHaveLength(2);
    first.reject(new Error('late failure'));
    await flush();
    expect(scheduler.pending).toBe(0);
    expect(settled).toBe(false);
    retry.resolve(transactionAccepted(1, 4, requestIdOf(retry)));
    expect((await result).status).toBe('accepted');
    registry.clear();
  });

  test('late response after reconnect resubmission cannot settle or schedule retries', async () => {
    const { host, registry, client, scheduler } = setup();
    let settled = false;
    const result = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: 1,
    });
    void result.then(() => {
      settled = true;
    });
    await flush();
    const first = host.requests.at(-1)!;
    client.disconnected();
    client.connected();
    await flush();
    const retry = host.requests.at(-1)!;
    first.resolve(transactionAccepted(1, 99, requestIdOf(first)));
    await flush();
    expect(settled).toBe(false);
    expect(scheduler.pending).toBe(0);
    expect(host.requests).toHaveLength(2);
    retry.resolve(transactionAccepted(1, 4, requestIdOf(retry)));
    const value = await result;
    expect(value.status).toBe('accepted');
    expect(value.syncId).toBe(4);
    registry.clear();
  });

  test('mismatched correlation is rejected as malformed and retried once same-id', async () => {
    const { host, registry, client, scheduler } = setup();
    const result = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: 1,
    });
    await flush();
    const first = host.requests.at(-1)!;
    first.resolve(transactionAccepted(1, 5, 'wrong-request-id'));
    await flush();
    expect(scheduler.pending).toBe(1);
    scheduler.runNext();
    await flush();
    const retry = host.requests.at(-1)!;
    expect(retry).not.toBe(first);
    expect(retry.message.requestId).toBe(first.message.requestId);
    retry.resolve(transactionAccepted(1, 5, requestIdOf(retry)));
    expect((await result).status).toBe('accepted');
    registry.clear();
  });

  test('persistent malformed replies report unknown, remove overlay and reconcile before successors', async () => {
    const { host, registry, client, scheduler, errors } = setup();
    const store = await readyStore(host, registry);
    const first = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: 1,
      overlay: { key: 'b', apply: appendItem({ id: 'b' }) },
    });
    const second = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: 2,
    });
    await flush();
    const malformed = host.requests.at(-1)!;
    malformed.resolve({
      requestId: requestIdOf(malformed),
      transactionId: 1,
      status: 'pending',
      syncId: null,
      error: null,
    });
    await flush();
    expect(scheduler.pending).toBe(1);
    expect(store.getSnapshot().pending).toEqual(new Set(['b']));
    scheduler.runNext();
    await flush();
    const retry = host.requests.at(-1)!;
    expect(retry.message.requestId).toBe(malformed.message.requestId);
    retry.resolve({ requestId: requestIdOf(retry), transactionId: 1, syncId: 7, error: null });
    await flush();
    const unknown = await first;
    expect(unknown.status).toBe('unknown');
    expect(unknown.error).toMatchObject({ code: 'unavailable', retryable: true });
    expect(store.getSnapshot().pending.size).toBe(0);
    expect(errors.some((context) => context.includes('outcome unknown'))).toBe(true);

    const transactionRequests = () =>
      host.requests.filter((request) => request.message.type === 'test.items.transaction.request');
    expect(transactionRequests()).toHaveLength(2);
    const catchUp = host.requests.at(-1)!;
    expect(catchUp.message.sync).toEqual({ epoch: 'e1', afterSyncId: 1 });
    expect(transactionRequests()).toHaveLength(2);

    catchUp.resolve(changesResponse('e1', 8, [{ syncId: 8, value: { id: 'b' } }]));
    await flush(12);
    expect(transactionRequests()).toHaveLength(3);
    const successor = transactionRequests().at(-1)!;
    expect(successor.message).toMatchObject({ transactionId: 2, intent: 2 });
    successor.resolve(transactionAccepted(2, 9, requestIdOf(successor)));
    expect((await second).status).toBe('accepted');
    registry.clear();
  });

  test('refused catch-up fails waiting callers explicitly and rolls back their overlays', async () => {
    const { host, registry, client, scheduler } = setup();
    const store = await readyStore(host, registry);
    const first = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: 1,
    });
    const second = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: 2,
      overlay: { key: 'c', apply: appendItem({ id: 'c' }) },
    });
    await flush();
    const firstRequest = host.requests.at(-1)!;
    firstRequest.resolve({
      requestId: requestIdOf(firstRequest),
      transactionId: 1,
      syncId: 7,
      error: null,
    });
    await flush();
    scheduler.runNext();
    await flush();
    const retry = host.requests.at(-1)!;
    retry.resolve({
      requestId: requestIdOf(retry),
      transactionId: 1,
      status: 'accepted',
      syncId: -1,
      error: null,
    });
    await flush();
    expect((await first).status).toBe('unknown');
    expect(store.getSnapshot().pending).toEqual(new Set(['c']));
    const catchUp = host.requests.at(-1)!;
    expect(catchUp.message.sync).toEqual({ epoch: 'e1', afterSyncId: 1 });
    catchUp.resolve({
      requestId: 'refused',
      error: errorEnvelope('unauthorized', 'catch-up refused', false),
    });
    await flush(12);
    const refused = await second;
    expect(refused.status).toBe('rejected');
    expect(refused.error).toMatchObject({ code: 'unauthorized', message: 'catch-up refused' });
    expect(store.getSnapshot().pending.size).toBe(0);
    expect(
      host.requests.filter((request) => request.message.type === 'test.items.transaction.request'),
    ).toHaveLength(2);
    registry.clear();
  });

  test('delayed acknowledgement after a live update drops predicate-free overlay once without double applying', async () => {
    const { host, registry, client } = setup();
    const store = await readyStore(host, registry);
    const result = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: { kind: 'append', item: { id: 'b' } },
      overlay: { key: 'b', apply: appendItemNonIdempotent({ id: 'b' }) },
    });
    await flush();
    const txReq = host.requests.at(-1)!;
    const sub = host.subscriptions[0]!;
    sub.emit(liveFrame('e1', 1, 2, { id: 'b' }, sub.subscriptionId ?? 'sub-1'));
    await flush();
    txReq.resolve(transactionAccepted(1, 2, requestIdOf(txReq)));
    expect((await result).status).toBe('accepted');
    await flush();
    expect(store.getSnapshot().pending.size).toBe(0);
    expect(store.getSnapshot().data?.items.map((item) => item.id)).toEqual(['a', 'b']);
    expect(host.requests.filter((request) => 'sync' in request.message)).toHaveLength(0);
    registry.clear();
  });

  test('predicate-free overlay survives stale and partial catch-up pages until the acked position', async () => {
    const { host, registry, client } = setup();
    const store = await readyStore(host, registry);
    const result = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: { kind: 'append', item: { id: 'b' } },
      overlay: { key: 'b', apply: appendItem({ id: 'b' }) },
    });
    await flush();
    const txReq = host.requests.at(-1)!;
    txReq.resolve(transactionAccepted(1, 8, requestIdOf(txReq)));
    expect((await result).status).toBe('accepted');
    await flush();
    const stalePage = host.requests.at(-1)!;
    expect(stalePage.message.sync).toEqual({ epoch: 'e1', afterSyncId: 1 });
    stalePage.resolve(changesResponse('e1', 7));
    await flush();
    expect(store.getSnapshot().pending).toEqual(new Set(['b']));
    const partialPage = host.requests.at(-1)!;
    expect(partialPage).not.toBe(stalePage);
    expect(partialPage.message.sync).toEqual({ epoch: 'e1', afterSyncId: 7 });
    partialPage.resolve(
      changesResponse('e1', 8, [{ syncId: 8, value: { id: 'b' } }], [], { hasNewer: true }),
    );
    await flush();
    expect(store.getSnapshot().pending).toEqual(new Set(['b']));
    const completePage = host.requests.at(-1)!;
    expect(completePage).not.toBe(partialPage);
    expect(completePage.message.sync).toEqual({ epoch: 'e1', afterSyncId: 8 });
    completePage.resolve(changesResponse('e1', 8));
    await flush();
    expect(store.getSnapshot().pending.size).toBe(0);
    expect(store.getSnapshot().data?.items.map((item) => item.id)).toEqual(['a', 'b']);
    registry.clear();
  });

  test('a response to a read started before acceptance does not settle the overlay', async () => {
    const { host, registry, client } = setup();
    const store = await readyStore(host, registry);
    const sub = host.subscriptions[0]!;
    sub.emit(liveFrame('e1', 5, 6, { id: 'x' }, sub.subscriptionId ?? 'sub-1'));
    await flush();
    const preAcceptRead = host.requests.at(-1)!;
    expect(preAcceptRead.message.sync).toEqual({ epoch: 'e1', afterSyncId: 1 });
    const result = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: { kind: 'append', item: { id: 'b' } },
      overlay: { key: 'b', apply: appendItem({ id: 'b' }) },
    });
    await flush();
    const txReq = host.requests.at(-1)!;
    txReq.resolve(transactionAccepted(1, 8, requestIdOf(txReq)));
    expect((await result).status).toBe('accepted');
    await flush();
    preAcceptRead.resolve(changesResponse('e1', 8, [{ syncId: 8, value: { id: 'b' } }]));
    await flush();
    expect(store.getSnapshot().pending).toEqual(new Set(['b']));
    const freshRead = host.requests.at(-1)!;
    expect(freshRead).not.toBe(preAcceptRead);
    expect(freshRead.message.sync).toEqual({ epoch: 'e1', afterSyncId: 8 });
    freshRead.resolve(changesResponse('e1', 8));
    await flush();
    expect(store.getSnapshot().pending.size).toBe(0);
    expect(store.getSnapshot().data?.items.map((item) => item.id)).toEqual(['a', 'b']);
    registry.clear();
  });

  test('live update arriving before catch-up response does not apply twice to a non-idempotent overlay', async () => {
    const { host, registry, client } = setup();
    const store = await readyStore(host, registry);
    const observedB: number[] = [];
    store.subscribe(() => {
      observedB.push(store.getSnapshot().data?.items.filter((item) => item.id === 'b').length ?? 0);
    });
    const result = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: { kind: 'append', item: { id: 'b' } },
      overlay: { key: 'b', apply: appendItemNonIdempotent({ id: 'b' }) },
    });
    await flush();
    const txReq = host.requests.at(-1)!;
    txReq.resolve(transactionAccepted(1, 8, requestIdOf(txReq)));
    expect((await result).status).toBe('accepted');
    await flush();
    const catchUp = host.requests.at(-1)!;
    const sub = host.subscriptions[0]!;
    sub.emit(liveFrame('e1', 7, 8, { id: 'b' }, sub.subscriptionId ?? 'sub-1'));
    await flush();
    catchUp.resolve(changesResponse('e1', 8, [{ syncId: 8, value: { id: 'b' } }]));
    await flush();
    expect(store.getSnapshot().pending.size).toBe(0);
    expect(store.getSnapshot().data?.items.map((item) => item.id)).toEqual(['a', 'b']);
    expect(observedB.every((count) => count <= 1)).toBe(true);
    registry.clear();
  });

  test('retryable disconnect during reconciliation keeps successors and finishes on reconnect', async () => {
    const { host, registry, client, scheduler } = setup();
    const store = await readyStore(host, registry);
    const first = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: 1,
      overlay: { key: 'b', apply: appendItem({ id: 'b' }) },
    });
    const second = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: 2,
      overlay: { key: 'c', apply: appendItem({ id: 'c' }) },
    });
    await flush();
    const firstRequest = host.requests.at(-1)!;
    firstRequest.resolve({
      requestId: requestIdOf(firstRequest),
      transactionId: 1,
      status: 'pending',
      syncId: null,
      error: null,
    });
    await flush();
    scheduler.runNext();
    await flush();
    const retry = host.requests.at(-1)!;
    retry.resolve({ requestId: requestIdOf(retry), transactionId: 1, syncId: 7, error: null });
    await flush();
    expect((await first).status).toBe('unknown');
    expect(store.getSnapshot().pending).toEqual(new Set(['c']));
    const catchUp = host.requests.at(-1)!;
    expect(catchUp.message.sync).toEqual({ epoch: 'e1', afterSyncId: 1 });

    let secondSettled = false;
    void second.then(() => {
      secondSettled = true;
    });
    registry.disconnected();
    client.disconnected();
    await flush(12);
    expect(secondSettled).toBe(false);
    expect(store.getSnapshot().pending).toEqual(new Set(['c']));

    registry.connected();
    client.connected();
    await flush(12);
    const reconnectCatchUp = host.requests.at(-1)!;
    expect(reconnectCatchUp).not.toBe(catchUp);
    expect(reconnectCatchUp.message.subscribe).toBeUndefined();
    expect(reconnectCatchUp.message.sync).toEqual({ epoch: 'e1', afterSyncId: 1 });
    reconnectCatchUp.resolve(changesResponse('e1', 2, [{ syncId: 2, value: { id: 'c' } }]));
    await flush(16);
    const successor = host.requests.at(-1)!;
    expect(successor.message.type).toBe('test.items.transaction.request');
    expect(successor.message).toMatchObject({ transactionId: 2, intent: 2 });
    successor.resolve(transactionAccepted(2, 3, requestIdOf(successor)));
    expect((await second).status).toBe('accepted');
    const successorCatchUp = host.requests.at(-1)!;
    expect(successorCatchUp.message.sync).toEqual({ epoch: 'e1', afterSyncId: 2 });
    successorCatchUp.resolve(changesResponse('e1', 3, [{ syncId: 3, value: { id: 'c' } }]));
    await flush();
    expect(store.getSnapshot().pending.size).toBe(0);
    registry.clear();
  });

  test('unreachable acknowledgement bounds catch-up without spinning', async () => {
    const { host, registry, client, errors } = setup();
    const store = await readyStore(host, registry);
    const result = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: { kind: 'append', item: { id: 'b' } },
      overlay: { key: 'b', apply: appendItem({ id: 'b' }) },
    });
    await flush();
    const txReq = host.requests.at(-1)!;
    txReq.resolve(transactionAccepted(1, 99, requestIdOf(txReq)));
    expect((await result).status).toBe('accepted');
    await flush();
    const firstCatchUp = host.requests.at(-1)!;
    expect(firstCatchUp.message.sync).toEqual({ epoch: 'e1', afterSyncId: 1 });
    firstCatchUp.resolve(changesResponse('e1', 8));
    await flush();
    expect(store.getSnapshot().pending).toEqual(new Set(['b']));
    const secondCatchUp = host.requests.at(-1)!;
    expect(secondCatchUp).not.toBe(firstCatchUp);
    expect(secondCatchUp.message.sync).toEqual({ epoch: 'e1', afterSyncId: 8 });
    secondCatchUp.resolve(changesResponse('e1', 8));
    await flush(12);
    expect(store.getSnapshot().pending.size).toBe(0);
    expect(host.requests.filter((request) => 'sync' in request.message)).toHaveLength(2);
    expect(errors.some((context) => context.includes('catch-up'))).toBe(true);
    registry.clear();
  });

  test('committed overlay settles on epoch reset even when the new head is lower', async () => {
    const { host, registry, client } = setup();
    const store = registry.store(TestItems, { list: 'l' });
    store.subscribe(() => {});
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(0, snapshotResponse('e1', 100, [{ id: 'a' }]));
    await flush();
    const result = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: { kind: 'append', item: { id: 'b' } },
      overlay: { key: 'b', apply: appendItem({ id: 'b' }) },
    });
    await flush();
    const txReq = host.requests.at(-1)!;
    txReq.resolve(transactionAccepted(1, 101, requestIdOf(txReq)));
    expect((await result).status).toBe('accepted');
    await flush();
    const catchUp = host.requests.at(-1)!;
    expect(catchUp.message.sync).toEqual({ epoch: 'e1', afterSyncId: 100 });
    catchUp.resolve(snapshotResponse('e2', 1, [{ id: 'a' }], { reason: 'epoch_changed' }));
    await flush(12);
    expect(store.getSnapshot().pending.size).toBe(0);
    expect(store.getSnapshot().status).toBe('ready');
    expect(store.getSnapshot().data?.items.map((item) => item.id)).toEqual(['a']);
    expect(host.requests.filter((request) => 'sync' in request.message)).toHaveLength(1);
    registry.clear();
  });

  test('accepted sync id below the old-epoch head survives reconnect until post-reset confirmation', async () => {
    const { host, registry, client } = setup();
    const store = registry.store(TestItems, { list: 'l' });
    store.subscribe(() => {});
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(0, snapshotResponse('e1', 100, [{ id: 'a' }]));
    await flush();
    registry.disconnected();
    client.disconnected();
    registry.connected();
    client.connected();
    await flush();
    const result = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: { kind: 'append', item: { id: 'b' } },
      overlay: { key: 'b', apply: appendItem({ id: 'b' }) },
    });
    await flush();
    const txReq = host.requests.at(-1)!;
    expect(txReq.message.type).toBe('test.items.transaction.request');
    txReq.resolve(transactionAccepted(1, 5, requestIdOf(txReq)));
    expect((await result).status).toBe('accepted');
    await flush();
    expect(store.getSnapshot().pending).toEqual(new Set(['b']));
    const resetResponse = host.requests.at(-1)!;
    expect(resetResponse).not.toBe(txReq);
    expect(resetResponse.message.subscribe).toBeUndefined();
    expect(resetResponse.message.sync).toEqual({ epoch: 'e1', afterSyncId: 100 });
    resetResponse.resolve(
      snapshotResponse('e2', 5, [{ id: 'a' }, { id: 'b' }], { reason: 'epoch_changed' }),
    );
    await flush(12);
    expect(store.getSnapshot().pending.size).toBe(0);
    expect(store.getSnapshot().data?.items.map((item) => item.id)).toEqual(['a', 'b']);
    registry.clear();
  });

  test('commit during an in-flight epoch reset survives until a post-commit response', async () => {
    const { host, registry, client } = setup();
    const store = registry.store(TestItems, { list: 'l' });
    store.subscribe(() => {});
    await host.subscriptions[0]?.waitForObserver();
    host.acceptObserve(0, snapshotResponse('e1', 100, [{ id: 'a' }]));
    await flush();
    const reconciliation = registry.reconcilePartition(JSON.stringify(['test.items', 'l']));
    await flush();
    const resetResponse = host.requests.at(-1)!;
    expect(resetResponse.message.sync).toEqual({ epoch: 'e1', afterSyncId: 100 });
    const result = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: { kind: 'append', item: { id: 'b' } },
      overlay: { key: 'b', apply: appendItem({ id: 'b' }) },
    });
    await flush();
    const txReq = host.requests.at(-1)!;
    txReq.resolve(transactionAccepted(1, 5, requestIdOf(txReq)));
    expect((await result).status).toBe('accepted');
    await flush();
    expect(store.getSnapshot().pending).toEqual(new Set(['b']));
    resetResponse.resolve(snapshotResponse('e2', 1, [{ id: 'a' }], { reason: 'epoch_changed' }));
    await flush();
    await reconciliation;
    expect(store.getSnapshot().pending).toEqual(new Set(['b']));
    const postCommit = host.requests.at(-1)!;
    expect(postCommit).not.toBe(resetResponse);
    expect(postCommit.message.sync).toEqual({ epoch: 'e2', afterSyncId: 1 });
    postCommit.resolve(changesResponse('e2', 5, [{ syncId: 5, value: { id: 'b' } }]));
    await flush(12);
    expect(store.getSnapshot().pending.size).toBe(0);
    expect(store.getSnapshot().data?.items.map((item) => item.id)).toEqual(['a', 'b']);
    registry.clear();
  });

  test('disposal drains stacked overlays without dispatching and ignores late replies', async () => {
    const { host, registry, client } = setup();
    const store = await readyStore(host, registry);
    const first = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: 1,
      overlay: { key: 'b', apply: appendItem({ id: 'b' }) },
    });
    const second = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: 2,
      overlay: { key: 'c', apply: appendItem({ id: 'c' }) },
    });
    await flush();
    expect(store.getSnapshot().pending).toEqual(new Set(['b', 'c']));
    const transactionRequests = () =>
      host.requests.filter((request) => request.message.type === 'test.items.transaction.request');
    expect(transactionRequests()).toHaveLength(1);
    const inFlight = transactionRequests()[0]!;
    const requestCount = host.requests.length;
    client.dispose();
    client.dispose();
    expect(host.requests).toHaveLength(requestCount);
    const results = await Promise.all([first, second]);
    for (const value of results) {
      expect(value.status).toBe('rejected');
      expect(value.error).toMatchObject({ code: 'unavailable', retryable: true });
    }
    expect(store.getSnapshot().pending.size).toBe(0);
    inFlight.resolve(transactionAccepted(1, 2, requestIdOf(inFlight)));
    await flush();
    expect(host.requests).toHaveLength(requestCount);
    expect(store.getSnapshot().pending.size).toBe(0);
    const disposedSubmit = await client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: 3,
    });
    expect(disposedSubmit.status).toBe('rejected');
    expect(host.requests).toHaveLength(requestCount);
    registry.clear();
  });

  test('successor starts with the initial retry delay after the predecessor retried', async () => {
    const { host, registry, client, scheduler } = setup();
    const first = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: 1,
    });
    const second = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: 2,
    });
    await flush();
    const firstAttempt = host.requests.at(-1)!;
    firstAttempt.reject(new Error('transient one'));
    await flush();
    expect(scheduler.lastDelay).toBe(1000);
    scheduler.runNext();
    await flush();
    const secondAttempt = host.requests.at(-1)!;
    secondAttempt.reject(new Error('transient two'));
    await flush();
    expect(scheduler.lastDelay).toBe(2000);
    scheduler.runNext();
    await flush();
    const thirdAttempt = host.requests.at(-1)!;
    thirdAttempt.resolve(transactionAccepted(1, 5, requestIdOf(thirdAttempt)));
    await flush();
    const successor = host.requests.at(-1)!;
    expect(successor.message).toMatchObject({ transactionId: 2, intent: 2 });
    successor.reject(new Error('successor transient'));
    await flush();
    expect(scheduler.lastDelay).toBe(1000);
    scheduler.runNext();
    await flush();
    const successorRetry = host.requests.at(-1)!;
    successorRetry.resolve(transactionAccepted(2, 6, requestIdOf(successorRetry)));
    expect((await first).status).toBe('accepted');
    expect((await second).status).toBe('accepted');
    registry.clear();
  });

  test('retryable catch-up failure keeps the unknown-outcome gate for later work', async () => {
    const { host, registry, client, scheduler } = setup();
    const store = await readyStore(host, registry);
    const first = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: 1,
      overlay: { key: 'b', apply: appendItem({ id: 'b' }) },
    });
    await flush();
    const txRequest = host.requests.at(-1)!;
    txRequest.resolve(
      transactionRejected(
        1,
        {
          code: 'conflict',
          message: 'Transaction id expired from the session replay window',
          retryable: false,
          domainCode: 'sync.transaction_expired',
        },
        requestIdOf(txRequest),
      ),
    );
    expect((await first).status).toBe('unknown');
    const catchUp = host.requests.at(-1)!;
    expect(catchUp.message.sync).toEqual({ epoch: 'e1', afterSyncId: 1 });
    catchUp.reject(new SyncRpcError(errorEnvelope('unavailable', 'busy', true)));
    await flush(12);
    expect(store.getSnapshot().status).toBe('error');

    store.retry();
    await host.subscriptions[1]?.waitForObserver();
    host.acceptObserve(1, snapshotResponse('e1', 1, [{ id: 'a' }]));
    await flush();
    expect(store.getSnapshot().status).toBe('ready');

    const transactionRequests = () =>
      host.requests.filter((request) => request.message.type === TestTransaction.requestType);
    const successor = client.submit({
      transaction: TestTransaction,
      args: { list: 'l' },
      intent: 2,
    });
    await flush();
    expect(transactionRequests()).toHaveLength(1);
    expect(scheduler.pending).toBe(1);
    scheduler.runNext();
    await flush(12);
    const retryCatchUp = host.requests.at(-1)!;
    expect(retryCatchUp.message.type).toBe(TestItems.requestType);
    expect(retryCatchUp.message.sync).toEqual({ epoch: 'e1', afterSyncId: 1 });
    retryCatchUp.resolve(changesResponse('e1', 2));
    await flush(12);
    expect(transactionRequests()).toHaveLength(2);
    const successorRequest = transactionRequests()[1]!;
    expect(successorRequest.message).toMatchObject({ transactionId: 2, intent: 2 });
    successorRequest.resolve(transactionAccepted(2, 3, requestIdOf(successorRequest)));
    expect((await successor).status).toBe('accepted');
    registry.clear();
  });
});
