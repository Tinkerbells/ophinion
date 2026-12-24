/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import { defineSyncCollection, defineSyncStream } from './descriptor.js';
import {
  SyncErrorEnvelopeSchema,
  defineSyncCollectionSchemas,
  defineSyncStreamSchemas,
  defineSyncTransactionSchemas,
} from './schemas.js';
import { defineSyncTransaction } from './transaction.js';

interface Row {
  seq: number;
  text: string;
}

const Timeline = defineSyncStream<
  'test.timeline',
  { agentId: string },
  { rows: Row[] },
  { rows: Row[]; retireFromSeq?: number },
  { kind: 'row'; row: Row } | { kind: 'retire'; fromSeq: number }
>({ prefix: 'test.timeline', key: ({ agentId }) => agentId });

const RowSchema = z.object({ seq: z.number(), text: z.string() });
const TimelineSchemas = defineSyncStreamSchemas({
  resource: Timeline,
  args: z.object({ agentId: z.string() }),
  snapshot: z.object({ rows: z.array(RowSchema) }),
  delta: z.object({ rows: z.array(RowSchema), retireFromSeq: z.number().optional() }),
  live: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('row'), row: RowSchema }),
    z.object({ kind: z.literal('retire'), fromSeq: z.number() }),
  ]),
});

const Directory = defineSyncCollection<
  'test.directory',
  { includeBackground?: boolean },
  { id: string; title: string }
>({
  prefix: 'test.directory',
  key: ({ includeBackground }) => (includeBackground ? 'all' : 'foreground'),
  itemId: (item) => item.id,
});
const DirectorySchemas = defineSyncCollectionSchemas({
  resource: Directory,
  args: z.object({ includeBackground: z.boolean().optional() }),
  item: z.object({ id: z.string(), title: z.string() }),
});

const Counter = defineSyncCollection<
  'test.counter',
  { counterId: string },
  { id: string; value: number },
  { total: number }
>({
  prefix: 'test.counter',
  key: ({ counterId }) => counterId,
  itemId: (item) => item.id,
});
const CounterSchemas = defineSyncCollectionSchemas({
  resource: Counter,
  args: z.object({ counterId: z.string() }),
  item: z.object({ id: z.string(), value: z.number() }),
  meta: z.object({ total: z.number() }),
});

const CounterTransaction = defineSyncTransaction<
  'test.counter',
  { counterId: string },
  { delta: number }
>({
  prefix: 'test.counter',
  key: ({ counterId }) => counterId,
});
const CounterTransactionSchemas = defineSyncTransactionSchemas({
  transaction: CounterTransaction,
  args: z.object({ counterId: z.string() }),
  intent: z.object({ delta: z.number().int() }),
});

const FORBIDDEN_SCHEMA_TYPES = new Set(['transform', 'pipe', 'catch', 'preprocess']);

