/// <reference types="node" />
// Recovery integration tests over a real loopback WebSocket transport. Exercises reconnect late
// and malformed replies, queued overlays and repeated client + MobX lifecycle cleanup.

import { autorun, reaction } from 'mobx';
import { describe, expect, test } from 'vitest';
import {
  RUNTIME_PROTOCOL_VERSION,
  RUNTIME_UNSUBSCRIBE_TYPE,
  RUNTIME_WELCOME_TYPE,
} from '@ophinion/protocol/runtime/descriptor';
import type { CollectionState } from '../sync/collection-reducer.js';
import {
  TestItems,
  TestTransaction,
  changesResponse,
  createManualScheduler,
  deferred,
  errorEnvelope,
  liveFrame,
  snapshotResponse,
  transactionAccepted,
  type ManualScheduler,
  type TestItem,
} from '../sync/test-utils/fake-host.js';
import { MobxSyncedModel } from '../mobx/synced-model.js';
import { SyncedStoreRegistry } from '../sync/registry.js';
import type { SyncStore } from '../sync/index.js';
import { SyncTransactionClient } from '../sync/transactions.js';
import { WebSocketSyncHost } from './index.js';
import {
  LoopbackRuntime,
  type LoopbackConnection,
  type LoopbackMessage,
} from './test-utils/loopback-runtime.js';

type ItemsState = CollectionState<TestItem, null>;
type SyncedModel = MobxSyncedModel<ItemsState>;

const WAIT_TIMEOUT_MS = 3_000;

class PhaseGuard {
  private readonly completed: string[] = [];

  get last(): string {
    return this.completed.at(-1) ?? 'none';
  }

  done(phase: string): void {
    this.completed.push(phase);
  }

  describe(): string {
    return `completed phases: ${this.completed.join(' > ') || 'none'}`;
  }

  timeout(label: string, timeoutMs: number): Error {
    return new Error(
      `Watchdog timeout after ${timeoutMs}ms waiting for ${label}; ${this.describe()}`,
    );
  }
}

interface ClientStack {
  readonly scheduler: ManualScheduler;
  readonly errors: Array<{ error: unknown; context: string }>;
  readonly host: WebSocketSyncHost;
  readonly registry: SyncedStoreRegistry;
  readonly transactions: SyncTransactionClient;
  cleanup(): void;
  subscribeErrors(listener: () => void): () => void;
}

function createClientStack(runtime: LoopbackRuntime): ClientStack {
  const scheduler = createManualScheduler();
  const errors: Array<{ error: unknown; context: string }> = [];
  const errorListeners = new Set<() => void>();
  const report = (error: unknown, context: string): void => {
    errors.push({ error, context });
    for (const listener of Array.from(errorListeners)) listener();
  };
  const backoff = { initialMs: 10, maxMs: 40, factor: 2 };
  const host = new WebSocketSyncHost({
    url: runtime.url,
    token: 'test-token',
    clientId: 'loop-client',
    scheduler,
    backoff,
    requestTimeoutMs: 5_000,
    onError: report,
  });
  const registry = new SyncedStoreRegistry({ host, scheduler, backoff, onError: report });
  const transactions = new SyncTransactionClient({
    host,
    clientId: 'loop-client',
    registry,
    scheduler,
    backoff,
    onError: report,
  });
  const stopStatus = host.addStatusListener((status) => {
    if (status === 'connected') {
      registry.connected();
      transactions.connected();
    } else if (status === 'reconnecting' || status === 'closed') {
      registry.disconnected();
      transactions.disconnected();
    }
  });
  let cleaned = false;
  return {
    scheduler,
    errors,
    host,
    registry,
    transactions,
    cleanup: () => {
      if (cleaned) return;
      cleaned = true;
      stopStatus();
      transactions.dispose();
      registry.clear();
      host.dispose();
    },
    subscribeErrors: (listener) => {
      errorListeners.add(listener);
      return () => {
        errorListeners.delete(listener);
      };
    },
  };
}

interface WaitSource<T> {
  readonly check: () => T | null;
  readonly subscribe: (notify: () => void) => () => void;
}

