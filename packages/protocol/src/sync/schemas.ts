/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { z } from 'zod';
import type {
  SyncCollectionDescriptor,
  SyncPageRequest,
  SyncStreamDescriptor,
} from './descriptor.js';
import {
  SYNC_DOMAIN_CODE_MAX_LENGTH,
  SYNC_ERROR_CODES,
  SYNC_ERROR_DETAILS_MAX_ENTRIES,
  SYNC_ERROR_DETAILS_MAX_KEY_LENGTH,
  SYNC_ERROR_DETAILS_MAX_STRING_LENGTH,
  SYNC_ERROR_MESSAGE_MAX_LENGTH,
} from './errors.js';
import type { SyncTransactionDescriptor } from './transaction.js';

// Wire schemas stay structural (no transform/catch/preprocess) and ignore unknown object keys
// for forward compatibility. Required fields and discriminators are never guessed.

const syncId = () => z.number().int().nonnegative();

export const SyncCursorSchema = z.object({
  epoch: z.string(),
  afterSyncId: syncId(),
});

export const SyncSubscribeSchema = z.object({
  subscriptionId: z.string().optional(),
});

export const SyncPageRequestSchema = z.object({
  direction: z.enum(['tail', 'after', 'before']),
  cursor: syncId().optional(),
  limit: z.number().int().positive().optional(),
});

export const SyncSnapshotReasonSchema = z.enum([
  'no_cursor',
  'epoch_changed',
  'cursor_expired',
  'changes_too_large',
]);

export const SyncResponseMetaSchema = z.object({
  mode: z.enum(['snapshot', 'changes']),
  epoch: z.string(),
  headSyncId: syncId(),
  startSyncId: syncId().optional(),
  hasOlder: z.boolean().optional(),
  hasNewer: z.boolean().optional(),
  reason: SyncSnapshotReasonSchema.optional(),
});

export const VersionedRemovalSchema = z.object({
  id: z.string(),
  syncId: syncId(),
});

export function versionedItemSchema<TItem extends z.ZodType>(item: TItem) {
  return z.object({ syncId: syncId(), value: item });
}

