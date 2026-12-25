import { describe, expect, test, vi } from 'vitest';
import type { SyncTransactionRequest } from '@ophinion/protocol/sync/descriptor';
import {
  createSyncTransactionCoordinator,
  createSyncTransactionHandler,
  SyncDomainError,
  type SyncTransactionCommitResult,
  type SyncTransactionReplayResult,
} from './index.js';

const ROUTE = 'test.retryable.transaction.response';

function request(
  transactionId: number,
  clientId = 'client',
): SyncTransactionRequest<Record<string, never>, { value: string }> {
  return {
    requestId: `req-${transactionId}`,
    clientId,
    transactionId,
    args: {},
    intent: { value: 'a' },
  };
}

function retryableUnavailable(): SyncDomainError {
  return new SyncDomainError({ code: 'unavailable', message: 'journal write failed' });
}

describe('retryable transaction rejection recovery', () => {
  test('re-executes a receipt-backed route after a retryable rejection', async () => {
    let calls = 0;
    const handler = createSyncTransactionHandler({
      transaction: { responseType: ROUTE },
      authorize: () => undefined,
      resolveReceipt: () => ({ status: 'not_found' }),
      commit: (): SyncTransactionCommitResult => {
        calls += 1;
        if (calls === 1) throw retryableUnavailable();
        return { status: 'accepted', syncId: 7 };
      },
    });

    const first = await handler.handle(request(1));
    expect(first.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'unavailable', retryable: true },
    });

    const retry = await handler.handle({ ...request(1), requestId: 'retry-1' });
    expect(retry.payload).toMatchObject({ status: 'accepted', syncId: 7 });
    expect(calls).toBe(2);
    handler.close();
  });

  test('does not re-execute a non-durable callback after an ambiguous timeout rejection', async () => {
    let calls = 0;
    const handler = createSyncTransactionHandler({
      transaction: { responseType: ROUTE },
      authorize: () => undefined,
      commit: (): SyncTransactionCommitResult => {
        calls += 1;
        throw new SyncDomainError({
          code: 'timeout',
          message: 'post-write timeout',
          retryable: true,
        });
      },
    });

    const first = await handler.handle(request(1));
    expect(first.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'timeout', retryable: true },
    });

    const retry = await handler.handle({ ...request(1), requestId: 'retry-timeout' });
    expect(retry.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'timeout', retryable: true },
    });
    expect(calls).toBe(1);
    handler.close();
  });

  test('still replays a terminal non-retryable rejection without re-executing', async () => {
    let calls = 0;
    const handler = createSyncTransactionHandler({
      transaction: { responseType: ROUTE },
      authorize: () => undefined,
      commit: (): SyncTransactionCommitResult => {
        calls += 1;
        return {
          status: 'rejected',
          error: new SyncDomainError({
            code: 'conflict',
            message: 'locked',
            retryable: false,
          }),
        };
      },
    });

    expect((await handler.handle(request(1))).payload).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', retryable: false },
    });
    expect((await handler.handle({ ...request(1), requestId: 'replay-1' })).payload).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', retryable: false },
    });
    expect(calls).toBe(1);
    handler.close();
  });

  test('re-queries a durable receipt after a retryable lookup failure', async () => {
    const coordinator = createSyncTransactionCoordinator();
    const commit = vi.fn((): SyncTransactionCommitResult => ({
      status: 'accepted',
      syncId: 10,
    }));
    let receipt: SyncTransactionCommitResult = { status: 'accepted', syncId: 10 };
    let lookups = 0;
    const handler = coordinator.createHandler({
      transaction: { responseType: ROUTE },
      authorize: () => undefined,
      commit,
      resolveReceipt: (query): SyncTransactionReplayResult => {
        if (query.identity.transactionId !== 1) return { status: 'not_found' };
        lookups += 1;
        return { status: 'found', outcome: receipt };
      },
    });

    // Create an active session so receipt replay takes the in-memory completion path.
    await handler.handle(request(2));
    expect(commit).toHaveBeenCalledTimes(1);

    receipt = { status: 'rejected', error: retryableUnavailable() };
    const transient = await handler.handle(request(1));
    expect(transient.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'unavailable', retryable: true },
    });

    receipt = { status: 'accepted', syncId: 12 };
    const resolved = await handler.handle({ ...request(1), requestId: 'resolved-1' });
    expect(resolved.payload).toMatchObject({ status: 'accepted', syncId: 12 });
    expect(lookups).toBe(2);
    expect(commit).toHaveBeenCalledTimes(1);
    coordinator.close();
  });

  test('durable retirement observed mid-session frees active capacity and fences pending duplicates', async () => {
    const coordinator = createSyncTransactionCoordinator({
      maxSessions: 1,
      maxRetiredSessions: 1,
    });
    coordinator.retireSession('retired-other');
    let retired = false;
    let commits = 0;
    let resolveGate!: () => void;
    let resolveEntered!: () => void;
    const gate = new Promise<void>((resolve) => {
      resolveGate = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      resolveEntered = resolve;
    });
    const handler = coordinator.createHandler({
      transaction: { responseType: ROUTE },
      authorize: () => undefined,
      resolveReceipt: () => ({ status: 'not_found' }),
      isSessionRetired: (clientId) => clientId === 'client-a' && retired,
      commit: async (incoming): Promise<SyncTransactionCommitResult> => {
        commits += 1;
        const syncId = incoming.clientId === 'client-a' ? 5 : 6;
        if (incoming.clientId === 'client-a' && incoming.transactionId === 1) {
          resolveEntered();
          await gate;
        }
        return { status: 'accepted', syncId };
      },
    });

    const first = handler.handle(request(1, 'client-a'));
    await entered;
    retired = true;

    const second = await handler.handle(request(2, 'client-a'));
    expect(second.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'sync.transaction_session_retired' },
    });

    const duplicate = handler.handle({
      ...request(1, 'client-a'),
      requestId: 'duplicate-pending',
    });
    const otherClient = await handler.handle(request(1, 'client-b'));
    resolveGate();
    const [firstResult, duplicateResult] = await Promise.all([first, duplicate]);

    expect(otherClient.payload).toMatchObject({ status: 'accepted', syncId: 6 });
    expect(firstResult.payload).toMatchObject({ status: 'accepted', syncId: 5 });
    expect(duplicateResult.payload).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'sync.transaction_session_retired' },
    });
    expect(commits).toBe(2);
    coordinator.close();
  });
});
