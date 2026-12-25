import { describe, expect, test, vi } from 'vitest';
import type { SyncTransactionRequest } from '@ophinion/protocol/sync/descriptor';
import {
  createSyncTransactionCoordinator,
  SyncDomainError,
  transactionBindingFingerprint,
  type SyncTransactionCommitContext,
  type SyncTransactionCommitResult,
  type SyncTransactionReplayQuery,
  type SyncTransactionReplayResult,
} from './index.js';

const ROUTE = 'test.transaction.response';

function request(
  transactionId: number,
  intent: unknown = { kind: 'set', value: 'a' },
): SyncTransactionRequest<Record<string, never>, unknown> {
  return {
    requestId: `req-${transactionId}`,
    clientId: 'client',
    transactionId,
    args: {},
    intent,
  };
}

function accepted(syncId: number): SyncTransactionCommitResult {
  return { status: 'accepted', syncId };
}

function rejected(domainCode: string): SyncTransactionCommitResult {
  return {
    status: 'rejected',
    error: new SyncDomainError({ code: 'conflict', message: domainCode, domainCode }),
  };
}

describe('transaction binding fingerprint', () => {
  test('is stable across key order and changes with route, base, args or intent', () => {
    const base = {
      route: 'learning.graph.transaction.response',
      args: { a: 1, b: 2 },
      intent: { x: 1 },
    };
    const first = transactionBindingFingerprint(base);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(transactionBindingFingerprint({ ...base, args: { b: 2, a: 1 } })).toBe(first);
    expect(transactionBindingFingerprint({ ...base, baseSyncId: null })).toBe(first);
    expect(transactionBindingFingerprint({ ...base, baseSyncId: 0 })).not.toBe(first);
    expect(transactionBindingFingerprint({ ...base, route: 'other' })).not.toBe(first);
    expect(transactionBindingFingerprint({ ...base, intent: { x: 2 } })).not.toBe(first);
  });
});