function waitForValue<T>(label: string, guard: PhaseGuard, source: WaitSource<T>): Promise<T> {
  const immediate = source.check();
  if (immediate !== null) return Promise.resolve(immediate);
  const { promise, resolve, reject } = deferred<T>();
  let unsubscribe = (): void => {};
  let settled = false;
  const finish = (action: () => void): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    unsubscribe();
    action();
  };
  const notify = (): void => {
    const value = source.check();
    if (value !== null) finish(() => resolve(value));
  };
  // Bounded watchdog for a stuck barrier; event-driven waits never advance or sleep on time.
  const timer = setTimeout(() => {
    finish(() => reject(guard.timeout(label, WAIT_TIMEOUT_MS)));
  }, WAIT_TIMEOUT_MS);
  unsubscribe = source.subscribe(notify);
  notify();
  return promise;
}

function waitForStore<T>(
  store: { subscribe(listener: () => void): () => void },
  read: () => T | null,
  label: string,
  guard: PhaseGuard,
): Promise<T> {
  return waitForValue(label, guard, {
    check: read,
    subscribe: (notify) => store.subscribe(notify),
  });
}

async function waitForHostStatus(
  host: WebSocketSyncHost,
  status: string,
  label: string,
  guard: PhaseGuard,
): Promise<void> {
  await waitForValue(label, guard, {
    check: () => (host.status === status ? true : null),
    subscribe: (notify) => host.addStatusListener(() => notify()),
  });
}

async function waitForServer(
  runtime: LoopbackRuntime,
  label: string,
  predicate: () => boolean,
  guard: PhaseGuard,
): Promise<void> {
  await waitForValue(label, guard, {
    check: () => (predicate() ? true : null),
    subscribe: (notify) => runtime.subscribe(notify),
  });
}

async function waitForError(
  stack: ClientStack,
  predicate: (entry: { error: unknown; context: string }) => boolean,
  label: string,
  guard: PhaseGuard,
): Promise<void> {
  await waitForValue(label, guard, {
    check: () => (stack.errors.some(predicate) ? true : null),
    subscribe: (notify) => stack.subscribeErrors(notify),
  });
}

async function connect(
  runtime: LoopbackRuntime,
  host: WebSocketSyncHost,
  guard: PhaseGuard,
  label: string,
): Promise<LoopbackConnection> {
  const describe = (): string => guard.describe();
  const connection = await runtime.nextConnection(`${label}: connection`, { describe });
  const hello = await connection.waitForMessage(
    `${label}: runtime.hello`,
    (message) => message.type === 'runtime.hello',
    { describe },
  );
  expect(hello).toMatchObject({
    type: 'runtime.hello',
    clientId: 'loop-client',
    token: 'test-token',
    protocolVersion: RUNTIME_PROTOCOL_VERSION,
  });
  connection.send({
    type: RUNTIME_WELCOME_TYPE,
    payload: {
      requestId: hello.requestId,
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
      serverVersion: '0.1.0',
      connectionId: connection.id,
    },
  });
  await waitForHostStatus(host, 'connected', `${label}: host connected`, guard);
  guard.done(`${label} handshake`);
  return connection;
}

function listOf(message: LoopbackMessage): unknown {
  const args = message.args;
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return undefined;
  return (args as Record<string, unknown>).list;
}

function isSubscribeFor(message: LoopbackMessage, list: string): boolean {
  return (
    message.type === TestItems.requestType &&
    message.subscribe !== undefined &&
    listOf(message) === list
  );
}

function isSyncAfter(message: LoopbackMessage, epoch: string, afterSyncId: number): boolean {
  if (message.type !== TestItems.requestType || message.subscribe !== undefined) return false;
  const sync = message.sync;
  if (typeof sync !== 'object' || sync === null || Array.isArray(sync)) return false;
  const record = sync as Record<string, unknown>;
  return record.epoch === epoch && record.afterSyncId === afterSyncId;
}

function isUnsubscribe(message: LoopbackMessage, subscriptionId: string): boolean {
  return message.type === RUNTIME_UNSUBSCRIBE_TYPE && message.subscriptionId === subscriptionId;
}

function asPayload(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>;
}

