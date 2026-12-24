import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import * as descriptor from './descriptor.js';
import * as errors from './errors.js';
import * as syncIndex from './index.js';
import * as schemas from './schemas.js';
import * as transaction from './transaction.js';
import * as root from '../index.js';

const TestItems = syncIndex.defineSyncCollection<
  'test.items',
  { listId: string },
  { id: string; label: string }
>({
  prefix: 'test.items',
  key: ({ listId }) => listId,
  itemId: (item) => item.id,
  compare: (left, right) => left.label.localeCompare(right.label),
});

const TestItemsSchemas = syncIndex.defineSyncCollectionSchemas({
  resource: TestItems,
  args: z.object({ listId: z.string() }),
  item: z.object({ id: z.string(), label: z.string() }),
});

const TestItemsTransaction = syncIndex.defineSyncTransaction<
  'test.items',
  { listId: string },
  { type: 'rename'; id: string; label: string }
>({
  prefix: 'test.items',
  key: ({ listId }) => listId,
});

const TestItemsTransactionSchemas = syncIndex.defineSyncTransactionSchemas({
  transaction: TestItemsTransaction,
  args: z.object({ listId: z.string() }),
  intent: z.discriminatedUnion('type', [
    z.object({ type: z.literal('rename'), id: z.string(), label: z.string() }),
  ]),
});

