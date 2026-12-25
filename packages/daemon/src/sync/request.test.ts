/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { describe, expect, test, vi } from 'vitest';
import type { SyncErrorEnvelope, SyncTransactionRequest } from '@ophinion/protocol/sync/descriptor';
import { defineSyncTransaction } from '@ophinion/protocol/sync/transaction';
import { createInMemorySyncDelivery } from './delivery.js';
import { SyncDomainError, toSyncErrorEnvelope } from './errors.js';
import { handleSyncRequest, type SyncBackend, type SyncLiveFrame } from './handler.js';
import { createMemoryCollectionBackend } from './memory-collection.js';
import { SyncSequencer } from './sequencer.js';
import {
  Counter,
  TestItems,
  type AnyResponse,
  type CounterResponse,
  type CounterUpdate,
} from './test-fixtures.js';
import {
  createSyncTransactionCoordinator,
  createSyncTransactionHandler,
  type SyncTransactionCommitResult,
} from './transaction-handler.js';

interface Sent {
  type: string;
  payload: Record<string, unknown>;
  source: object | undefined;
}

function recorder() {
  const sent: Sent[] = [];
  const emitForSource = (message: { type: string; payload: object }, source?: object): void => {
    sent.push({ ...message, payload: message.payload as Record<string, unknown>, source });
  };
  return { sent, emitForSource };
}

function gatedCounter() {
  const subscribers = new Set<(frame: SyncLiveFrame<number>) => void>();
  let releaseRead!: () => void;
  let gate = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  let reads = 0;
  let detached = 0;
  const backend: SyncBackend<{ id: string }, number, number, number> = {
    async read() {
      reads += 1;
      await gate;
      return { mode: 'snapshot', epoch: 'e1', headSyncId: 2, snapshot: 2 };
    },
    subscribe(_args, emit) {
      subscribers.add(emit);
      return () => {
        detached += 1;
        subscribers.delete(emit);
      };
    },
  };
  return {
    backend,
    release: () => releaseRead(),
    resetGate: () => {
      gate = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
    },
    emit: (syncId: number, epoch = 'e1', event = syncId) => {
      for (const emit of [...subscribers]) emit({ epoch, syncId, event });
    },
    get reads() {
      return reads;
    },
    get detached() {
      return detached;
    },
    get subscribers() {
      return subscribers.size;
    },
  };
}