interface SchemaDefRecord {
  type?: unknown;
  catchall?: unknown;
  [key: string]: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function schemaDef(schema: unknown): SchemaDefRecord {
  if (!isRecord(schema) || !isRecord(schema._zod) || !isRecord(schema._zod.def)) {
    throw new Error('expected a Zod schema definition');
  }
  return schema._zod.def;
}

function collectSchemas(root: z.ZodType): Array<{ def: SchemaDefRecord; path: string }> {
  const found: Array<{ def: SchemaDefRecord; path: string }> = [];
  const seen = new Set<unknown>();

  const visit = (node: unknown, path: string): void => {
    if (!node || typeof node !== 'object' || seen.has(node)) return;
    if (node instanceof z.ZodType) {
      seen.add(node);
      const def = schemaDef(node);
      found.push({ def, path });
      for (const [key, value] of Object.entries(def)) {
        if (key === 'checks') continue;
        visit(value, `${path}.${key}`);
      }
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((child, index) => visit(child, `${path}[${index}]`));
      return;
    }
    if (seen.has(node)) return;
    seen.add(node);
    for (const [key, value] of Object.entries(node)) {
      visit(value, `${path}.${key}`);
    }
  };

  visit(root, 'schema');
  return found;
}

function assertStructuralSchemas(): void {
  const roots: Array<[string, z.ZodType]> = [
    ['timeline.request', TimelineSchemas.request],
    ['timeline.response', TimelineSchemas.response],
    ['timeline.update', TimelineSchemas.update],
    ['directory.request', DirectorySchemas.request],
    ['directory.response', DirectorySchemas.response],
    ['directory.update', DirectorySchemas.update],
    ['counter.request', CounterSchemas.request],
    ['counter.response', CounterSchemas.response],
    ['counter.update', CounterSchemas.update],
    ['transaction.request', CounterTransactionSchemas.request],
    ['transaction.response', CounterTransactionSchemas.response],
    ['error', SyncErrorEnvelopeSchema],
  ];

  for (const [label, root] of roots) {
    for (const { def, path } of collectSchemas(root)) {
      expect(FORBIDDEN_SCHEMA_TYPES.has(String(def.type)), `${label}:${path}`).toBe(false);
      if (def.type === 'object' && def.catchall) {
        expect(schemaDef(def.catchall).type, `${label}:${path}`).not.toBe('never');
      }
    }
  }
}

describe('sync descriptors and schemas', () => {
  test('requests carry nested args, optional cursor, subscription and page', () => {
    const request = {
      type: 'test.timeline.sync.request',
      requestId: 'r1',
      args: { agentId: 'a' },
      subscribe: {},
      sync: { epoch: 'e1', afterSyncId: 4 },
      page: { direction: 'before', cursor: 10, limit: 50 },
    };
    expect(TimelineSchemas.request.parse(request)).toEqual(request);
    expect(TimelineSchemas.request.parse({ ...request, extra: 'ignored' })).toEqual(request);
    expect(
      TimelineSchemas.request.safeParse({ ...request, args: undefined, agentId: 'a' }).success,
    ).toBe(false);
    expect(
      TimelineSchemas.request.safeParse({ ...request, page: { direction: 'sideways' } }).success,
    ).toBe(false);
    expect(
      TimelineSchemas.request.safeParse({ ...request, sync: { epoch: 'e1', afterSyncId: -1 } })
        .success,
    ).toBe(false);
    expect(
      TimelineSchemas.request.safeParse({ ...request, sync: { epoch: 'e1', afterSyncId: 1.5 } })
        .success,
    ).toBe(false);
  });

  test('responses carry sync metadata with either a snapshot or a delta', () => {
    const snapshot = {
      type: 'test.timeline.sync.response',
      payload: {
        requestId: 'r1',
        subscriptionId: 's1',
        sync: {
          mode: 'snapshot',
          epoch: 'e1',
          headSyncId: 9,
          startSyncId: 5,
          hasOlder: true,
          reason: 'epoch_changed',
        },
        snapshot: { rows: [{ seq: 5, text: 'hi' }] },
        error: null,
      },
    };
    expect(TimelineSchemas.response.parse(snapshot)).toEqual(snapshot);

    const changes = {
      type: 'test.timeline.sync.response',
      payload: {
        requestId: 'r2',
        sync: { mode: 'changes', epoch: 'e1', headSyncId: 12, hasNewer: true },
        delta: { rows: [{ seq: 10, text: 'next' }], retireFromSeq: 7 },
        error: null,
      },
    };
    expect(TimelineSchemas.response.parse(changes)).toEqual(changes);

    const failure = {
      type: 'test.timeline.sync.response',
      payload: {
        requestId: 'r3',
        error: {
          code: 'not_found',
          message: 'Timeline not found',
          retryable: false,
        },
      },
    };
    expect(TimelineSchemas.response.parse(failure)).toEqual(failure);
    expect(
      TimelineSchemas.response.safeParse({
        ...changes,
        payload: { ...changes.payload, sync: { ...changes.payload.sync, mode: 'unchanged' } },
      }).success,
    ).toBe(false);
    expect(
      TimelineSchemas.response.safeParse({
        ...changes,
        payload: { ...changes.payload, sync: { ...changes.payload.sync, headSyncId: -2 } },
      }).success,
    ).toBe(false);
    expect(
      TimelineSchemas.response.safeParse({
        ...changes,
        payload: { ...changes.payload, sync: { ...changes.payload.sync, headSyncId: 2.5 } },
      }).success,
    ).toBe(false);
    expect(
      TimelineSchemas.response.safeParse({
        ...changes,
        payload: { ...changes.payload, error: 'legacy string error' },
      }).success,
    ).toBe(false);
    expect(
      TimelineSchemas.response.safeParse({
        ...failure,
        payload: { requestId: 'r3' },
      }).success,
    ).toBe(false);
    expect(
      TimelineSchemas.response.safeParse({
        ...changes,
        payload: {
          ...changes.payload,
          sync: { ...changes.payload.sync, reason: 'unknown_reason' },
        },
      }).success,
    ).toBe(false);
    expect(
      TimelineSchemas.response.parse({
        ...changes,
        payload: {
          ...changes.payload,
          extra: 'ignored',
          sync: { ...changes.payload.sync, extra: 1 },
        },
      }),
    ).toEqual(changes);
  });

  test('updates require epoch, prevSyncId and syncId around the live event', () => {
    const update = {
      type: 'test.timeline.update',
      payload: {
        subscriptionId: 's1',
        epoch: 'e1',
        prevSyncId: 9,
        syncId: 10,
        event: { kind: 'retire', fromSeq: 3 },
      },
    };
    expect(TimelineSchemas.update.parse(update)).toEqual(update);
    const withoutPrevSyncId = {
      subscriptionId: update.payload.subscriptionId,
      epoch: update.payload.epoch,
      syncId: update.payload.syncId,
      event: update.payload.event,
    };
    expect(
      TimelineSchemas.update.safeParse({ ...update, payload: withoutPrevSyncId }).success,
    ).toBe(false);
    expect(
      TimelineSchemas.update.safeParse({
        ...update,
        payload: { ...update.payload, prevSyncId: -1 },
      }).success,
    ).toBe(false);
    expect(
      TimelineSchemas.update.safeParse({
        ...update,
        payload: { ...update.payload, syncId: 2.5 },
      }).success,
    ).toBe(false);
    expect(
      TimelineSchemas.update.safeParse({
        ...update,
        payload: { ...update.payload, event: { kind: 'unknown', fromSeq: 3 } },
      }).success,
    ).toBe(false);
    expect(
      TimelineSchemas.update.parse({
        ...update,
        payload: { ...update.payload, extra: true },
      }),
    ).toEqual(update);
  });

  test('collections send versioned items, tombstones and null metadata by default', () => {
    const response = {
      type: 'test.directory.sync.response',
      payload: {
        requestId: 'r1',
        sync: { mode: 'changes', epoch: 'e1', headSyncId: 3 },
        delta: {
          upserts: [{ syncId: 2, value: { id: 'a', title: 'A' } }],
          removals: [{ id: 'b', syncId: 3 }],
        },
        error: null,
      },
    };
    expect(DirectorySchemas.response.parse(response)).toEqual(response);
    expect(
      DirectorySchemas.response.parse({
        type: 'test.directory.sync.response',
        payload: {
          requestId: 'r2',
          sync: { mode: 'snapshot', epoch: 'e1', headSyncId: 3 },
          snapshot: { items: [], meta: null },
          error: null,
        },
      }).payload.snapshot,
    ).toEqual({ items: [], meta: null });
    expect(
      DirectorySchemas.update.parse({
        type: 'test.directory.update',
        payload: {
          epoch: 'e1',
          prevSyncId: 3,
          syncId: 4,
          event: { upserts: [], removals: [{ id: 'a', syncId: 4 }] },
        },
      }).payload.event,
    ).toEqual({ upserts: [], removals: [{ id: 'a', syncId: 4 }] });

    expect(
      DirectorySchemas.response.safeParse({
        ...response,
        payload: {
          ...response.payload,
          delta: {
            upserts: [{ syncId: -1, value: { id: 'a', title: 'A' } }],
            removals: [],
          },
        },
      }).success,
    ).toBe(false);
    expect(
      DirectorySchemas.response.safeParse({
        ...response,
        payload: {
          ...response.payload,
          delta: {
            upserts: [],
            removals: [{ id: 'b', syncId: 1.25 }],
          },
        },
      }).success,
    ).toBe(false);
    expect(
      DirectorySchemas.response.safeParse({
        type: 'test.directory.sync.response',
        payload: {
          requestId: 'r2',
          sync: { mode: 'snapshot', epoch: 'e1', headSyncId: 3 },
          snapshot: { items: [] },
          error: null,
        },
      }).success,
    ).toBe(false);
  });

  test('collections with metadata validate snapshots and metadata-only deltas', () => {
    const snapshot = {
      type: 'test.counter.sync.response',
      payload: {
        requestId: 'r1',
        sync: { mode: 'snapshot', epoch: 'e2', headSyncId: 8, reason: 'no_cursor' },
        snapshot: {
          items: [{ syncId: 7, value: { id: 'c', value: 3 } }],
          meta: { total: 3 },
        },
        error: null,
      },
    };
    expect(CounterSchemas.response.parse(snapshot)).toEqual(snapshot);

    const metaDelta = {
      type: 'test.counter.update',
      payload: {
        epoch: 'e2',
        prevSyncId: 8,
        syncId: 9,
        event: { upserts: [], removals: [], meta: { total: 7 } },
      },
    };
    expect(CounterSchemas.update.parse(metaDelta)).toEqual(metaDelta);
    expect(
      CounterSchemas.update.safeParse({
        ...metaDelta,
        payload: {
          ...metaDelta.payload,
          event: { upserts: [], removals: [], meta: { total: '7' } },
        },
      }).success,
    ).toBe(false);
  });

  test('transactions validate request, accepted and rejected responses', () => {
    const request = {
      type: 'test.counter.transaction.request',
      requestId: 'req-1',
      clientId: 'client-a',
      transactionId: 42,
      baseSyncId: 10,
      args: { counterId: 'c1' },
      intent: { delta: 3 },
    };
    expect(CounterTransactionSchemas.request.parse(request)).toEqual(request);
    expect(CounterTransactionSchemas.request.parse({ ...request, extra: 'ignored' })).toEqual(
      request,
    );

    const accepted = {
      type: 'test.counter.transaction.response',
      payload: {
        requestId: 'req-1',
        transactionId: 42,
        status: 'accepted',
        syncId: 11,
        error: null,
      },
    };
    expect(CounterTransactionSchemas.response.parse(accepted)).toEqual(accepted);

    const rejected = {
      type: 'test.counter.transaction.response',
      payload: {
        requestId: 'req-2',
        transactionId: 43,
        status: 'rejected',
        syncId: null,
        error: {
          code: 'rejected',
          message: 'Counter cannot go negative',
          retryable: false,
          domainCode: 'counter.negative',
          details: { current: 1, requested: -4 },
        },
      },
    };
    expect(CounterTransactionSchemas.response.parse(rejected)).toEqual(rejected);

    expect(
      CounterTransactionSchemas.request.safeParse({ ...request, transactionId: -1 }).success,
    ).toBe(false);
    expect(
      CounterTransactionSchemas.request.safeParse({ ...request, transactionId: 1.5 }).success,
    ).toBe(false);
    expect(
      CounterTransactionSchemas.request.safeParse({ ...request, baseSyncId: -1 }).success,
    ).toBe(false);
    const withoutClientId = {
      type: request.type,
      requestId: request.requestId,
      transactionId: request.transactionId,
      baseSyncId: request.baseSyncId,
      args: request.args,
      intent: request.intent,
    };
    expect(CounterTransactionSchemas.request.safeParse(withoutClientId).success).toBe(false);

    expect(
      CounterTransactionSchemas.response.safeParse({
        ...accepted,
        payload: { ...accepted.payload, status: 'pending' },
      }).success,
    ).toBe(false);
    expect(
      CounterTransactionSchemas.response.safeParse({
        ...accepted,
        payload: { ...accepted.payload, syncId: -1 },
      }).success,
    ).toBe(false);
    expect(
      CounterTransactionSchemas.response.safeParse({
        ...accepted,
        payload: { ...accepted.payload, error: 'bad' },
      }).success,
    ).toBe(false);
    expect(
      CounterTransactionSchemas.response.safeParse({
        ...accepted,
        payload: { ...accepted.payload, error: { code: 'rejected', message: 'x' } },
      }).success,
    ).toBe(false);
  });

  test('error envelopes validate codes, bounds and scalar details', () => {
    const valid = {
      code: 'conflict',
      message: 'Transaction id reused with a different intent',
      retryable: false,
      domainCode: 'sync.transaction_conflict',
      details: { transactionId: 42, retry: false, note: null, client: 'a' },
    };
    expect(SyncErrorEnvelopeSchema.parse(valid)).toEqual(valid);

    const codes = [
      'invalid_request',
      'unauthorized',
      'not_found',
      'conflict',
      'rejected',
      'too_large',
      'unsupported',
      'unavailable',
      'timeout',
      'internal',
    ];
    for (const code of codes) {
      expect(
        SyncErrorEnvelopeSchema.safeParse({ code, message: 'failure', retryable: true }).success,
      ).toBe(true);
    }
    expect(
      SyncErrorEnvelopeSchema.safeParse({
        code: 'unexpected',
        message: 'failure',
        retryable: false,
      }).success,
    ).toBe(false);
    expect(
      SyncErrorEnvelopeSchema.safeParse({ code: 'rejected', message: '', retryable: false })
        .success,
    ).toBe(false);
    expect(
      SyncErrorEnvelopeSchema.safeParse({
        code: 'rejected',
        message: 'x'.repeat(1025),
        retryable: false,
      }).success,
    ).toBe(false);
    expect(
      SyncErrorEnvelopeSchema.safeParse({
        code: 'rejected',
        message: 'failure',
        retryable: false,
        details: { nested: { a: 1 } },
      }).success,
    ).toBe(false);
    expect(
      SyncErrorEnvelopeSchema.safeParse({
        code: 'rejected',
        message: 'failure',
        retryable: false,
        details: { list: [1, 2] },
      }).success,
    ).toBe(false);
    expect(
      SyncErrorEnvelopeSchema.safeParse({
        code: 'rejected',
        message: 'failure',
        retryable: false,
        details: { long: 'x'.repeat(257) },
      }).success,
    ).toBe(false);
    expect(
      SyncErrorEnvelopeSchema.safeParse({
        code: 'rejected',
        message: 'failure',
        retryable: false,
        details: { ['k'.repeat(65)]: 'value' },
      }).success,
    ).toBe(false);
    const tooManyEntries = Object.fromEntries(
      Array.from({ length: 17 }, (_, index) => [`k${index}`, index]),
    );
    expect(
      SyncErrorEnvelopeSchema.safeParse({
        code: 'rejected',
        message: 'failure',
        retryable: false,
        details: tooManyEntries,
      }).success,
    ).toBe(false);
    expect(
      SyncErrorEnvelopeSchema.safeParse({
        code: 'rejected',
        message: 'failure',
        retryable: false,
        extra: 'ignored',
      }).success,
    ).toBe(true);
  });

  test('schemas stay structural, ignore unknown keys and never use strict objects', () => {
    assertStructuralSchemas();

    const unknownKeys = {
      type: 'test.timeline.sync.request',
      requestId: 'r1',
      args: { agentId: 'a', extra: true },
      sync: { epoch: 'e1', afterSyncId: 1, extra: 'ignored' },
      extra: 'ignored',
    };
    const parsed = TimelineSchemas.request.parse(unknownKeys);
    expect(parsed).toEqual({
      type: 'test.timeline.sync.request',
      requestId: 'r1',
      args: { agentId: 'a' },
      sync: { epoch: 'e1', afterSyncId: 1 },
    });
    expect(
      TimelineSchemas.request.safeParse({ ...unknownKeys, args: { agentId: 1 } }).success,
    ).toBe(false);
  });
});