describe('durable transaction receipts', () => {
  test('passes canonical binding and full identity to commit', async () => {
    const coordinator = createSyncTransactionCoordinator();
    const contexts: SyncTransactionCommitContext[] = [];
    const commit = vi.fn((...args: unknown[]): Promise<SyncTransactionCommitResult> => {
      contexts.push(args[1] as SyncTransactionCommitContext);
      return Promise.resolve(accepted(7));
    });
    const handler = coordinator.createHandler({
      transaction: { responseType: 'learning.graph.transaction.response' },
      authorize: () => undefined,
      commit,
      resolveReceipt: () => ({ status: 'not_found' }),
    });
    const response = await handler.handle(request(1));
    expect(response.payload).toMatchObject({ status: 'accepted', syncId: 7 });
    const context = contexts[0];
    expect(context).toEqual({
      identity: { clientId: 'client', transactionId: 1 },
      route: 'learning.graph.transaction.response',
      binding: transactionBindingFingerprint({
        route: 'learning.graph.transaction.response',
        baseSyncId: null,
        args: {},
        intent: request(1).intent,
      }),
    });
    coordinator.close();
  });

  test('recovers accepted and refused outcomes after in-memory eviction', async () => {
    const coordinator = createSyncTransactionCoordinator({
      maxCompletedEntries: 1,
      maxExpiredEntries: 1,
    });
    const receipts = new Map<string, { binding: string; outcome: SyncTransactionCommitResult }>();
    const resolveReceipt = (query: SyncTransactionReplayQuery): SyncTransactionReplayResult => {
      const stored = receipts.get(`${query.identity.clientId}:${query.identity.transactionId}`);
      if (!stored) return { status: 'not_found' };
      if (stored.binding !== query.binding) return { status: 'binding_mismatch' };
      return { status: 'found', outcome: stored.outcome };
    };
    let nextSyncId = 10;
    const commit = vi.fn(
      (
        incoming: SyncTransactionRequest<Record<string, never>, unknown>,
        context: SyncTransactionCommitContext,
      ) => {
        const intent = incoming.intent as { kind?: string };
        const outcome = intent.kind === 'bad' ? rejected('learning.bad') : accepted(nextSyncId++);
        receipts.set(`${incoming.clientId}:${incoming.transactionId}`, {
          binding: context.binding,
          outcome,
        });
        return outcome;
      },
    );
    const handler = coordinator.createHandler({
      transaction: { responseType: 'learning.graph.transaction.response' },
      authorize: () => undefined,
      commit,
      resolveReceipt,
    });

    expect((await handler.handle(request(1))).payload).toMatchObject({
      status: 'accepted',
      syncId: 10,
    });
    expect((await handler.handle(request(2, { kind: 'bad' }))).payload).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'learning.bad' },
    });
    expect(commit).toHaveBeenCalledTimes(2);

    // Both outcomes fell out of the bounded in-memory completed window; durable lookup wins.
    const replayAccepted = await handler.handle(request(1));
    expect(replayAccepted.payload).toMatchObject({ status: 'accepted', syncId: 10 });
    const replayRefused = await handler.handle(request(2, { kind: 'bad' }));
    expect(replayRefused.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'learning.bad' },
    });
    expect(commit).toHaveBeenCalledTimes(2);

    // Changed content for a retained identity is a conflict and never executes.
    const changed = await handler.handle(request(1, { kind: 'set', value: 'b' }));
    expect(changed.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'sync.transaction_conflict' },
    });
    expect(commit).toHaveBeenCalledTimes(2);
    coordinator.close();
  });

  test('replays durable receipts after retirement and refuses unknown retired work', async () => {
    const coordinator = createSyncTransactionCoordinator();
    const resolved = [
      {
        binding: transactionBindingFingerprint({
          route: ROUTE,
          baseSyncId: null,
          args: {},
          intent: {},
        }),
        outcome: accepted(3),
      },
    ];
    const commit = vi.fn((): SyncTransactionCommitResult => accepted(99));
    const handler = coordinator.createHandler({
      transaction: { responseType: ROUTE },
      authorize: () => undefined,
      commit,
      resolveReceipt: (query) => {
        if (query.identity.transactionId === 1 && resolved[0]?.binding === query.binding) {
          return { status: 'found', outcome: resolved[0].outcome };
        }
        return { status: 'not_found' };
      },
    });
    coordinator.retireSession('client');

    const replay = await handler.handle({
      requestId: 'req-1',
      clientId: 'client',
      transactionId: 1,
      args: {},
      intent: {},
    });
    expect(replay.payload).toMatchObject({ status: 'accepted', syncId: 3 });
    expect(commit).not.toHaveBeenCalled();

    const fresh = await handler.handle(request(2));
    expect(fresh.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'sync.transaction_session_retired' },
    });
    expect(commit).not.toHaveBeenCalled();
    coordinator.close();
  });

  test('checks durable session retirement only when no receipt exists', async () => {
    const coordinator = createSyncTransactionCoordinator();
    const commit = vi.fn((): SyncTransactionCommitResult => accepted(1));
    const handler = coordinator.createHandler({
      transaction: { responseType: ROUTE },
      authorize: () => undefined,
      commit,
      resolveReceipt: () => ({ status: 'not_found' }),
      isSessionRetired: (clientId) => clientId === 'retired-client',
    });

    const fresh = await handler.handle({ ...request(1), clientId: 'active-client' });
    expect(fresh.payload).toMatchObject({ status: 'accepted', syncId: 1 });

    const retired = await handler.handle({ ...request(2), clientId: 'retired-client' });
    expect(retired.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'sync.transaction_session_retired' },
    });
    expect(commit).toHaveBeenCalledTimes(1);
    coordinator.close();
  });

  test('deduplicates parallel matching misses that overlap an async receipt lookup', async () => {
    const coordinator = createSyncTransactionCoordinator();
    let started = 0;
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const commit = vi.fn(async (): Promise<SyncTransactionCommitResult> => {
      await Promise.resolve();
      return accepted(42);
    });
    const handler = coordinator.createHandler({
      transaction: { responseType: ROUTE },
      authorize: () => undefined,
      commit,
      resolveReceipt: async () => {
        started += 1;
        if (started === 2) release();
        await barrier;
        return { status: 'not_found' };
      },
    });

    const [first, second] = await Promise.all([
      handler.handle(request(1)),
      handler.handle(request(1)),
    ]);
    expect(first.payload).toMatchObject({ status: 'accepted', syncId: 42 });
    expect(second.payload).toMatchObject({ status: 'accepted', syncId: 42 });
    expect(commit).toHaveBeenCalledTimes(1);
    coordinator.close();
  });

  test('rejects parallel conflicting misses that overlap an async receipt lookup', async () => {
    const coordinator = createSyncTransactionCoordinator();
    let started = 0;
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const commit = vi.fn(async (): Promise<SyncTransactionCommitResult> => accepted(42));
    const handler = coordinator.createHandler({
      transaction: { responseType: ROUTE },
      authorize: () => undefined,
      commit,
      resolveReceipt: async () => {
        started += 1;
        if (started === 2) release();
        await barrier;
        return { status: 'not_found' };
      },
    });

    const [first, second] = await Promise.all([
      handler.handle(request(1, { kind: 'set', value: 'a' })),
      handler.handle(request(1, { kind: 'set', value: 'b' })),
    ]);
    const payloads = [first.payload, second.payload];
    const acceptedResults = payloads.filter((payload) => payload.status === 'accepted');
    const conflicts = payloads.filter(
      (payload) =>
        payload.status === 'rejected' && payload.error?.domainCode === 'sync.transaction_conflict',
    );
    expect(acceptedResults).toHaveLength(1);
    expect(acceptedResults[0]).toMatchObject({ syncId: 42 });
    expect(conflicts).toHaveLength(1);
    expect(commit).toHaveBeenCalledTimes(1);
    coordinator.close();
  });

  test('rejects a waiting delivery when the coordinator closes during receipt lookup', async () => {
    const coordinator = createSyncTransactionCoordinator();
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    let lookupStarted = false;
    const commit = vi.fn(async (): Promise<SyncTransactionCommitResult> => accepted(7));
    const handler = coordinator.createHandler({
      transaction: { responseType: ROUTE },
      authorize: () => undefined,
      commit,
      resolveReceipt: async () => {
        lookupStarted = true;
        await barrier;
        return { status: 'not_found' };
      },
    });

    const pending = handler.handle(request(1));
    while (!lookupStarted) await Promise.resolve();
    coordinator.close();
    release();
    const response = await pending;
    expect(response.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'unavailable' },
    });
    expect(commit).not.toHaveBeenCalled();
  });

  test('does not infer a duplicate from a high-water mark for out-of-order ids', async () => {
    const coordinator = createSyncTransactionCoordinator();
    let nextSyncId = 1;
    const commit = vi.fn((): SyncTransactionCommitResult => accepted(nextSyncId++));
    const handler = coordinator.createHandler({
      transaction: { responseType: ROUTE },
      authorize: () => undefined,
      commit,
      resolveReceipt: () => ({ status: 'not_found' }),
    });
    expect((await handler.handle(request(5))).payload).toMatchObject({
      status: 'accepted',
      syncId: 1,
    });
    expect((await handler.handle(request(2))).payload).toMatchObject({
      status: 'accepted',
      syncId: 2,
    });
    expect(commit).toHaveBeenCalledTimes(2);
    coordinator.close();
  });

  test('replays a receipt persisted by a previous coordinator instance after restart', async () => {
    const receipts = new Map<string, { binding: string; outcome: SyncTransactionCommitResult }>();
    const resolver = (query: SyncTransactionReplayQuery): SyncTransactionReplayResult => {
      const stored = receipts.get(`${query.identity.clientId}:${query.identity.transactionId}`);
      if (!stored) return { status: 'not_found' };
      return stored.binding === query.binding
        ? { status: 'found', outcome: stored.outcome }
        : { status: 'binding_mismatch' };
    };
    const first = createSyncTransactionCoordinator();
    const firstCommit = vi.fn(
      (
        _request: SyncTransactionRequest<Record<string, never>, unknown>,
        context: SyncTransactionCommitContext,
      ): SyncTransactionCommitResult => {
        const outcome = accepted(11);
        receipts.set('client:4', { binding: context.binding, outcome });
        return outcome;
      },
    );
    const firstHandler = first.createHandler({
      transaction: { responseType: ROUTE },
      authorize: () => undefined,
      commit: firstCommit,
      resolveReceipt: resolver,
    });
    expect((await firstHandler.handle(request(4))).payload).toMatchObject({
      status: 'accepted',
      syncId: 11,
    });
    first.close();

    const second = createSyncTransactionCoordinator();
    const secondCommit = vi.fn((): SyncTransactionCommitResult => accepted(99));
    const secondHandler = second.createHandler({
      transaction: { responseType: ROUTE },
      authorize: () => undefined,
      commit: secondCommit,
      resolveReceipt: resolver,
    });
    expect((await secondHandler.handle(request(4))).payload).toMatchObject({
      status: 'accepted',
      syncId: 11,
    });
    const conflict = await secondHandler.handle(request(4, { kind: 'other' }));
    expect(conflict.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'sync.transaction_conflict' },
    });
    expect(secondCommit).not.toHaveBeenCalled();
    second.close();
  });

  test('still rejects stale identities below the expired window when no receipt exists', async () => {
    const coordinator = createSyncTransactionCoordinator({ maxExpiredEntries: 2 });
    const commit = vi.fn(() => accepted(5));
    const handler = coordinator.createHandler({
      transaction: { responseType: ROUTE },
      authorize: () => undefined,
      commit,
      resolveReceipt: () => ({ status: 'not_found' }),
    });
    await handler.handle(request(6));
    const stale = await handler.handle(request(1));
    expect(stale.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'sync.transaction_expired' },
    });
    expect(commit).toHaveBeenCalledTimes(1);
    coordinator.close();
  });
});