describe('handleSyncRequest', () => {
  test('authorizes before reading or subscribing and maps authorization to a structured error', async () => {
    const counter = gatedCounter();
    const delivery = createInMemorySyncDelivery();
    const { sent, emitForSource } = recorder();
    await handleSyncRequest({
      resource: Counter,
      backend: counter.backend,
      delivery,
      emitForSource,
      request: { requestId: 'r1', args: { id: 'x' }, subscribe: {} },
      authorize: () => {
        throw new SyncDomainError({ code: 'unauthorized', message: 'Unknown counter' });
      },
    });
    expect(sent).toEqual([
      {
        type: Counter.responseType,
        payload: {
          requestId: 'r1',
          error: { code: 'unauthorized', message: 'Unknown counter', retryable: false },
        },
        source: undefined,
      },
    ]);
    expect(counter.reads).toBe(0);
    expect(counter.subscribers).toBe(0);
    expect(delivery.owners()).toHaveLength(0);
  });

  test('unexpected read failures are logged and returned as a generic internal error', async () => {
    const errors: unknown[] = [];
    const { sent, emitForSource } = recorder();
    const delivery = createInMemorySyncDelivery();
    const boom = new Error('secret internal path /home/x');
    await handleSyncRequest({
      resource: Counter,
      backend: {
        read: async () => {
          throw boom;
        },
        subscribe: () => () => {},
      },
      delivery,
      emitForSource,
      request: { requestId: 'r1', args: { id: 'x' } },
      authorize: () => {},
      onError: (error) => errors.push(error),
    });
    expect(errors).toEqual([boom]);
    expect(sent[0]?.payload).toEqual({
      requestId: 'r1',
      error: { code: 'internal', message: 'Internal error', retryable: false },
    });
  });

  test('buffers live frames during the read and relays only frames after the response head', async () => {
    const counter = gatedCounter();
    const delivery = createInMemorySyncDelivery();
    const { sent, emitForSource } = recorder();
    const source = {};
    const pending = handleSyncRequest({
      resource: Counter,
      backend: counter.backend,
      delivery,
      emitForSource,
      request: { requestId: 'r1', args: { id: 'x' }, subscribe: {} },
      sourceSocket: source,
      authorize: () => {},
    });
    await expect.poll(() => counter.subscribers).toBe(1);
    counter.emit(1);
    counter.emit(2);
    counter.emit(3);
    counter.release();
    await pending;
    const response = sent[0]?.payload as CounterResponse | undefined;
    expect(response).toMatchObject({
      requestId: 'r1',
      subscriptionId: expect.any(String),
      sync: { mode: 'snapshot', epoch: 'e1', headSyncId: 2 },
      snapshot: 2,
      error: null,
    });
    expect(sent[0]?.source).toBe(source);

    counter.emit(3);
    counter.emit(4);
    const updates = sent.filter((entry) => entry.type === Counter.updateType);
    expect(updates.map((entry) => entry.payload)).toEqual<CounterUpdate[]>([
      { subscriptionId: response!.subscriptionId, epoch: 'e1', prevSyncId: 2, syncId: 3, event: 3 },
      { subscriptionId: response!.subscriptionId, epoch: 'e1', prevSyncId: 3, syncId: 4, event: 4 },
    ]);
    await delivery.close();
  });

  test('a hidden live event is dropped without moving prevSyncId', async () => {
    const counter = gatedCounter();
    counter.release();
    const delivery = createInMemorySyncDelivery();
    const { sent, emitForSource } = recorder();
    await handleSyncRequest({
      resource: Counter,
      backend: counter.backend,
      delivery,
      emitForSource,
      request: { requestId: 'r1', args: { id: 'x' }, subscribe: {} },
      authorize: () => {},
      projectLive: (event) => (event % 2 === 0 ? event : null),
    });
    counter.emit(3);
    counter.emit(4);
    counter.emit(5);
    counter.emit(6);
    const updates = sent.filter((entry) => entry.type === Counter.updateType);
    expect(updates.map((entry) => entry.payload)).toEqual([
      expect.objectContaining({ prevSyncId: 2, syncId: 4, event: 4 }),
      expect.objectContaining({ prevSyncId: 4, syncId: 6, event: 6 }),
    ]);
    await delivery.close();
  });

  test('allow revocation drops live updates before delivery', async () => {
    const counter = gatedCounter();
    counter.release();
    const delivery = createInMemorySyncDelivery();
    const { sent, emitForSource } = recorder();
    let allowed = true;
    await handleSyncRequest({
      resource: Counter,
      backend: counter.backend,
      delivery,
      emitForSource,
      request: { requestId: 'r1', args: { id: 'x' }, subscribe: {} },
      authorize: () => {},
      allow: () => allowed,
    });
    counter.emit(3);
    allowed = false;
    counter.emit(4);
    allowed = true;
    counter.emit(5);
    const updates = sent.filter((entry) => entry.type === Counter.updateType);
    expect(updates.map((entry) => entry.payload)).toEqual([
      expect.objectContaining({ prevSyncId: 2, syncId: 3, event: 3 }),
      expect.objectContaining({ prevSyncId: 4, syncId: 5, event: 5 }),
    ]);
    await delivery.close();
  });

  test('a new epoch is relayed with the last subscriber sync id as prev even when ids are lower', async () => {
    const counter = gatedCounter();
    counter.release();
    const delivery = createInMemorySyncDelivery();
    const { sent, emitForSource } = recorder();
    await handleSyncRequest({
      resource: Counter,
      backend: counter.backend,
      delivery,
      emitForSource,
      request: { requestId: 'r1', args: { id: 'x' }, subscribe: {} },
      authorize: () => {},
    });
    counter.emit(1, 'e2');
    counter.emit(2, 'e2');
    const updates = sent.filter((entry) => entry.type === Counter.updateType);
    expect(updates.map((entry) => entry.payload)).toEqual([
      expect.objectContaining({ epoch: 'e2', prevSyncId: 2, syncId: 1 }),
      expect.objectContaining({ epoch: 'e2', prevSyncId: 1, syncId: 2 }),
    ]);
    await delivery.close();
  });

  test('releasing the subscription detaches from the backend and stops updates', async () => {
    const counter = gatedCounter();
    counter.release();
    const delivery = createInMemorySyncDelivery();
    const { sent, emitForSource } = recorder();
    await handleSyncRequest({
      resource: Counter,
      backend: counter.backend,
      delivery,
      emitForSource,
      request: { requestId: 'r1', args: { id: 'x' }, subscribe: {} },
      authorize: () => {},
    });
    expect(counter.subscribers).toBe(1);
    await delivery.close();
    expect(counter.detached).toBe(1);
    counter.emit(5);
    expect(sent.filter((entry) => entry.type === Counter.updateType)).toEqual([]);
  });

  test('aborting while the read is in flight skips the response and releases', async () => {
    const counter = gatedCounter();
    const delivery = createInMemorySyncDelivery();
    const { sent, emitForSource } = recorder();
    const pending = handleSyncRequest({
      resource: Counter,
      backend: counter.backend,
      delivery,
      emitForSource,
      request: { requestId: 'r1', args: { id: 'x' }, subscribe: {} },
      authorize: () => {},
    });
    await expect.poll(() => counter.subscribers).toBe(1);
    await delivery.close();
    counter.release();
    await pending;
    expect(sent).toEqual([]);
    expect(counter.detached).toBe(1);
  });

  test('an overflowing relay buffer fails with too_large and detaches', async () => {
    const counter = gatedCounter();
    const delivery = createInMemorySyncDelivery();
    const { sent, emitForSource } = recorder();
    const pending = handleSyncRequest({
      resource: Counter,
      backend: counter.backend,
      delivery,
      emitForSource,
      request: { requestId: 'r1', args: { id: 'x' }, subscribe: {} },
      authorize: () => {},
      maxBufferedFrames: 2,
    });
    await expect.poll(() => counter.subscribers).toBe(1);
    counter.emit(10);
    counter.emit(11);
    counter.emit(12);
    counter.release();
    await pending;
    expect(sent).toHaveLength(1);
    expect(sent[0]?.payload).toMatchObject({
      requestId: 'r1',
      error: { code: 'too_large', retryable: true },
    });
    expect(counter.subscribers).toBe(0);
  });

  test('a byte overflow also fails safely', async () => {
    const counter = gatedCounter();
    const delivery = createInMemorySyncDelivery();
    const { sent, emitForSource } = recorder();
    const pending = handleSyncRequest({
      resource: Counter,
      backend: counter.backend,
      delivery,
      emitForSource,
      request: { requestId: 'r1', args: { id: 'x' }, subscribe: {} },
      authorize: () => {},
      maxBufferedBytes: 8,
    });
    await expect.poll(() => counter.subscribers).toBe(1);
    counter.emit(10);
    counter.release();
    await pending;
    expect(sent[0]?.payload).toMatchObject({ error: { code: 'too_large' } });
  });

  test('clamps oversized page limits and rejects oversized snapshots with too_large', async () => {
    let seenLimit: number | undefined;
    const delivery = createInMemorySyncDelivery();
    const { emitForSource } = recorder();
    await handleSyncRequest({
      resource: Counter,
      backend: {
        async read(_args, _cursor, page) {
          seenLimit = page?.limit;
          return { mode: 'snapshot', epoch: 'e1', headSyncId: 5, snapshot: 5 };
        },
        subscribe: () => () => {},
      },
      delivery,
      emitForSource,
      request: { requestId: 'r1', args: { id: 'x' }, page: { direction: 'tail', limit: 5000 } },
      authorize: () => {},
      maxPageSize: 10,
    });
    expect(seenLimit).toBe(10);

    const oversizedDelivery = createInMemorySyncDelivery();
    const oversized = recorder();
    const backend = createMemoryCollectionBackend({
      resource: TestItems,
      sequencer: new SyncSequencer(),
      read: async () => ({
        items: [{ id: 'a', label: 'x'.repeat(256) }],
        meta: { total: 1 },
      }),
    });
    await handleSyncRequest({
      resource: TestItems,
      backend,
      delivery: oversizedDelivery,
      emitForSource: oversized.emitForSource,
      request: { requestId: 'r2', args: { listId: 'l' } },
      authorize: () => {},
      maxResponseBytes: 64,
    });
    expect(oversized.sent[0]?.payload).toMatchObject({
      requestId: 'r2',
      error: { code: 'too_large', retryable: false },
    });
    expect(oversized.sent[0]?.payload).not.toHaveProperty('snapshot');
    backend.close();
  });

  test('a stream serving pages applies projectResponse and respond error is null on success', async () => {
    const delivery = createInMemorySyncDelivery();
    const { sent, emitForSource } = recorder();
    await handleSyncRequest({
      resource: Counter,
      backend: {
        async read() {
          return { mode: 'snapshot', epoch: 'e1', headSyncId: 5, snapshot: 5 };
        },
        subscribe: () => () => {},
      },
      delivery,
      emitForSource,
      request: { requestId: 'r1', args: { id: 'x' }, page: { direction: 'tail', limit: 10 } },
      authorize: () => {},
      projectResponse: (result) =>
        result.mode === 'snapshot'
          ? { ...result, snapshot: (result.snapshot as number) * 2 }
          : result,
    });
    expect(sent[0]?.payload).toEqual({
      requestId: 'r1',
      sync: { mode: 'snapshot', epoch: 'e1', headSyncId: 5 },
      snapshot: 10,
      error: null,
    });
  });
});

