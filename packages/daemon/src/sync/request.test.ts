/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { describe, expect, test } from 'vitest';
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
  createSyncTransactionHandler,
  handleSyncTransaction,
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

describe('handleSyncTransaction', () => {
  test('accepted transaction returns accepted with the committed sync id', async () => {
    let calls = 0;
    const response = await handleSyncTransaction({
      transaction: CounterTx,
      request: tx(1),
      authorize: () => {},
      commit: (): SyncTransactionCommitResult => {
        calls += 1;
        return { status: 'accepted', syncId: 7 };
      },
    });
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
    const response = await handleSyncTransaction({
      transaction: CounterTx,
      request: tx(1),
      authorize: () => {},
      commit: () => ({
        status: 'rejected',
        error: toSyncErrorEnvelope(new SyncDomainError({ code: 'rejected', message: 'no' })),
      }),
    });
    expect(response.payload).toMatchObject({
      status: 'rejected',
      syncId: null,
      error: { code: 'rejected' },
    });
  });

  test('authorization rejection is a rejected envelope and does not call commit', async () => {
    let calls = 0;
    const response = await handleSyncTransaction({
      transaction: CounterTx,
      request: tx(1),
      authorize: () => {
        throw new SyncDomainError({ code: 'unauthorized', message: 'nope' });
      },
      commit: () => {
        calls += 1;
        return { status: 'accepted', syncId: 1 };
      },
    });
    expect(calls).toBe(0);
    expect(response.payload).toMatchObject({ status: 'rejected', error: { code: 'unauthorized' } });
  });

  test('invalid ids are rejected before authorize or commit', async () => {
    let calls = 0;
    const response = await handleSyncTransaction({
      transaction: CounterTx,
      request: { ...tx(1), transactionId: -1 },
      authorize: () => {
        calls += 1;
      },
      commit: () => {
        calls += 1;
        return { status: 'accepted', syncId: 1 };
      },
    });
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

  test('unexpected commit failures log and return generic internal without details', async () => {
    const errors: unknown[] = [];
    const boom = new Error('stack trace at /internal/secret');
    const handler = createSyncTransactionHandler({
      transaction: CounterTx,
      authorize: () => {},
      commit: () => {
        throw boom;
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
    // An internal failure is not cached: the same id can be retried.
    await expect(
      createSyncTransactionHandler({
        transaction: CounterTx,
        authorize: () => {},
        commit: () => ({ status: 'accepted', syncId: 2 }),
      }).handle(tx(1)),
    ).resolves.toMatchObject({ payload: { status: 'accepted' } });
    expect(await handler.handle(tx(1))).toMatchObject({ payload: { error: { code: 'internal' } } });
  });

  test('idempotency cache is bounded, evicting the least recently used entry', async () => {
    let calls = 0;
    const handler = createSyncTransactionHandler({
      transaction: CounterTx,
      authorize: () => {},
      commit: () => {
        calls += 1;
        return { status: 'accepted', syncId: calls };
      },
      maxIdempotencyEntries: 2,
    });
    await handler.handle(tx(1));
    await handler.handle(tx(2));
    await handler.handle(tx(1));
    await handler.handle(tx(3));
    await handler.handle(tx(2));
    expect(calls).toBe(4);
    await handler.handle(tx(3));
    expect(calls).toBe(4);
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
});