function snapshotPayload(
  request: LoopbackMessage,
  epoch: string,
  headSyncId: number,
  items: TestItem[],
  subscriptionId: string,
): Record<string, unknown> {
  return {
    ...asPayload(snapshotResponse(epoch, headSyncId, items)),
    requestId: request.requestId,
    subscriptionId,
  };
}

function changesPayload(
  request: LoopbackMessage,
  epoch: string,
  headSyncId: number,
  upserts: Array<{ syncId: number; value: TestItem }> = [],
  subscriptionId?: string,
): Record<string, unknown> {
  return {
    ...asPayload(changesResponse(epoch, headSyncId, upserts)),
    requestId: request.requestId,
    ...(subscriptionId !== undefined ? { subscriptionId } : {}),
  };
}

function appendItem(item: TestItem): (state: unknown) => unknown {
  return (state) => {
    const current = state as ItemsState | null;
    const byId = new Map(current?.byId ?? []);
    byId.set(item.id, item);
    return {
      items: Array.from(byId.values()).sort((left, right) => left.id.localeCompare(right.id)),
      byId,
      meta: current?.meta ?? null,
    };
  };
}

function idsOf(model: SyncedModel): string[] {
  return model.data?.items.map((item) => item.id) ?? [];
}

function describeGuard(guard: PhaseGuard): () => string {
  return guard.describe.bind(guard);
}

interface RecoverySession {
  readonly runtime: LoopbackRuntime;
  readonly guard: PhaseGuard;
  readonly stack: ClientStack;
  attach(store: SyncStore<ItemsState>): SyncedModel;
  teardown(): Promise<void>;
}

async function createRecoverySession(): Promise<RecoverySession> {
  const runtime = await LoopbackRuntime.start();
  const guard = new PhaseGuard();
  const stack = createClientStack(runtime);
  let model: SyncedModel | null = null;
  let unsubscribeStore: (() => void) | null = null;
  let cleaned = false;
  return {
    runtime,
    guard,
    stack,
    attach: (store) => {
      model = new MobxSyncedModel(store);
      unsubscribeStore = store.subscribe(() => {});
      return model;
    },
    teardown: async () => {
      if (cleaned) return;
      cleaned = true;
      try {
        unsubscribeStore?.();
        model?.dispose();
        stack.cleanup();
        await waitForServer(
          runtime,
          'client closed all connections',
          () => runtime.openConnections.length === 0,
          guard,
        );
      } finally {
        await runtime.close();
      }
    },
  };
}