describe('handleSyncRequest over the memory collection backend', () => {
  test('subscription sees snapshot then live deltas with matching prevSyncId and authorize is respected', async () => {
    const sequencer = new SyncSequencer();
    const backend = createMemoryCollectionBackend({
      resource: TestItems,
      sequencer,
      read: async () => ({ items: [{ id: 'a', label: 'a' }], meta: { total: 1 } }),
    });
    const delivery = createInMemorySyncDelivery();
    const { sent, emitForSource } = recorder();
    await handleSyncRequest({
      resource: TestItems,
      backend,
      delivery,
      emitForSource,
      request: { requestId: 'r1', args: { listId: 'l' }, subscribe: {} },
      authorize: () => {
        throw new SyncDomainError({ code: 'unauthorized', message: 'no' });
      },
    });
    expect(sent[0]?.payload.error).toMatchObject({ code: 'unauthorized' });

    sent.length = 0;
    await handleSyncRequest({
      resource: TestItems,
      backend,
      delivery,
      emitForSource,
      request: { requestId: 'r2', args: { listId: 'l' }, subscribe: {} },
      authorize: () => {},
    });
    const snapshot = sent[0]?.payload as unknown as AnyResponse;
    expect(snapshot.sync).toMatchObject({ mode: 'snapshot', reason: 'no_cursor', headSyncId: 2 });

    await backend.upsert({ listId: 'l' }, { id: 'b', label: 'b' });
    await backend.remove({ listId: 'l' }, 'a');
    const updates = sent.filter((entry) => entry.type === TestItems.updateType);
    expect(updates.map((entry) => entry.payload)).toEqual([
      expect.objectContaining({
        subscriptionId: snapshot.subscriptionId,
        prevSyncId: 2,
        syncId: 3,
        epoch: snapshot.sync!.epoch,
      }),
      expect.objectContaining({ prevSyncId: 3, syncId: 4, epoch: snapshot.sync!.epoch }),
    ]);
    await delivery.close();
    expect(delivery.owners()).toHaveLength(0);
  });

  test('a change during the initial read is reflected by the response head and not replayed', async () => {
    const sequencer = new SyncSequencer();
    let releaseRead!: () => void;
    let gated = false;
    const backend = createMemoryCollectionBackend({
      resource: TestItems,
      sequencer,
      read: async () => {
        if (!gated) {
          gated = true;
          await new Promise<void>((resolve) => {
            releaseRead = resolve;
          });
        }
        return { items: [{ id: 'a', label: 'a' }], meta: { total: 1 } };
      },
    });
    const delivery = createInMemorySyncDelivery();
    const { sent, emitForSource } = recorder();
    const pending = handleSyncRequest({
      resource: TestItems,
      backend,
      delivery,
      emitForSource,
      request: { requestId: 'r1', args: { listId: 'l' }, subscribe: {} },
      authorize: () => {},
    });
    await expect.poll(() => typeof releaseRead === 'function').toBe(true);
    // Queue a projection update behind the in-flight read, then let the read finish.
    const update = backend.upsert({ listId: 'l' }, { id: 'b', label: 'b' });
    releaseRead();
    await pending;
    await update;
    const response = sent[0]?.payload as unknown as AnyResponse;
    expect(response.sync).toMatchObject({ mode: 'snapshot', headSyncId: 2 });
    expect(response.snapshot).toEqual({
      items: [{ syncId: 1, value: { id: 'a', label: 'a' } }],
      meta: { total: 1 },
    });
    const updates = sent.filter((entry) => entry.type === TestItems.updateType);
    expect(updates.map((entry) => entry.payload)).toEqual([
      expect.objectContaining({
        prevSyncId: 2,
        syncId: 3,
        event: { upserts: [{ syncId: 3, value: { id: 'b', label: 'b' } }], removals: [] },
      }),
    ]);
    await delivery.close();
  });
});

const CounterTx = defineSyncTransaction<
  'test.counter',
  { id: string },
  { op: 'increment'; by: number }
>({ prefix: 'test.counter', key: ({ id }) => id });

const OtherCounterTx = defineSyncTransaction<
  'test.other.counter',
  { id: string },
  { op: 'increment'; by: number }
>({ prefix: 'test.other.counter', key: ({ id }) => id });

