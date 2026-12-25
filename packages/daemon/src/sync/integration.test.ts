/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { describe, expect, test } from 'vitest';
import type {
  SyncResponsePayload,
  SyncTransactionRequest,
} from '@ophinion/protocol/sync/descriptor';
import { defineSyncTransaction } from '@ophinion/protocol/sync/transaction';
import { createInMemorySyncDelivery } from './delivery.js';
import { SyncDomainError } from './errors.js';
import { handleSyncRequest } from './handler.js';
import { createMemoryCollectionBackend } from './memory-collection.js';
import { SyncSequencer } from './sequencer.js';
import {
  TestItems,
  type AnyResponse,
  type ItemsDelta,
  type ItemsSnapshot,
} from './test-fixtures.js';
import {
  createSyncTransactionCoordinator,
  createSyncTransactionHandler,
} from './transaction-handler.js';

type ItemsIntent =
  { type: 'rename'; id: string; label: string } | { type: 'add'; id: string; label: string };

const TestItemsTransaction = defineSyncTransaction<'test.items', { listId: string }, ItemsIntent>({
  prefix: 'test.items',
  key: ({ listId }) => listId,
});

const OtherItemsTransaction = defineSyncTransaction<
  'test.items.other',
  { listId: string },
  ItemsIntent
>({ prefix: 'test.items.other', key: ({ listId }) => listId });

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