describe('protocol exports and integration', () => {
  test('sync index and root re-export every module', () => {
    expect(syncIndex.defineSyncCollection).toBe(descriptor.defineSyncCollection);
    expect(syncIndex.defineSyncStream).toBe(descriptor.defineSyncStream);
    expect(syncIndex.defineSyncTransaction).toBe(transaction.defineSyncTransaction);
    expect(syncIndex.defineSyncTransactionSchemas).toBe(schemas.defineSyncTransactionSchemas);
    expect(syncIndex.SyncErrorEnvelopeSchema).toBe(schemas.SyncErrorEnvelopeSchema);
    expect(syncIndex.SYNC_ERROR_CODES).toBe(errors.SYNC_ERROR_CODES);
    expect(root.defineSyncTransaction).toBe(transaction.defineSyncTransaction);
    expect(root.createSyncErrorEnvelope).toBe(errors.createSyncErrorEnvelope);
  });

  test('error helpers classify codes and build envelopes with default retryability', () => {
    expect(errors.SYNC_ERROR_CODES).toHaveLength(10);
    for (const code of errors.SYNC_ERROR_CODES) {
      expect(errors.isSyncErrorCode(code)).toBe(true);
      expect(errors.createSyncErrorEnvelope({ code, message: 'failure' }).retryable).toBe(
        code === 'unavailable' || code === 'timeout',
      );
    }
    expect(errors.isSyncErrorCode('unknown')).toBe(false);
    expect(errors.isSyncErrorCode(null)).toBe(false);
    expect(errors.isRetryableSyncErrorCode('unavailable')).toBe(true);
    expect(errors.isRetryableSyncErrorCode('timeout')).toBe(true);
    expect(errors.isRetryableSyncErrorCode('internal')).toBe(false);
    expect(errors.isRetryableSyncErrorCode('rejected')).toBe(false);

    const envelope = errors.createSyncErrorEnvelope({
      code: 'conflict',
      message: 'Duplicate transaction id',
      retryable: true,
      domainCode: 'sync.transaction_conflict',
      details: { transactionId: 7 },
    });
    expect(envelope).toEqual({
      code: 'conflict',
      message: 'Duplicate transaction id',
      retryable: true,
      domainCode: 'sync.transaction_conflict',
      details: { transactionId: 7 },
    });
    expect(schemas.SyncErrorEnvelopeSchema.parse(envelope)).toEqual(envelope);
  });

  test('generic resource fixture round-trips through the sync subpath schemas', () => {
    const request = {
      type: 'test.items.sync.request',
      requestId: 'r1',
      args: { listId: 'l1' },
      subscribe: { subscriptionId: 's1' },
      sync: { epoch: 'e1', afterSyncId: 0 },
      page: { direction: 'after', cursor: 0, limit: 10 },
    };
    expect(TestItemsSchemas.request.parse(request)).toEqual(request);

    const response = {
      type: 'test.items.sync.response',
      payload: {
        requestId: 'r1',
        subscriptionId: 's1',
        sync: { mode: 'snapshot', epoch: 'e1', headSyncId: 2, reason: 'no_cursor' },
        snapshot: {
          items: [{ syncId: 2, value: { id: 'i1', label: 'One' } }],
          meta: null,
        },
        error: null,
      },
    };
    expect(TestItemsSchemas.response.parse(response)).toEqual(response);

    const update = {
      type: 'test.items.update',
      payload: {
        subscriptionId: 's1',
        epoch: 'e1',
        prevSyncId: 2,
        syncId: 5,
        event: { upserts: [], removals: [{ id: 'i1', syncId: 5 }] },
      },
    };
    expect(TestItemsSchemas.update.parse(update)).toEqual(update);
  });

  test('transaction subpath schemas validate generic intents and reject oversized or invalid payloads', () => {
    const request = {
      type: 'test.items.transaction.request',
      requestId: 'req-1',
      clientId: 'client-a',
      transactionId: 1,
      args: { listId: 'l1' },
      intent: { type: 'rename', id: 'i1', label: 'Renamed' },
    };
    expect(TestItemsTransactionSchemas.request.parse(request)).toEqual(request);
    expect(
      TestItemsTransactionSchemas.request.safeParse({
        ...request,
        intent: { type: 'delete', id: 'i1' },
      }).success,
    ).toBe(false);

    const accepted = {
      type: 'test.items.transaction.response',
      payload: {
        requestId: 'req-1',
        transactionId: 1,
        status: 'accepted',
        syncId: 6,
        error: null,
      },
    };
    expect(TestItemsTransactionSchemas.response.parse(accepted)).toEqual(accepted);

    const oversizedDetails = Object.fromEntries(
      Array.from({ length: errors.SYNC_ERROR_DETAILS_MAX_ENTRIES + 1 }, (_, index) => [
        `k${index}`,
        index,
      ]),
    );
    const oversized = {
      type: 'test.items.sync.response',
      payload: {
        requestId: 'r2',
        error: errors.createSyncErrorEnvelope({
          code: 'too_large',
          message: 'Snapshot exceeds the configured limit',
          details: oversizedDetails,
        }),
      },
    };
    expect(TestItemsSchemas.response.safeParse(oversized).success).toBe(false);

    const overlongString = {
      ...oversized,
      payload: {
        requestId: 'r3',
        error: errors.createSyncErrorEnvelope({
          code: 'too_large',
          message: 'Snapshot exceeds the configured limit',
          details: {
            value: 'x'.repeat(errors.SYNC_ERROR_DETAILS_MAX_STRING_LENGTH + 1),
          },
        }),
      },
    };
    expect(TestItemsSchemas.response.safeParse(overlongString).success).toBe(false);

    const oversizedMessage = {
      ...oversized,
      payload: {
        requestId: 'r4',
        error: {
          code: 'too_large',
          message: 'x'.repeat(errors.SYNC_ERROR_MESSAGE_MAX_LENGTH + 1),
          retryable: false,
        },
      },
    };
    expect(TestItemsSchemas.response.safeParse(oversizedMessage).success).toBe(false);

    expect(
      TestItemsSchemas.request.safeParse({
        type: 'test.items.sync.request',
        requestId: 'r5',
        args: { listId: 'l1' },
        sync: { epoch: 'e1', afterSyncId: -1 },
      }).success,
    ).toBe(false);
    expect(
      TestItemsTransactionSchemas.request.safeParse({
        ...request,
        transactionId: -1,
      }).success,
    ).toBe(false);
    expect(
      TestItemsTransactionSchemas.response.safeParse({
        ...accepted,
        payload: {
          ...accepted.payload,
          error: { code: 'unknown_code', message: 'failure', retryable: false },
        },
      }).success,
    ).toBe(false);
  });
});