async function flush(): Promise<void> {
  for (let index = 0; index < 4; index += 1) await Promise.resolve();
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function generatedClientId(timestamp: number, token = 'token'): string {
  return `generated~${String(timestamp).padStart(13, '0')}~${token}`;
}

let nextTx = 1;
function tx(
  transactionId: number,
  intent: { op: 'increment'; by: number } = { op: 'increment', by: 1 },
): SyncTransactionRequest<{ id: string }, { op: 'increment'; by: number }> {
  return {
    requestId: `req-${nextTx++}`,
    clientId: 'client-1',
    transactionId,
    args: { id: 'c' },
    intent,
  };
}

function requestForClient(
  clientId: string,
  transactionId: number,
  requestId?: string,
): SyncTransactionRequest<{ id: string }, { op: 'increment'; by: number }> {
  return {
    ...tx(transactionId),
    clientId,
    ...(requestId !== undefined ? { requestId } : {}),
  };
}

describe('sync transaction lifecycle', () => {
  test('accepted transaction returns accepted with the committed sync id', async () => {
    let calls = 0;
    const handler = createSyncTransactionHandler({
      transaction: CounterTx,
      authorize: () => {},
      commit: (): SyncTransactionCommitResult => {
        calls += 1;
        return { status: 'accepted', syncId: 7 };
      },
    });
    const response = await handler.handle(tx(1));
    expect(calls).toBe(1);
    expect(response).toEqual({
      type: CounterTx.responseType,
      payload: { requestId: 'req-1', transactionId: 1, status: 'accepted', syncId: 7, error: null },
    });
  });

  test('duplicate transaction with the same intent replays without applying twice', async () => {
    let calls = 0;
    const handler = createSyncTransactionHandler({
      transaction: CounterTx,
      authorize: () => {},
      commit: () => {
        calls += 1;
        return { status: 'accepted', syncId: 3 };
      },
    });
    const firstRequest = tx(1, { op: 'increment', by: 2 });
    const first = await handler.handle(firstRequest);
    const replay = await handler.handle({
      ...tx(1, { by: 2, op: 'increment' }),
      requestId: 'retry',
    });
    expect(calls).toBe(1);
    expect(first.payload).toEqual({
      requestId: firstRequest.requestId,
      transactionId: 1,
      status: 'accepted',
      syncId: 3,
      error: null,
    });
    expect(replay.payload).toEqual({ ...first.payload, requestId: 'retry' });
  });

  test('a conflicting duplicate is rejected with conflict and does not apply', async () => {
    let calls = 0;
    const handler = createSyncTransactionHandler({
      transaction: CounterTx,
      authorize: () => {},
      commit: () => {
        calls += 1;
        return { status: 'accepted', syncId: 3 };
      },
    });
    await handler.handle(tx(1, { op: 'increment', by: 1 }));
    const conflict = await handler.handle(tx(1, { op: 'increment', by: 99 }));
    expect(calls).toBe(1);
    expect(conflict.payload).toMatchObject({
      status: 'rejected',
      syncId: null,
      error: { code: 'conflict', retryable: false, domainCode: 'sync.transaction_conflict' },
    });
  });

  test('domain rejection maps code, domain code, retryable and bounded details', async () => {
    const handler = createSyncTransactionHandler({
      transaction: CounterTx,
      authorize: () => {},
      commit: () => {
        throw new SyncDomainError({
          code: 'rejected',
          message: 'Counter is locked',
          domainCode: 'counter.locked',
          retryable: true,
          details: { id: 'c', extra: 'x'.repeat(5000) },
        });
      },
    });
    const rejected = await handler.handle(tx(1));
    expect(rejected.payload).toMatchObject({
      status: 'rejected',
      syncId: null,
      error: {
        code: 'rejected',
        message: 'Counter is locked',
        domainCode: 'counter.locked',
        retryable: true,
        details: { id: 'c' },
      },
    });
    const extra = (rejected.payload.error as SyncErrorEnvelope).details?.extra;
    expect(typeof extra).toBe('string');
    expect(String(extra).length).toBeLessThanOrEqual(256);
  });

  test('commit returning a rejection envelope is passed through', async () => {
    const handler = createSyncTransactionHandler({
      transaction: CounterTx,
      authorize: () => {},
      commit: () => ({
        status: 'rejected',
        error: toSyncErrorEnvelope(new SyncDomainError({ code: 'rejected', message: 'no' })),
      }),
    });
    const response = await handler.handle(tx(1));
    expect(response.payload).toMatchObject({
      status: 'rejected',
      syncId: null,
      error: { code: 'rejected' },
    });
  });

  test('authorization rejection is not cached and every delivery is authorized', async () => {
    let calls = 0;
    let authorizations = 0;
    let allow = false;
    const handler = createSyncTransactionHandler({
      transaction: CounterTx,
      authorize: () => {
        authorizations += 1;
        if (!allow) throw new SyncDomainError({ code: 'unauthorized', message: 'nope' });
      },
      commit: () => {
        calls += 1;
        return { status: 'accepted', syncId: 1 };
      },
    });
    const denied = await handler.handle(tx(1));
    expect(calls).toBe(0);
    expect(denied.payload).toMatchObject({ status: 'rejected', error: { code: 'unauthorized' } });
    allow = true;
    const accepted = await handler.handle({ ...tx(1), requestId: 'retry-1' });
    expect(calls).toBe(1);
    expect(accepted.payload).toMatchObject({ status: 'accepted', syncId: 1, error: null });
    allow = false;
    const replayDenied = await handler.handle({ ...tx(1), requestId: 'retry-2' });
    expect(replayDenied.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'unauthorized' },
    });
    allow = true;
    const replay = await handler.handle({ ...tx(1), requestId: 'retry-3' });
    expect(replay.payload).toMatchObject({
      requestId: 'retry-3',
      status: 'accepted',
      syncId: 1,
      error: null,
    });
    expect(calls).toBe(1);
    expect(authorizations).toBe(4);
  });

  test('invalid ids are rejected before authorize or commit', async () => {
    let calls = 0;
    const handler = createSyncTransactionHandler({
      transaction: CounterTx,
      authorize: () => {
        calls += 1;
      },
      commit: () => {
        calls += 1;
        return { status: 'accepted', syncId: 1 };
      },
    });
    const response = await handler.handle({ ...tx(1), transactionId: -1 });
    expect(calls).toBe(0);
    expect(response.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'invalid_request' },
    });
  });

  test('deeply nested transaction intents are rejected with structured too_large', async () => {
    const handler = createSyncTransactionHandler({
      transaction: CounterTx,
      authorize: () => {},
      commit: () => ({ status: 'accepted', syncId: 1 }),
    });
    let nested: Record<string, unknown> = { leaf: true };
    for (let index = 0; index < 40; index += 1) nested = { next: nested };
    const response = await handler.handle(
      tx(1, nested as unknown as { op: 'increment'; by: number }),
    );
    expect(response.payload).toMatchObject({
      status: 'rejected',
      syncId: null,
      error: { code: 'too_large', retryable: false },
    });
  });

  test('unexpected commit failures log and retain the unknown outcome as terminal', async () => {
    const errors: unknown[] = [];
    const boom = new Error('stack trace at /internal/secret');
    let applied = 0;
    let calls = 0;
    const handler = createSyncTransactionHandler({
      transaction: CounterTx,
      authorize: () => {},
      commit: () => {
        calls += 1;
        applied += 1;
        if (calls === 1) throw boom;
        return { status: 'accepted', syncId: 2 };
      },
      onError: (error) => errors.push(error),
    });
    const response = await handler.handle(tx(1));
    expect(errors).toEqual([boom]);
    expect(response.payload).toMatchObject({
      status: 'rejected',
      syncId: null,
      error: { code: 'internal', message: 'Internal error', retryable: false },
    });
    expect(JSON.stringify(response)).not.toContain('secret');
    const retry = await handler.handle({ ...tx(1), requestId: 'retry-internal' });
    expect(calls).toBe(1);
    expect(applied).toBe(1);
    expect(retry.payload).toMatchObject({
      requestId: 'retry-internal',
      status: 'rejected',
      syncId: null,
      error: { code: 'internal', message: 'Internal error', retryable: false },
    });
    const next = await handler.handle(tx(2));
    expect(calls).toBe(2);
    expect(next.payload).toMatchObject({ status: 'accepted', syncId: 2 });
  });

  test('completed outcomes are bounded and evicted identities reject instead of reapplying', async () => {
    let calls = 0;
    const handler = createSyncTransactionHandler({
      transaction: CounterTx,
      authorize: () => {},
      commit: () => {
        calls += 1;
        return { status: 'accepted', syncId: calls };
      },
      maxCompletedEntries: 2,
    });
    await handler.handle(tx(1));
    await handler.handle(tx(2));
    // Replaying tx1 refreshes it, so tx3 evicts tx2.
    await handler.handle({ ...tx(1), requestId: 'replay-1' });
    expect(calls).toBe(2);
    await handler.handle(tx(3));
    expect(calls).toBe(3);
    const expired = await handler.handle(tx(2));
    expect(calls).toBe(3);
    expect(expired.payload).toMatchObject({
      requestId: expect.any(String),
      transactionId: 2,
      status: 'rejected',
      syncId: null,
      error: { code: 'conflict', retryable: false, domainCode: 'sync.transaction_expired' },
    });
    const conflict = await handler.handle(tx(2, { op: 'increment', by: 99 }));
    expect(conflict.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'sync.transaction_conflict' },
    });
    await expect(handler.handle(tx(1))).resolves.toMatchObject({
      payload: { status: 'accepted', syncId: 1 },
    });
    await expect(handler.handle(tx(3))).resolves.toMatchObject({
      payload: { status: 'accepted', syncId: 3 },
    });
    expect(calls).toBe(3);
  });

  test('close clears the cache and rejects later transactions with unavailable', async () => {
    let calls = 0;
    const handler = createSyncTransactionHandler({
      transaction: CounterTx,
      authorize: () => {},
      commit: () => {
        calls += 1;
        return { status: 'accepted', syncId: calls };
      },
    });
    await handler.handle(tx(1));
    handler.close();
    expect(await handler.handle(tx(1))).toMatchObject({
      payload: { status: 'rejected', error: { code: 'unavailable' } },
    });
    expect(calls).toBe(1);
  });

  test('rejected commits release pending reservations for new identities', async () => {
    let calls = 0;
    const handler = createSyncTransactionHandler({
      transaction: CounterTx,
      authorize: () => {},
      maxPendingEntries: 1,
      commit: () => {
        calls += 1;
        if (calls === 1) {
          return {
            status: 'rejected',
            error: new SyncDomainError({ code: 'rejected', message: 'no' }),
          };
        }
        return { status: 'accepted', syncId: 2 };
      },
    });
    const rejected = await handler.handle(tx(1));
    expect(rejected.payload).toMatchObject({ status: 'rejected', error: { code: 'rejected' } });
    const accepted = await handler.handle(tx(2));
    expect(accepted.payload).toMatchObject({ status: 'accepted', syncId: 2 });
    expect(calls).toBe(2);
  });

  test('overlapping equivalent deliveries share one commit and keep their request ids', async () => {
    const gate = deferred<void>();
    let calls = 0;
    const handler = createSyncTransactionHandler({
      transaction: CounterTx,
      authorize: () => {},
      commit: async () => {
        calls += 1;
        await gate.promise;
        return { status: 'accepted', syncId: 9 };
      },
    });
    const first = handler.handle({
      ...tx(1),
      requestId: 'first-request',
      intent: { by: 1, op: 'increment' },
    });
    await flush();
    expect(calls).toBe(1);
    const second = handler.handle({
      ...tx(1, { op: 'increment', by: 1 }),
      requestId: 'second-request',
    });
    await flush();
    gate.resolve(undefined);
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(calls).toBe(1);
    expect(firstResult.payload).toEqual({
      requestId: 'first-request',
      transactionId: 1,
      status: 'accepted',
      syncId: 9,
      error: null,
    });
    expect(secondResult.payload).toEqual({
      requestId: 'second-request',
      transactionId: 1,
      status: 'accepted',
      syncId: 9,
      error: null,
    });
  });

  test('conflicting deliveries under a pending identity conflict without waiting or mutating', async () => {
    const coordinator = createSyncTransactionCoordinator();
    const gate = deferred<void>();
    let calls = 0;
    const options = {
      authorize: () => {},
      commit: async () => {
        calls += 1;
        await gate.promise;
        return { status: 'accepted' as const, syncId: 5 };
      },
    };
    const primary = coordinator.createHandler({ transaction: CounterTx, ...options });
    const alternate = coordinator.createHandler({ transaction: OtherCounterTx, ...options });
    const first = primary.handle(tx(1));
    await flush();
    expect(calls).toBe(1);

    const pendingVariants = await Promise.all([
      alternate.handle(tx(1)),
      primary.handle({ ...tx(1), args: { id: 'other' } }),
      primary.handle(tx(1, { op: 'increment', by: 2 })),
      primary.handle({ ...tx(1), baseSyncId: 3 }),
    ]);
    expect(calls).toBe(1);
    expect(pendingVariants[0]?.type).toBe(OtherCounterTx.responseType);
    for (const response of pendingVariants) {
      expect(response.payload).toMatchObject({
        status: 'rejected',
        syncId: null,
        error: { code: 'conflict', retryable: false },
      });
    }

    gate.resolve(undefined);
    expect((await first).payload).toMatchObject({ status: 'accepted', syncId: 5 });

    const completedVariants = await Promise.all([
      alternate.handle(tx(1)),
      primary.handle({ ...tx(1), args: { id: 'other' } }),
      primary.handle(tx(1, { op: 'increment', by: 2 })),
      primary.handle({ ...tx(1), baseSyncId: 0 }),
    ]);
    expect(calls).toBe(1);
    for (const response of completedVariants) {
      expect(response.payload).toMatchObject({
        status: 'rejected',
        syncId: null,
        error: { code: 'conflict', retryable: false },
      });
    }
    coordinator.close();
  });

  test('pending capacity refuses new identities without displacing active work', async () => {
    const gate = deferred<void>();
    let calls = 0;
    const handler = createSyncTransactionHandler({
      transaction: CounterTx,
      authorize: () => {},
      maxPendingEntries: 1,
      commit: async (request) => {
        calls += 1;
        if (request.transactionId === 1) await gate.promise;
        return { status: 'accepted', syncId: calls };
      },
    });
    const first = handler.handle(tx(1));
    await flush();
    const refused = await handler.handle(tx(2));
    expect(calls).toBe(1);
    expect(refused.payload).toMatchObject({
      status: 'rejected',
      syncId: null,
      error: {
        code: 'unavailable',
        retryable: true,
        domainCode: 'sync.transaction_pending_limit',
      },
    });
    gate.resolve(undefined);
    expect((await first).payload).toMatchObject({ status: 'accepted', syncId: 1 });
    expect((await handler.handle(tx(2))).payload).toMatchObject({
      status: 'accepted',
      syncId: 2,
    });
    expect(calls).toBe(2);
  });

  test('waiter capacity refuses extra equivalent deliveries without displacing pending work', async () => {
    const gate = deferred<void>();
    let calls = 0;
    const handler = createSyncTransactionHandler({
      transaction: CounterTx,
      authorize: () => {},
      maxWaitersPerTransaction: 2,
      commit: async () => {
        calls += 1;
        await gate.promise;
        return { status: 'accepted', syncId: 4 };
      },
    });
    const first = handler.handle(tx(1));
    await flush();
    const second = handler.handle(tx(1));
    await flush();
    const refused = await handler.handle(tx(1));
    expect(calls).toBe(1);
    expect(refused.payload).toMatchObject({
      status: 'rejected',
      syncId: null,
      error: {
        code: 'unavailable',
        retryable: true,
        domainCode: 'sync.transaction_waiter_limit',
      },
    });
    gate.resolve(undefined);
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult.payload).toMatchObject({ status: 'accepted', syncId: 4 });
    expect(secondResult.payload).toMatchObject({ status: 'accepted', syncId: 4 });
    expect(calls).toBe(1);
    expect((await handler.handle(tx(1))).payload).toMatchObject({
      status: 'accepted',
      syncId: 4,
    });
  });

  test('reordered transaction ids apply across routes without a high-water rejection', async () => {
    const coordinator = createSyncTransactionCoordinator({ maxExpiredEntries: 4 });
    let calls = 0;
    const commit = () => ({ status: 'accepted' as const, syncId: ++calls });
    const routeA = coordinator.createHandler({
      transaction: CounterTx,
      authorize: () => {},
      commit,
    });
    const routeB = coordinator.createHandler({
      transaction: OtherCounterTx,
      authorize: () => {},
      commit,
    });
    expect((await routeA.handle(tx(5))).payload).toMatchObject({
      transactionId: 5,
      status: 'accepted',
      syncId: 1,
    });
    expect((await routeB.handle(tx(2))).payload).toMatchObject({
      transactionId: 2,
      status: 'accepted',
      syncId: 2,
    });
    expect((await routeA.handle({ ...tx(5), requestId: 'high-replay' })).payload).toMatchObject({
      requestId: 'high-replay',
      transactionId: 5,
      status: 'accepted',
      syncId: 1,
    });
    expect((await routeB.handle({ ...tx(2), requestId: 'low-replay' })).payload).toMatchObject({
      requestId: 'low-replay',
      transactionId: 2,
      status: 'accepted',
      syncId: 2,
    });
    expect(calls).toBe(2);
    coordinator.close();
  });

  test('retireSession fences one client session while preserving others', async () => {
    const coordinator = createSyncTransactionCoordinator({
      maxCompletedEntries: 1,
      maxExpiredEntries: 4,
    });
    let calls = 0;
    const handler = coordinator.createHandler({
      transaction: CounterTx,
      authorize: () => {},
      commit: () => ({ status: 'accepted', syncId: ++calls }),
    });
    const clientATx1 = { ...tx(1), clientId: 'client-a' };
    const clientATx2 = { ...tx(2), clientId: 'client-a' };
    const clientBTx1 = { ...tx(1), clientId: 'client-b' };
    await handler.handle(clientATx1);
    await handler.handle(clientATx2);
    await handler.handle(clientBTx1);
    expect((await handler.handle(clientBTx1)).payload).toMatchObject({
      status: 'accepted',
      syncId: 3,
    });
    expect(calls).toBe(3);

    coordinator.retireSession('client-a');
    expect((await handler.handle(clientATx1)).payload).toMatchObject({
      status: 'rejected',
      syncId: null,
      error: { code: 'conflict', domainCode: 'sync.transaction_session_retired' },
    });
    expect(
      (await handler.handle({ ...clientATx2, requestId: 'retired-new' })).payload,
    ).toMatchObject({
      status: 'rejected',
      syncId: null,
      error: { code: 'conflict', domainCode: 'sync.transaction_session_retired' },
    });
    expect((await handler.handle(clientBTx1)).payload).toMatchObject({
      status: 'accepted',
      syncId: 3,
    });
    expect(calls).toBe(3);
    coordinator.close();
  });

  test('coordinator limits must be positive integers', () => {
    expect(() => createSyncTransactionCoordinator({ maxPendingEntries: 0 })).toThrow(RangeError);
    expect(() => createSyncTransactionCoordinator({ maxWaitersPerTransaction: -1 })).toThrow(
      RangeError,
    );
    expect(() => createSyncTransactionCoordinator({ maxCompletedEntries: 1.5 })).toThrow(
      RangeError,
    );
    expect(() => createSyncTransactionCoordinator({ maxExpiredEntries: Number.NaN })).toThrow(
      RangeError,
    );
    expect(() => createSyncTransactionCoordinator({ maxSessions: 0 })).toThrow(RangeError);
    expect(() => createSyncTransactionCoordinator({ maxRetiredSessions: 0 })).toThrow(RangeError);
    expect(() => createSyncTransactionCoordinator({ commitTimeoutMs: -1 })).toThrow(RangeError);
  });

  test('global retention budgets fence evictions without retiring sessions', async () => {
    const coordinator = createSyncTransactionCoordinator({
      maxCompletedEntries: 1,
      maxExpiredEntries: 2,
      maxSessions: 3,
      maxRetiredSessions: 3,
    });
    let calls = 0;
    const handler = coordinator.createHandler({
      transaction: CounterTx,
      authorize: () => {},
      commit: () => ({ status: 'accepted', syncId: ++calls }),
    });
    const requestFor = requestForClient;

    await handler.handle(requestFor('client-a', 10));
    await handler.handle(requestFor('client-a', 11));
    expect(calls).toBe(2);
    const evictedA = await handler.handle(requestFor('client-a', 10, 'replay-a10'));
    expect(evictedA.payload).toMatchObject({
      requestId: 'replay-a10',
      status: 'rejected',
      syncId: null,
      error: { code: 'conflict', domainCode: 'sync.transaction_expired' },
    });

    await handler.handle(requestFor('client-b', 20));
    await handler.handle(requestFor('client-b', 21));
    expect(calls).toBe(4);
    const fencedA10 = await handler.handle(requestFor('client-a', 10, 'fenced-a10'));
    expect(fencedA10.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'sync.transaction_expired' },
    });
    const fencedA11 = await handler.handle(requestFor('client-a', 11, 'fenced-a11'));
    expect(fencedA11.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'sync.transaction_expired' },
    });

    await handler.handle(requestFor('client-c', 30));
    await handler.handle(requestFor('client-c', 31));
    expect(calls).toBe(6);
    const fencedB = await handler.handle(requestFor('client-b', 21, 'fenced-b'));
    expect(fencedB.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'sync.transaction_expired' },
    });
    const evictedC = await handler.handle(requestFor('client-c', 30, 'replay-c30'));
    expect(evictedC.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'sync.transaction_expired' },
    });
    const currentC = await handler.handle(requestFor('client-c', 31, 'replay-c31'));
    expect(currentC.payload).toMatchObject({
      requestId: 'replay-c31',
      status: 'accepted',
      syncId: 6,
    });
    expect(calls).toBe(6);
    coordinator.close();
  });

  test('expired-budget pressure fences evidence instead of retiring bystander sessions', async () => {
    const coordinator = createSyncTransactionCoordinator({
      maxCompletedEntries: 1,
      maxExpiredEntries: 2,
      maxSessions: 3,
      maxRetiredSessions: 1,
    });
    let calls = 0;
    const handler = coordinator.createHandler({
      transaction: CounterTx,
      authorize: () => {},
      commit: () => ({ status: 'accepted', syncId: ++calls }),
    });
    const requestFor = requestForClient;

    await handler.handle(requestFor('bystander', 1));
    await handler.handle(requestFor('offender', 10));
    await handler.handle(requestFor('offender', 11));
    await handler.handle(requestFor('offender', 12));
    expect(calls).toBe(4);
    const replayBystander = await handler.handle(requestFor('bystander', 1, 'replay-bystander'));
    expect(replayBystander.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'sync.transaction_expired' },
    });
    expect(calls).toBe(4);
    const nextBystander = await handler.handle(requestFor('bystander', 2, 'next-bystander'));
    expect(nextBystander.payload).toMatchObject({
      requestId: 'next-bystander',
      status: 'accepted',
      syncId: 5,
    });
    expect(calls).toBe(5);
    coordinator.retireSession('bystander');
    const lateBystander = await handler.handle(requestFor('bystander', 2, 'late-bystander'));
    expect(lateBystander.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'sync.transaction_session_retired' },
    });
    expect(calls).toBe(5);
    coordinator.close();
  });

  test('reordered ids inside the window apply without contiguous numbering', async () => {
    const coordinator = createSyncTransactionCoordinator({ maxExpiredEntries: 4 });
    let calls = 0;
    const handler = coordinator.createHandler({
      transaction: CounterTx,
      authorize: () => {},
      commit: () => ({ status: 'accepted', syncId: ++calls }),
    });
    const requestFor = (transactionId: number) => ({ ...tx(transactionId), clientId: 'client-d' });
    await handler.handle(requestFor(10));
    expect((await handler.handle(requestFor(7))).payload).toMatchObject({
      transactionId: 7,
      status: 'accepted',
      syncId: 2,
    });
    await handler.handle(requestFor(14));
    expect(calls).toBe(3);
    expect((await handler.handle(requestFor(11))).payload).toMatchObject({
      transactionId: 11,
      status: 'accepted',
      syncId: 4,
    });
    expect((await handler.handle(requestFor(9))).payload).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'sync.transaction_expired' },
    });
    expect(calls).toBe(4);
    coordinator.close();
  });

  test('session saturation fails closed until explicit retirement frees a slot', async () => {
    const coordinator = createSyncTransactionCoordinator({
      maxSessions: 1,
      maxRetiredSessions: 1,
    });
    let calls = 0;
    const handler = coordinator.createHandler({
      transaction: CounterTx,
      authorize: () => {},
      commit: () => ({ status: 'accepted', syncId: ++calls }),
    });
    await handler.handle({ ...tx(1), clientId: 'client-a' });
    const refusedB = await handler.handle({ ...tx(1), clientId: 'client-b' });
    expect(refusedB.payload).toMatchObject({
      status: 'rejected',
      syncId: null,
      error: {
        code: 'unavailable',
        retryable: false,
        domainCode: 'sync.transaction_session_limit',
      },
    });
    expect(calls).toBe(1);
    expect(
      (await handler.handle({ ...tx(1), clientId: 'client-a', requestId: 'a-replay' })).payload,
    ).toMatchObject({ requestId: 'a-replay', status: 'accepted', syncId: 1 });

    coordinator.retireSession('client-a');
    const lateA = await handler.handle({ ...tx(1), clientId: 'client-a', requestId: 'late-a' });
    expect(lateA.payload).toMatchObject({
      status: 'rejected',
      syncId: null,
      error: { code: 'conflict', domainCode: 'sync.transaction_session_retired' },
    });
    expect(calls).toBe(1);

    const admittedB = await handler.handle({ ...tx(1), clientId: 'client-b' });
    expect(admittedB.payload).toMatchObject({ status: 'accepted', syncId: 2 });
    expect(calls).toBe(2);
    expect(() => coordinator.retireSession('client-b')).toThrow(SyncDomainError);
    expect(
      (await handler.handle({ ...tx(1), clientId: 'client-b', requestId: 'b-replay' })).payload,
    ).toMatchObject({ requestId: 'b-replay', status: 'accepted', syncId: 2 });
    const refusedC = await handler.handle({ ...tx(1), clientId: 'session-c' });
    expect(refusedC.payload).toMatchObject({
      status: 'rejected',
      syncId: null,
      error: {
        code: 'unavailable',
        retryable: false,
        domainCode: 'sync.transaction_session_limit',
      },
    });
    expect(calls).toBe(2);
    coordinator.close();
  });

  test('idle and pending active sessions are never implicitly retired', async () => {
    const gate = deferred<void>();
    let calls = 0;
    const coordinator = createSyncTransactionCoordinator({
      maxSessions: 1,
      maxRetiredSessions: 2,
    });
    const handler = coordinator.createHandler({
      transaction: CounterTx,
      authorize: () => {},
      commit: async () => {
        calls += 1;
        await gate.promise;
        return { status: 'accepted', syncId: calls };
      },
    });
    const first = handler.handle({ ...tx(1), clientId: 'client-a' });
    await flush();
    expect(calls).toBe(1);
    const refusedB = await handler.handle({ ...tx(1), clientId: 'client-b' });
    expect(refusedB.payload).toMatchObject({
      status: 'rejected',
      error: {
        code: 'unavailable',
        retryable: false,
        domainCode: 'sync.transaction_session_limit',
      },
    });
    expect(calls).toBe(1);
    gate.resolve(undefined);
    expect((await first).payload).toMatchObject({ status: 'accepted', syncId: 1 });

    const refusedAgain = await handler.handle({ ...tx(1), clientId: 'client-b' });
    expect(refusedAgain.payload).toMatchObject({
      status: 'rejected',
      error: {
        code: 'unavailable',
        retryable: false,
        domainCode: 'sync.transaction_session_limit',
      },
    });
    expect(
      (await handler.handle({ ...tx(1), clientId: 'client-a', requestId: 'a-replay' })).payload,
    ).toMatchObject({ requestId: 'a-replay', status: 'accepted', syncId: 1 });
    expect(calls).toBe(1);

    coordinator.retireSession('client-a');
    expect(
      (await handler.handle({ ...tx(1), clientId: 'client-a', requestId: 'late-a' })).payload,
    ).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'sync.transaction_session_retired' },
    });
    const admittedB = await handler.handle({ ...tx(1), clientId: 'client-b' });
    expect(admittedB.payload).toMatchObject({ status: 'accepted', syncId: 2 });
    expect(calls).toBe(2);
    coordinator.close();
  });

  test('clock-skewed opaque session ids do not advance a retirement watermark', async () => {
    const coordinator = createSyncTransactionCoordinator({
      maxSessions: 2,
      maxRetiredSessions: 2,
    });
    let calls = 0;
    const handler = coordinator.createHandler({
      transaction: CounterTx,
      authorize: () => {},
      commit: () => ({ status: 'accepted', syncId: ++calls }),
    });
    const future = generatedClientId(9999999999999, 'future');
    const normal = generatedClientId(1700000000000, 'normal');
    await handler.handle({ ...tx(1), clientId: future, requestId: 'future-open' });
    await handler.handle({ ...tx(1), clientId: normal, requestId: 'normal-open' });
    expect(calls).toBe(2);

    coordinator.retireSession(future);
    expect(
      (await handler.handle({ ...tx(1), clientId: normal, requestId: 'normal-replay' })).payload,
    ).toMatchObject({ requestId: 'normal-replay', status: 'accepted', syncId: 2 });
    const lateFuture = await handler.handle({
      ...tx(1),
      clientId: future,
      requestId: 'future-late',
    });
    expect(lateFuture.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'sync.transaction_session_retired' },
    });

    const sameTimestamp = generatedClientId(1700000000000, 'other');
    const acceptedSame = await handler.handle({
      ...tx(1),
      clientId: sameTimestamp,
      requestId: 'same-open',
    });
    expect(acceptedSame.payload).toMatchObject({
      requestId: 'same-open',
      status: 'accepted',
      syncId: 3,
    });
    const earlier = generatedClientId(1, 'earlier');
    const refusedEarlier = await handler.handle({
      ...tx(1),
      clientId: earlier,
      requestId: 'earlier-refused',
    });
    expect(refusedEarlier.payload).toMatchObject({
      status: 'rejected',
      syncId: null,
      error: {
        code: 'unavailable',
        retryable: false,
        domainCode: 'sync.transaction_session_limit',
      },
    });
    coordinator.retireSession(normal);
    const acceptedEarlier = await handler.handle({
      ...tx(1),
      clientId: earlier,
      requestId: 'earlier-open',
    });
    expect(acceptedEarlier.payload).toMatchObject({
      requestId: 'earlier-open',
      status: 'accepted',
      syncId: 4,
    });
    expect(calls).toBe(4);
    coordinator.close();
  });

  test('retiring a session during an in-flight commit does not resurrect it', async () => {
    const coordinator = createSyncTransactionCoordinator();
    const gate = deferred<void>();
    let calls = 0;
    const handler = coordinator.createHandler({
      transaction: CounterTx,
      authorize: () => {},
      commit: async () => {
        calls += 1;
        await gate.promise;
        return { status: 'accepted', syncId: 8 };
      },
    });
    const request = { ...tx(1), clientId: 'client-a' };
    const first = handler.handle(request);
    await flush();
    expect(calls).toBe(1);
    coordinator.retireSession('client-a');
    gate.resolve(undefined);
    expect((await first).payload).toMatchObject({ status: 'accepted', syncId: 8 });
    expect((await handler.handle({ ...request, requestId: 'after-retire' })).payload).toMatchObject(
      {
        status: 'rejected',
        error: { code: 'conflict', domainCode: 'sync.transaction_session_retired' },
      },
    );
    expect(
      (await handler.handle({ ...request, transactionId: 2, requestId: 'next' })).payload,
    ).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'sync.transaction_session_retired' },
    });
    expect(calls).toBe(1);
    coordinator.close();
  });

  test('reentrant equivalent delivery during commit rejects instead of deadlocking', async () => {
    let calls = 0;
    let nestedStatus: string | undefined;
    let nestedCode: string | undefined;
    const handler = createSyncTransactionHandler({
      transaction: CounterTx,
      authorize: () => {},
      commit: async (request) => {
        calls += 1;
        const nested = await handler.handle({ ...request, requestId: 'nested-request' });
        nestedStatus = nested.payload.status;
        nestedCode = nested.payload.error?.code;
        return { status: 'accepted', syncId: 5 };
      },
    });
    const outer = await handler.handle({ ...tx(1), requestId: 'outer-request' });
    expect(calls).toBe(1);
    expect(nestedStatus).toBe('rejected');
    expect(nestedCode).toBe('conflict');
    expect(outer.payload).toMatchObject({
      requestId: 'outer-request',
      status: 'accepted',
      syncId: 5,
    });
  });

  test('throwing error reporters do not strand pending waiters', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    let calls = 0;
    const handler = createSyncTransactionHandler({
      transaction: CounterTx,
      authorize: () => {},
      commit: () => {
        calls += 1;
        throw new Error('boom');
      },
      onError: () => {
        throw new Error('reporter boom');
      },
    });
    try {
      const first = await handler.handle(tx(1));
      expect(calls).toBe(1);
      expect(first.payload).toMatchObject({
        status: 'rejected',
        error: { code: 'internal' },
      });
      const retry = await handler.handle({ ...tx(1), requestId: 'retry-reporter' });
      expect(calls).toBe(1);
      expect(retry.payload).toMatchObject({
        requestId: 'retry-reporter',
        status: 'rejected',
        error: { code: 'internal' },
      });
      const next = await handler.handle(tx(2));
      expect(calls).toBe(2);
      expect(next.payload).toMatchObject({ status: 'rejected', error: { code: 'internal' } });
    } finally {
      consoleError.mockRestore();
    }
  });

  test('close settles waiting deliveries with unavailable without re-executing', async () => {
    const gate = deferred<void>();
    let calls = 0;
    const handler = createSyncTransactionHandler({
      transaction: CounterTx,
      authorize: () => {},
      commit: async () => {
        calls += 1;
        await gate.promise;
        return { status: 'accepted', syncId: 1 };
      },
    });
    const first = handler.handle(tx(1));
    await flush();
    const second = handler.handle(tx(1));
    await flush();
    handler.close();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(calls).toBe(1);
    expect(firstResult.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'unavailable' },
    });
    expect(secondResult.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'unavailable' },
    });
    gate.resolve(undefined);
    await flush();
    expect((await handler.handle(tx(2))).payload).toMatchObject({
      status: 'rejected',
      error: { code: 'unavailable' },
    });
    expect(calls).toBe(1);
  });

  test('hung commits time out waiters without releasing the reservation', async () => {
    vi.useFakeTimers();
    try {
      const gate = deferred<void>();
      let calls = 0;
      const handler = createSyncTransactionHandler({
        transaction: CounterTx,
        authorize: () => {},
        commitTimeoutMs: 1000,
        commit: async () => {
          calls += 1;
          await gate.promise;
          return { status: 'accepted', syncId: 6 };
        },
      });
      const pending = handler.handle(tx(1));
      await flush();
      await vi.advanceTimersByTimeAsync(1000);
      const timedOut = await pending;
      expect(timedOut.payload).toMatchObject({
        status: 'rejected',
        syncId: null,
        error: { code: 'timeout', retryable: true, domainCode: 'sync.transaction_timeout' },
      });
      expect(calls).toBe(1);
      const retry = await handler.handle({ ...tx(1), requestId: 'retry-timeout' });
      expect(retry.payload).toMatchObject({
        requestId: 'retry-timeout',
        status: 'rejected',
        error: { code: 'timeout' },
      });
      expect(calls).toBe(1);
      gate.resolve(undefined);
      await flush();
      const replay = await handler.handle({ ...tx(1), requestId: 'after-resolution' });
      expect(replay.payload).toMatchObject({
        requestId: 'after-resolution',
        status: 'accepted',
        syncId: 6,
      });
      expect(calls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test('untrusted envelopes, invalid sync ids and invalid echo fields are bounded', async () => {
    const oversized = {
      code: 'rejected',
      message: 'm'.repeat(5000),
      retryable: false,
      domainCode: 'd'.repeat(500),
      details: Object.fromEntries(
        Array.from({ length: 30 }, (_value, index) => [`k${index}`, 'v'.repeat(1000)]),
      ),
    } as SyncErrorEnvelope;
    const deniedHandler = createSyncTransactionHandler({
      transaction: CounterTx,
      authorize: () => oversized,
      commit: () => ({ status: 'accepted', syncId: 1 }),
    });
    const denied = await deniedHandler.handle(tx(1));
    expect(denied.payload).toMatchObject({ status: 'rejected', error: { code: 'rejected' } });
    const deniedError = denied.payload.error;
    if (!deniedError) throw new Error('Expected bounded rejection envelope');
    expect(deniedError.message.length).toBeLessThanOrEqual(1024);
    expect((deniedError.domainCode ?? '').length).toBeLessThanOrEqual(128);
    expect(Object.keys(deniedError.details ?? {}).length).toBeLessThanOrEqual(16);
    for (const value of Object.values(deniedError.details ?? {})) {
      if (typeof value === 'string') expect(value.length).toBeLessThanOrEqual(256);
    }

    const invalidEnvelopeHandler = createSyncTransactionHandler({
      transaction: CounterTx,
      authorize: () =>
        ({ code: 'bogus', message: 'x', retryable: true }) as unknown as SyncErrorEnvelope,
      commit: () => ({ status: 'accepted', syncId: 1 }),
    });
    expect((await invalidEnvelopeHandler.handle(tx(1))).payload).toMatchObject({
      status: 'rejected',
      error: { code: 'internal' },
    });

    let badSyncCalls = 0;
    const badSyncHandler = createSyncTransactionHandler({
      transaction: CounterTx,
      authorize: () => {},
      commit: () => {
        badSyncCalls += 1;
        return { status: 'accepted', syncId: -1 };
      },
      onError: () => {},
    });
    const badSync = await badSyncHandler.handle(tx(1));
    expect(badSync.payload).toMatchObject({
      status: 'rejected',
      syncId: null,
      error: { code: 'internal' },
    });
    const badSyncRetry = await badSyncHandler.handle({ ...tx(1), requestId: 'retry-bad-sync' });
    expect(badSyncRetry.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'internal' },
    });
    expect(badSyncCalls).toBe(1);

    const echoHandler = createSyncTransactionHandler({
      transaction: CounterTx,
      authorize: () => {},
      commit: () => ({ status: 'accepted', syncId: 1 }),
    });
    const invalid = await echoHandler.handle({
      ...tx(1),
      requestId: 'r'.repeat(200),
      transactionId: -1,
    });
    expect(invalid.payload).toMatchObject({
      requestId: '',
      transactionId: 0,
      status: 'rejected',
      error: { code: 'invalid_request' },
    });
  });
});