describe('daemon sync integration', () => {
  test('collection backend, request handler, delivery and transaction handler share one sync id stream', async () => {
    const sequencer = new SyncSequencer();
    const items = new Map<string, { id: string; label: string }>([['a', { id: 'a', label: 'A' }]]);
    const backend = createMemoryCollectionBackend({
      resource: TestItems,
      sequencer,
      read: async () => ({
        items: [...items.values()].map((item) => ({ ...item })),
        meta: { total: items.size },
      }),
    });
    const delivery = createInMemorySyncDelivery();
    const sent: Array<{ type: string; payload: object; source?: object }> = [];
    const source = { name: 'socket-1' };
    const emitForSource = (message: { type: string; payload: object }, from?: object): void => {
      sent.push({ ...message, source: from });
    };

    await handleSyncRequest({
      resource: TestItems,
      backend,
      delivery,
      emitForSource,
      request: { requestId: 'read-1', args: { listId: 'main' }, subscribe: {} },
      sourceSocket: source,
      authorize: () => {},
    });
    const initial = sent[0]?.payload as SyncResponsePayload<ItemsSnapshot, ItemsDelta>;
    expect(initial.error).toBeNull();
    expect(initial.sync).toMatchObject({ mode: 'snapshot', reason: 'no_cursor', headSyncId: 2 });

    const transactions = createSyncTransactionHandler<
      { listId: string },
      { type: 'rename'; id: string; label: string } | { type: 'add'; id: string; label: string }
    >({
      transaction: TestItemsTransaction,
      authorize: () => {},
      commit: async (request) => {
        if (request.intent.type === 'rename') {
          const current = items.get(request.intent.id);
          if (!current) {
            throw new SyncDomainError({
              code: 'not_found',
              message: 'Item not found',
              domainCode: 'items.not_found',
            });
          }
          const next = { ...current, label: request.intent.label };
          items.set(next.id, next);
          await backend.upsert(request.args, next);
        } else {
          const next = { id: request.intent.id, label: request.intent.label };
          items.set(next.id, next);
          await backend.upsert(request.args, next);
        }
        // The projection update consumed the global sync id that the ack reports.
        return { status: 'accepted', syncId: sequencer.current() };
      },
    });

    const accepted = await transactions.handle({
      requestId: 'tx-1',
      clientId: 'client-1',
      transactionId: 1,
      args: { listId: 'main' },
      intent: { type: 'rename', id: 'a', label: 'A2' },
    });
    expect(accepted.payload).toMatchObject({ status: 'accepted', syncId: 3, error: null });

    const updates = sent.filter((entry) => entry.type === TestItems.updateType);
    expect(updates).toHaveLength(1);
    expect(updates[0]?.payload).toMatchObject({
      subscriptionId: initial.subscriptionId,
      prevSyncId: initial.sync!.headSyncId,
      syncId: 3,
      event: {
        upserts: [{ syncId: 3, value: { id: 'a', label: 'A2' } }],
        removals: [],
      },
    });

    const rejected = await transactions.handle({
      requestId: 'tx-2',
      clientId: 'client-1',
      transactionId: 2,
      args: { listId: 'main' },
      intent: { type: 'rename', id: 'missing', label: 'X' },
    });
    expect(rejected.payload).toMatchObject({
      status: 'rejected',
      syncId: null,
      error: { code: 'not_found', domainCode: 'items.not_found' },
    });

    // Duplicate accepted request replays the original acknowledgement.
    const duplicate = await transactions.handle({
      requestId: 'tx-1-retry',
      clientId: 'client-1',
      transactionId: 1,
      args: { listId: 'main' },
      intent: { label: 'A2', id: 'a', type: 'rename' },
    });
    expect(duplicate.payload).toEqual({ ...accepted.payload, requestId: 'tx-1-retry' });

    // Conflicting reuse is rejected without touching state.
    const conflict = await transactions.handle({
      requestId: 'tx-1-conflict',
      clientId: 'client-1',
      transactionId: 1,
      args: { listId: 'main' },
      intent: { type: 'rename', id: 'a', label: 'Other' },
    });
    expect(conflict.payload).toMatchObject({ status: 'rejected', error: { code: 'conflict' } });

    // Catch-up after reconnect returns the delta from the old cursor.
    await handleSyncRequest({
      resource: TestItems,
      backend,
      delivery,
      emitForSource,
      request: {
        requestId: 'read-2',
        args: { listId: 'main' },
        sync: { epoch: initial.sync!.epoch, afterSyncId: initial.sync!.headSyncId },
      },
      sourceSocket: source,
      authorize: () => {},
    });
    const catchUp = sent.find(
      (entry) =>
        entry.type === TestItems.responseType &&
        (entry.payload as AnyResponse).requestId === 'read-2',
    )?.payload as AnyResponse;
    expect(catchUp.sync).toMatchObject({ mode: 'changes', headSyncId: 3 });
    expect(catchUp.delta).toEqual({
      upserts: [{ syncId: 3, value: { id: 'a', label: 'A2' } }],
      removals: [],
    });

    transactions.close();
    await delivery.close();
    expect(delivery.owners()).toHaveLength(0);
    backend.close();
  });

  test('coordinator shares overlapping retries across routes and rejects conflicting or expired ids', async () => {
    const sequencer = new SyncSequencer();
    const items = new Map<string, { id: string; label: string }>([['a', { id: 'a', label: 'A' }]]);
    const backend = createMemoryCollectionBackend({
      resource: TestItems,
      sequencer,
      read: async () => ({
        items: [...items.values()].map((item) => ({ ...item })),
        meta: { total: items.size },
      }),
    });
    const initial = await backend.read({ listId: 'main' }, undefined);
    expect(initial.mode).toBe('snapshot');
    const coordinator = createSyncTransactionCoordinator({
      maxPendingEntries: 2,
      maxWaitersPerTransaction: 2,
      maxCompletedEntries: 2,
      maxExpiredEntries: 4,
    });
    const gate = deferred<void>();
    let commits = 0;
    const commit = async (request: SyncTransactionRequest<{ listId: string }, ItemsIntent>) => {
      commits += 1;
      await gate.promise;
      if (request.intent.type === 'add') {
        const next = { id: request.intent.id, label: request.intent.label };
        items.set(next.id, next);
        await backend.upsert(request.args, next);
      }
      return { status: 'accepted' as const, syncId: sequencer.current() };
    };
    const primary = coordinator.createHandler({
      transaction: TestItemsTransaction,
      authorize: () => {},
      commit,
    });
    const alternate = coordinator.createHandler({
      transaction: OtherItemsTransaction,
      authorize: () => {},
      commit,
    });

    const first = primary.handle({
      requestId: 'overlap-1',
      clientId: 'client-1',
      transactionId: 7,
      args: { listId: 'main' },
      intent: { type: 'add', id: 'b', label: 'B' },
    });
    await flush();
    expect(commits).toBe(1);
    const second = primary.handle({
      requestId: 'overlap-2',
      clientId: 'client-1',
      transactionId: 7,
      args: { listId: 'main' },
      intent: { label: 'B', id: 'b', type: 'add' },
    });
    const conflictingRoute = await alternate.handle({
      requestId: 'route-conflict',
      clientId: 'client-1',
      transactionId: 7,
      args: { listId: 'main' },
      intent: { type: 'add', id: 'b', label: 'B' },
    });
    expect(conflictingRoute.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'sync.transaction_conflict' },
    });
    gate.resolve(undefined);
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(commits).toBe(1);
    expect(firstResult.payload).toMatchObject({
      requestId: 'overlap-1',
      transactionId: 7,
      status: 'accepted',
      syncId: 3,
    });
    expect(secondResult.payload).toMatchObject({
      requestId: 'overlap-2',
      transactionId: 7,
      status: 'accepted',
      syncId: 3,
    });
    const snapshot = await backend.read({ listId: 'main' }, undefined);
    expect(snapshot.mode).toBe('snapshot');
    if (snapshot.mode === 'snapshot') {
      expect(snapshot.snapshot.items.map((item) => item.value.id)).toEqual(['a', 'b']);
    }

    const next = await primary.handle({
      requestId: 'next-1',
      clientId: 'client-1',
      transactionId: 8,
      args: { listId: 'main' },
      intent: { type: 'add', id: 'c', label: 'C' },
    });
    expect(next.payload).toMatchObject({ status: 'accepted', syncId: 4 });
    const third = await primary.handle({
      requestId: 'next-2',
      clientId: 'client-1',
      transactionId: 9,
      args: { listId: 'main' },
      intent: { type: 'add', id: 'd', label: 'D' },
    });
    expect(third.payload).toMatchObject({ status: 'accepted', syncId: 5 });
    const expired = await primary.handle({
      requestId: 'expired-7',
      clientId: 'client-1',
      transactionId: 7,
      args: { listId: 'main' },
      intent: { type: 'add', id: 'b', label: 'B' },
    });
    expect(expired.payload).toMatchObject({
      requestId: 'expired-7',
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'sync.transaction_expired' },
    });
    expect(commits).toBe(3);
    expect(items.size).toBe(4);

    coordinator.close();
    backend.close();
  });

  test('delivery tracks owner lifetime, allow revocation and per-source routing', async () => {
    const sourceA = {};
    const sourceB = {};
    const received: Array<{ payload: object; source: object | undefined }> = [];
    const direct = createInMemorySyncDelivery({
      route: (message, from) => received.push({ payload: message.payload, source: from }),
    });
    let allowed = true;
    let stops = 0;
    const owner = direct.begin(
      'family',
      'prefix',
      undefined,
      () => {
        stops += 1;
      },
      { allow: () => allowed },
      sourceA,
    );
    direct.emitForSource({ type: 'direct', payload: { n: 1 } }, sourceB);
    owner.emit({ type: 'live', payload: { n: 2 } });
    allowed = false;
    owner.emit({ type: 'live', payload: { n: 3 } });
    await direct.releaseDisallowed();
    expect(stops).toBe(1);
    expect(owner.signal.aborted).toBe(true);
    expect(received).toEqual([{ payload: { n: 2 }, source: sourceA }]);
    expect(direct.owners()).toHaveLength(0);
    expect(() => direct.begin('f', 'p', 'client-chosen', () => {})).toThrow();
  });
});