describe('recovery integration over real WebSocket transport', () => {
  test('reconnect ignores late replies and recovers from malformed responses', async () => {
    const session = await createRecoverySession();
    const { runtime, guard, stack } = session;
    try {
      const first = await connect(runtime, stack.host, guard, 'initial');
      const store = stack.registry.store(TestItems, { list: 'l' });
      const model = session.attach(store);
      const subscribe = await first.waitForMessage(
        'initial: subscribe',
        (message) => isSubscribeFor(message, 'l'),
        { describe: describeGuard(guard) },
      );
      expect(subscribe.sync).toBeUndefined();
      first.send({
        type: TestItems.responseType,
        payload: snapshotPayload(subscribe, 'e1', 1, [{ id: 'a' }], 'sub-1'),
      });
      await waitForStore(
        store,
        () => (store.getSnapshot().status === 'ready' ? store : null),
        'initial snapshot ready',
        guard,
      );
      expect(model.status).toBe('ready');
      expect(idsOf(model)).toEqual(['a']);
      guard.done('initial snapshot');

      first.send({
        type: TestItems.updateType,
        payload: liveFrame('e1', 1, 2, { id: 'b' }, 'sub-1'),
      });
      await waitForStore(
        store,
        () => (store.getSnapshot().data?.items.length === 2 ? store : null),
        'live update applied',
        guard,
      );
      expect(idsOf(model)).toEqual(['a', 'b']);
      guard.done('live update applied');

      first.send({
        type: TestItems.updateType,
        payload: liveFrame('e1', 4, 5, { id: 'e' }, 'sub-1'),
      });
      const gapRequest = await first.waitForMessage(
        'gap catch-up request',
        (message) => isSyncAfter(message, 'e1', 2),
        { describe: describeGuard(guard) },
      );
      guard.done('gap catch-up queued');

      first.drop();
      await waitForStore(
        store,
        () => (store.getSnapshot().status === 'stale' ? store : null),
        'stale after disconnect',
        guard,
      );
      expect(model.isStale).toBe(true);
      expect(idsOf(model)).toEqual(['a', 'b']);
      expect(stack.scheduler.pending).toBe(1);
      guard.done('connection dropped');

      stack.scheduler.runNext();
      const second = await connect(runtime, stack.host, guard, 'reconnect');
      const resubscribe = await second.waitForMessage(
        'reconnect: subscribe',
        (message) => isSubscribeFor(message, 'l'),
        { describe: describeGuard(guard) },
      );
      expect(resubscribe.sync).toEqual({ epoch: 'e1', afterSyncId: 2 });
      guard.done('resubscribed from cursor');

      second.send({
        type: TestItems.responseType,
        payload: {
          ...asPayload(changesResponse('e1', 9, [{ syncId: 9, value: { id: 'late' } }])),
          requestId: gapRequest.requestId,
        },
      });
      second.send({
        type: TestItems.updateType,
        payload: liveFrame('e1', 9, 10, { id: 'late-live' }, 'sub-1'),
      });
      second.sendRaw('{not-json');
      second.send({
        type: TestItems.responseType,
        payload: { requestId: resubscribe.requestId, subscriptionId: 'sub-2' },
      });
      await waitForStore(
        store,
        () => (store.getSnapshot().status === 'error' ? store : null),
        'malformed response error state',
        guard,
      );
      expect(model.status).toBe('error');
      expect(model.error).toMatchObject({ code: 'unavailable', retryable: true });
      expect(idsOf(model)).toEqual(['a', 'b']);
      expect(stack.errors.some((entry) => entry.context === 'receive')).toBe(true);
      guard.done('late reply ignored; malformed response rejected');

      const unsubscribe = await second.waitForMessage(
        'unsubscribe malformed subscription',
        (message) => isUnsubscribe(message, 'sub-2'),
        { describe: describeGuard(guard) },
      );
      expect(unsubscribe.subscriptionId).toBe('sub-2');
      guard.done('malformed subscription released');

      expect(stack.scheduler.pending).toBe(1);
      stack.scheduler.runNext();
      const retry = await second.waitForMessage(
        'retry subscribe',
        (message) => isSubscribeFor(message, 'l'),
        { describe: describeGuard(guard) },
      );
      expect(retry.sync).toEqual({ epoch: 'e1', afterSyncId: 2 });
      second.send({
        type: TestItems.responseType,
        payload: changesPayload(retry, 'e1', 3, [{ syncId: 3, value: { id: 'd' } }], 'sub-3'),
      });
      await waitForStore(
        store,
        () => (store.getSnapshot().status === 'ready' ? store : null),
        'ready after malformed recovery',
        guard,
      );
      expect(idsOf(model)).toEqual(['a', 'b', 'd']);
      guard.done('recovered after malformed response');

      second.send({
        type: TestItems.responseType,
        payload: {
          ...asPayload(changesResponse('e1', 9, [{ syncId: 9, value: { id: 'late' } }])),
          requestId: gapRequest.requestId,
        },
      });
      second.send({
        type: TestItems.updateType,
        payload: liveFrame('e1', 3, 4, { id: 'e' }, 'sub-3'),
      });
      await waitForStore(
        store,
        () => (store.getSnapshot().data?.items.some((item) => item.id === 'e') ? store : null),
        'live update after late replay',
        guard,
      );
      expect(idsOf(model)).toEqual(['a', 'b', 'd', 'e']);
      expect(stack.scheduler.pending).toBe(0);
      guard.done('late replay ignored after recovery');

      await session.teardown();
      expect(stack.scheduler.pending).toBe(0);
      expect(model.isDisposed).toBe(true);
      expect(runtime.openConnections).toHaveLength(0);
    } finally {
      await session.teardown();
    }
  });

  test('queued overlays survive malformed transaction replies and reconnect, then settle', async () => {
    const session = await createRecoverySession();
    const { runtime, guard, stack } = session;
    try {
      const first = await connect(runtime, stack.host, guard, 'initial');
      const store = stack.registry.store(TestItems, { list: 'l' });
      const model = session.attach(store);
      const subscribe = await first.waitForMessage(
        'initial: subscribe',
        (message) => isSubscribeFor(message, 'l'),
        { describe: describeGuard(guard) },
      );
      first.send({
        type: TestItems.responseType,
        payload: snapshotPayload(subscribe, 'e1', 1, [{ id: 'a' }], 'sub-1'),
      });
      await waitForStore(
        store,
        () => (store.getSnapshot().status === 'ready' ? store : null),
        'initial snapshot ready',
        guard,
      );

      const firstResult = stack.transactions.submit({
        transaction: TestTransaction,
        args: { list: 'l' },
        intent: { kind: 'append', item: { id: 'b' } },
        overlay: { key: 'b', apply: appendItem({ id: 'b' }) },
      });
      const secondResult = stack.transactions.submit({
        transaction: TestTransaction,
        args: { list: 'l' },
        intent: { kind: 'append', item: { id: 'c' } },
        overlay: { key: 'c', apply: appendItem({ id: 'c' }) },
      });
      await waitForStore(
        store,
        () => (store.getSnapshot().pending.size === 2 ? store : null),
        'stacked overlays visible',
        guard,
      );
      expect(model.pending).toEqual(new Set(['b', 'c']));
      expect(idsOf(model)).toEqual(['a', 'b', 'c']);
      const transactionRequest = await first.waitForMessage(
        'transaction 1 request',
        (message) => message.type === TestTransaction.requestType,
        { describe: describeGuard(guard) },
      );
      expect(transactionRequest).toMatchObject({
        transactionId: 1,
        args: { list: 'l' },
        intent: { kind: 'append', item: { id: 'b' } },
      });
      expect(
        first.received.filter((message) => message.type === TestTransaction.requestType),
      ).toHaveLength(1);
      guard.done('overlays queued while transaction 1 in flight');

      first.send({
        type: TestTransaction.responseType,
        payload: {
          requestId: transactionRequest.requestId,
          transactionId: 99,
          status: 'accepted',
          syncId: 2,
          error: null,
        },
      });
      await waitForError(
        stack,
        (entry) => entry.context.includes('malformed reply'),
        'malformed transaction reply reported',
        guard,
      );
      expect(stack.scheduler.pending).toBe(1);
      expect(model.pending).toEqual(new Set(['b', 'c']));
      expect(idsOf(model)).toEqual(['a', 'b', 'c']);
      guard.done('malformed transaction reply retried');

      stack.scheduler.runNext();
      const retry = await first.waitForMessage(
        'transaction 1 retry',
        (message) => message.type === TestTransaction.requestType,
        { describe: describeGuard(guard) },
      );
      expect(retry).toMatchObject({
        requestId: transactionRequest.requestId,
        clientId: transactionRequest.clientId,
        transactionId: 1,
      });
      guard.done('same-id transaction retry sent');

      first.drop();
      await waitForStore(
        store,
        () => (store.getSnapshot().status === 'stale' ? store : null),
        'stale after disconnect',
        guard,
      );
      expect(model.pending).toEqual(new Set(['b', 'c']));
      expect(idsOf(model)).toEqual(['a', 'b', 'c']);
      expect(stack.scheduler.pending).toBe(1);
      guard.done('transaction in flight dropped with connection');

      const offline = await stack.transactions.submit({
        transaction: TestTransaction,
        args: { list: 'l' },
        intent: { kind: 'append', item: { id: 'd' } },
        overlay: { key: 'd', apply: appendItem({ id: 'd' }) },
      });
      expect(offline).toMatchObject({
        status: 'rejected',
        error: { code: 'unavailable', retryable: true },
      });
      expect(model.pending).toEqual(new Set(['b', 'c']));
      expect(idsOf(model)).toEqual(['a', 'b', 'c']);

      stack.scheduler.runNext();
      const second = await connect(runtime, stack.host, guard, 'reconnect');
      const resubscribe = await second.waitForMessage(
        'reconnect: subscribe',
        (message) => isSubscribeFor(message, 'l'),
        { describe: describeGuard(guard) },
      );
      expect(resubscribe.sync).toEqual({ epoch: 'e1', afterSyncId: 1 });
      const reconnectRetry = await second.waitForMessage(
        'reconnect: transaction 1 retry',
        (message) => message.type === TestTransaction.requestType,
        { describe: describeGuard(guard) },
      );
      expect(reconnectRetry).toMatchObject({
        requestId: transactionRequest.requestId,
        clientId: transactionRequest.clientId,
        transactionId: 1,
      });
      guard.done('reconnected; subscription and transaction resubmitted');

      second.send({
        type: TestItems.responseType,
        payload: changesPayload(resubscribe, 'e1', 1, [], 'sub-2'),
      });
      await waitForStore(
        store,
        () => (store.getSnapshot().status === 'ready' ? store : null),
        'ready after reconnect',
        guard,
      );
      expect(model.pending).toEqual(new Set(['b', 'c']));
      expect(idsOf(model)).toEqual(['a', 'b', 'c']);

      second.send({
        type: TestTransaction.responseType,
        payload: transactionAccepted(1, 2, String(reconnectRetry.requestId)),
      });
      expect(await firstResult).toMatchObject({ status: 'accepted', syncId: 2 });
      const catchUpForFirst = await second.waitForMessage(
        'catch-up after transaction 1 acceptance',
        (message) => isSyncAfter(message, 'e1', 1),
        { describe: describeGuard(guard) },
      );
      const transaction2 = await second.waitForMessage(
        'transaction 2 request',
        (message) => message.type === TestTransaction.requestType && message.transactionId === 2,
        { describe: describeGuard(guard) },
      );
      expect(transaction2).toMatchObject({
        transactionId: 2,
        args: { list: 'l' },
        intent: { kind: 'append', item: { id: 'c' } },
      });
      second.send({
        type: TestItems.responseType,
        payload: changesPayload(catchUpForFirst, 'e1', 2, [{ syncId: 2, value: { id: 'b' } }]),
      });
      await waitForStore(
        store,
        () => (store.getSnapshot().pending.size === 1 ? store : null),
        'first overlay settled',
        guard,
      );
      expect(model.pending).toEqual(new Set(['c']));
      expect(idsOf(model)).toEqual(['a', 'b', 'c']);
      guard.done('first overlay settled; second transaction dispatched');

      second.send({
        type: TestTransaction.responseType,
        payload: transactionAccepted(2, 6, String(transaction2.requestId)),
      });
      expect(await secondResult).toMatchObject({ status: 'accepted', syncId: 6 });
      const catchUpForSecond = await second.waitForMessage(
        'catch-up after transaction 2 acceptance',
        (message) => isSyncAfter(message, 'e1', 2),
        { describe: describeGuard(guard) },
      );
      second.send({
        type: TestItems.responseType,
        payload: changesPayload(catchUpForSecond, 'e1', 6, [{ syncId: 6, value: { id: 'c' } }]),
      });
      await waitForStore(
        store,
        () =>
          store.getSnapshot().status === 'ready' && store.getSnapshot().pending.size === 0
            ? store
            : null,
        'both overlays settled',
        guard,
      );
      expect(model.pending.size).toBe(0);
      expect(model.rejected.size).toBe(0);
      expect(model.status).toBe('ready');
      expect(idsOf(model)).toEqual(['a', 'b', 'c']);
      guard.done('second overlay settled');

      const firstTransactions = first.received.filter(
        (message) => message.type === TestTransaction.requestType && message.transactionId === 1,
      );
      const secondTransactions = second.received.filter(
        (message) => message.type === TestTransaction.requestType && message.transactionId === 1,
      );
      expect(firstTransactions).toHaveLength(2);
      expect(secondTransactions).toHaveLength(1);
      for (const frame of [...firstTransactions, ...secondTransactions]) {
        expect(frame).toMatchObject({
          requestId: transactionRequest.requestId,
          clientId: transactionRequest.clientId,
          transactionId: 1,
        });
      }
      expect(
        second.received.filter(
          (message) => message.type === TestTransaction.requestType && message.transactionId === 2,
        ),
      ).toHaveLength(1);

      await session.teardown();
      expect(stack.scheduler.pending).toBe(0);
      expect(model.isDisposed).toBe(true);
      expect(runtime.openConnections).toHaveLength(0);
    } finally {
      await session.teardown();
    }
  });

  test('repeated client and MobX disposal leaves no listeners, timers, overlays or connections', async () => {
    const runtime = await LoopbackRuntime.start();
    const guard = new PhaseGuard();
    try {
      for (let cycle = 1; cycle <= 3; cycle += 1) {
        await runLifecycleCycle(runtime, cycle, guard);
      }
      expect(runtime.connections).toHaveLength(3);
      expect(runtime.openConnections).toHaveLength(0);
    } finally {
      await runtime.close();
    }
  });
});