const SyncErrorDetailValueSchema = z.union([
  z.string().max(SYNC_ERROR_DETAILS_MAX_STRING_LENGTH),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);

export const SyncErrorDetailsSchema = z
  .record(z.string().min(1).max(SYNC_ERROR_DETAILS_MAX_KEY_LENGTH), SyncErrorDetailValueSchema)
  .refine((details) => Object.keys(details).length <= SYNC_ERROR_DETAILS_MAX_ENTRIES, {
    message: `details may contain at most ${SYNC_ERROR_DETAILS_MAX_ENTRIES} entries`,
  });

export const SyncErrorEnvelopeSchema = z.object({
  code: z.enum(SYNC_ERROR_CODES),
  message: z.string().min(1).max(SYNC_ERROR_MESSAGE_MAX_LENGTH),
  retryable: z.boolean(),
  domainCode: z.string().min(1).max(SYNC_DOMAIN_CODE_MAX_LENGTH).optional(),
  details: SyncErrorDetailsSchema.optional(),
});

export const SyncTransactionStatusSchema = z.enum(['accepted', 'rejected']);

interface SyncMessageNames<TPrefix extends string> {
  readonly requestType: `${TPrefix}.sync.request`;
  readonly responseType: `${TPrefix}.sync.response`;
  readonly updateType: `${TPrefix}.update`;
}

function buildSyncSchemas<
  TPrefix extends string,
  TArgs extends z.ZodType,
  TSnapshot extends z.ZodType,
  TDelta extends z.ZodType,
  TLive extends z.ZodType,
  TPage extends z.ZodType,
>(options: {
  resource: SyncMessageNames<TPrefix>;
  args: TArgs;
  snapshot: TSnapshot;
  delta: TDelta;
  live: TLive;
  page: TPage;
}) {
  const { resource, args, snapshot, delta, live, page } = options;
  return {
    request: z.object({
      type: z.literal(resource.requestType),
      requestId: z.string(),
      args,
      subscribe: SyncSubscribeSchema.optional(),
      sync: SyncCursorSchema.optional(),
      page: page.optional(),
    }),
    response: z.object({
      type: z.literal(resource.responseType),
      payload: z.object({
        requestId: z.string(),
        subscriptionId: z.string().optional(),
        sync: SyncResponseMetaSchema.optional(),
        snapshot: snapshot.optional(),
        delta: delta.optional(),
        error: SyncErrorEnvelopeSchema.nullable(),
      }),
    }),
    update: z.object({
      type: z.literal(resource.updateType),
      payload: z.object({
        subscriptionId: z.string().optional(),
        epoch: z.string(),
        prevSyncId: syncId(),
        syncId: syncId(),
        event: live,
      }),
    }),
  };
}

/** Request, response and update schemas for a stream resource. */
export function defineSyncStreamSchemas<
  TPrefix extends string,
  TArgs extends z.ZodType,
  TSnapshot extends z.ZodType,
  TDelta extends z.ZodType,
  TLive extends z.ZodType,
  TPage extends z.ZodType = typeof SyncPageRequestSchema,
>(options: {
  resource: SyncStreamDescriptor<
    TPrefix,
    z.output<TArgs>,
    z.output<TSnapshot>,
    z.output<TDelta>,
    z.output<TLive>,
    z.output<TPage>
  >;
  args: TArgs;
  snapshot: TSnapshot;
  delta: TDelta;
  live: TLive;
  page?: TPage;
}) {
  return buildSyncSchemas({
    ...options,
    page: options.page ?? (SyncPageRequestSchema as z.ZodType as TPage),
  });
}

/** Request, response and update schemas for a collection resource. Updates carry deltas. */
export function defineSyncCollectionSchemas<
  TPrefix extends string,
  TArgs extends z.ZodType,
  TItem extends z.ZodType,
  TMeta extends z.ZodType = z.ZodNull,
>(options: {
  resource: SyncCollectionDescriptor<TPrefix, z.output<TArgs>, z.output<TItem>, z.output<TMeta>>;
  args: TArgs;
  item: TItem;
  /** Collections without metadata send `meta: null`. */
  meta?: TMeta;
}) {
  const { resource, args, item } = options;
  const meta = options.meta ?? (z.null() as z.ZodType as TMeta);
  const upserts = z.array(versionedItemSchema(item));
  const delta = z.object({
    upserts,
    removals: z.array(VersionedRemovalSchema),
    meta: meta.optional(),
  });
  return buildSyncSchemas({
    resource,
    args,
    snapshot: z.object({ items: upserts, meta }),
    delta,
    live: delta,
    page: SyncPageRequestSchema satisfies z.ZodType<SyncPageRequest>,
  });
}

/** Request and response schemas for a transaction target. */
export function defineSyncTransactionSchemas<
  TPrefix extends string,
  TArgs extends z.ZodType,
  TIntent extends z.ZodType,
>(options: {
  transaction: SyncTransactionDescriptor<TPrefix, z.output<TArgs>, z.output<TIntent>>;
  args: TArgs;
  intent: TIntent;
}) {
  const { transaction, args, intent } = options;
  return {
    request: z.object({
      type: z.literal(transaction.requestType),
      requestId: z.string(),
      clientId: z.string(),
      transactionId: syncId(),
      baseSyncId: syncId().optional(),
      args,
      intent,
    }),
    response: z.object({
      type: z.literal(transaction.responseType),
      payload: z.object({
        requestId: z.string(),
        transactionId: syncId(),
        status: SyncTransactionStatusSchema,
        syncId: syncId().nullable(),
        error: SyncErrorEnvelopeSchema.nullable(),
      }),
    }),
  };
}