async function runLifecycleCycle(
  runtime: LoopbackRuntime,
  cycle: number,
  guard: PhaseGuard,
): Promise<void> {
  const stack = createClientStack(runtime);
  const label = `cycle ${cycle}`;
  const models: SyncedModel[] = [];
  const disposers: Array<() => void> = [];
  const unsubscribes: Array<() => void> = [];
  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    for (const dispose of disposers) dispose();
    for (const unsubscribe of unsubscribes) unsubscribe();
    for (const model of models) model.dispose();
    stack.cleanup();
  };
  try {
    const connection = await connect(runtime, stack.host, guard, label);
    const listA = `${label}-a`;
    const listB = `${label}-b`;
    const listC = `${label}-c`;
    const storeA = stack.registry.store(TestItems, { list: listA });
    const storeB = stack.registry.store(TestItems, { list: listB });
    const storeC = stack.registry.store(TestItems, { list: listC });
    const modelA = new MobxSyncedModel(storeA);
    const modelB = new MobxSyncedModel(storeB);
    models.push(modelA, modelB);

    const statusUpdates: string[] = [];
    const reactionCounts: number[] = [];
    disposers.push(
      autorun(() => {
        statusUpdates.push(modelA.status);
      }),
      reaction(
        () => modelA.data,
        (data) => reactionCounts.push(data?.items.length ?? 0),
      ),
    );
    unsubscribes.push(
      storeA.subscribe(() => {}),
      storeB.subscribe(() => {}),
      storeC.subscribe(() => {}),
    );

    const describe = describeGuard(guard);
    const subscribeA = await connection.waitForMessage(
      `${label}: subscribe A`,
      (message) => isSubscribeFor(message, listA),
      { describe },
    );
    const subscribeB = await connection.waitForMessage(
      `${label}: subscribe B`,
      (message) => isSubscribeFor(message, listB),
      { describe },
    );
    const subscribeC = await connection.waitForMessage(
      `${label}: subscribe C`,
      (message) => isSubscribeFor(message, listC),
      { describe },
    );
    const subA = `sub-${cycle}-a`;
    const subB = `sub-${cycle}-b`;
    connection.send({
      type: TestItems.responseType,
      payload: snapshotPayload(subscribeA, 'e1', 1, [{ id: `a-${cycle}` }], subA),
    });
    connection.send({
      type: TestItems.responseType,
      payload: snapshotPayload(subscribeB, 'e1', 1, [{ id: `b-${cycle}` }], subB),
    });
    connection.send({
      type: TestItems.responseType,
      payload: {
        requestId: subscribeC.requestId,
        error: errorEnvelope('unavailable', 'temporarily down', true),
      },
    });
    await waitForStore(
      storeA,
      () => (storeA.getSnapshot().status === 'ready' ? storeA : null),
      `${label}: A ready`,
      guard,
    );
    await waitForStore(
      storeB,
      () => (storeB.getSnapshot().status === 'ready' ? storeB : null),
      `${label}: B ready`,
      guard,
    );
    await waitForStore(
      storeC,
      () => (storeC.getSnapshot().status === 'error' ? storeC : null),
      `${label}: C error`,
      guard,
    );
    expect(modelA.status).toBe('ready');
    expect(modelB.status).toBe('ready');
    expect(stack.scheduler.pending).toBeGreaterThanOrEqual(1);
    guard.done(`${label} subscribed with a retry timer`);

    const pendingTransform = appendItem({ id: `pending-${cycle}` });
    storeA.optimistic({
      key: `p-${cycle}`,
      apply: (state) => pendingTransform(state) as ItemsState | null,
      settled: () => false,
    });
    const keyB = JSON.stringify([TestItems.prefix, listB]);
    stack.registry.rejectTransaction(
      keyB,
      errorEnvelope('rejected', 'denied', false),
      `r-${cycle}`,
    );
    expect(modelA.pending).toEqual(new Set([`p-${cycle}`]));
    expect(modelB.rejected.get(`r-${cycle}`)?.message).toBe('denied');

    const transaction = stack.transactions.submit({
      transaction: TestTransaction,
      args: { list: listA },
      intent: { kind: 'append', item: { id: `queued-${cycle}` } },
      overlay: {
        key: `t-${cycle}`,
        apply: appendItem({ id: `queued-${cycle}` }),
        settled: () => false,
      },
    });
    await connection.waitForMessage(
      `${label}: transaction request`,
      (message) => message.type === TestTransaction.requestType,
      { describe },
    );
    expect(modelA.pending).toEqual(new Set([`p-${cycle}`, `t-${cycle}`]));
    guard.done(`${label} overlays active with transaction in flight`);

    const reactionCount = reactionCounts.length;
    const statusCount = statusUpdates.length;
    const dataBeforeDispose = modelA.data;
    const pendingBeforeDispose = modelA.pending;
    modelA.dispose();
    modelA.dispose();
    modelB.dispose();
    modelB.dispose();
    expect(modelA.isDisposed).toBe(true);
    expect(modelB.isDisposed).toBe(true);

    connection.send({
      type: TestItems.updateType,
      payload: liveFrame('e1', 1, 2, { id: `live-${cycle}` }, subA),
    });
    await waitForStore(
      storeA,
      () =>
        storeA.getSnapshot().data?.items.some((item) => item.id === `live-${cycle}`)
          ? storeA
          : null,
      `${label}: live update after MobX dispose`,
      guard,
    );
    expect(reactionCounts).toHaveLength(reactionCount);
    expect(statusUpdates).toHaveLength(statusCount);
    expect(modelA.data).toBe(dataBeforeDispose);
    expect(modelA.pending).toBe(pendingBeforeDispose);
    guard.done(`${label} MobX reactions stopped after dispose`);

    stack.transactions.dispose();
    stack.transactions.dispose();
    expect(await transaction).toMatchObject({
      status: 'rejected',
      error: { code: 'unavailable', retryable: true },
    });
    expect(storeA.getSnapshot().pending).toEqual(new Set([`p-${cycle}`]));
    guard.done(`${label} transaction disposed and overlays settled to pending`);

    stack.registry.clear();
    const unsubscribeA = await connection.waitForMessage(
      `${label}: unsubscribe A`,
      (message) => isUnsubscribe(message, subA),
      { describe },
    );
    const unsubscribeB = await connection.waitForMessage(
      `${label}: unsubscribe B`,
      (message) => isUnsubscribe(message, subB),
      { describe },
    );
    expect(unsubscribeA.subscriptionId).toBe(subA);
    expect(unsubscribeB.subscriptionId).toBe(subB);
    guard.done(`${label} subscriptions released`);

    const hostStatuses: string[] = [];
    stack.host.addStatusListener((status) => hostStatuses.push(status));
    cleanup();
    expect(stack.host.status).toBe('closed');
    expect(hostStatuses).toEqual(['closed']);
    stack.host.dispose();
    expect(hostStatuses).toEqual(['closed']);
    const afterDisposeStatuses: string[] = [];
    stack.host.addStatusListener((status) => afterDisposeStatuses.push(status));
    expect(afterDisposeStatuses).toHaveLength(0);

    await waitForServer(
      runtime,
      `${label}: server connection closed`,
      () => runtime.openConnections.length === 0,
      guard,
    );
    expect(stack.scheduler.pending).toBe(0);
    expect(stack.scheduler.runAll()).toBe(0);
    expect(stack.registry.getSnapshot(keyB).status).toBe('loading');
    expect(stack.registry.getRejected(keyB).size).toBe(0);
    expect(stack.registry.project(keyB, null).pending.size).toBe(0);
    expect(runtime.openConnections).toHaveLength(0);
    expect(runtime.connections).toHaveLength(cycle);
    guard.done(`${label} fully cleaned`);
  } finally {
    cleanup();
  }
}
