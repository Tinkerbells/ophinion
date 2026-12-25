/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

export { SyncSequencer } from './sequencer.js';
export {
  VersionedCollection,
  type CollectionChanges,
  type CollectionRead,
  type CollectionSnapshotReason,
  type PublishedChange,
  type VersionedCollectionOptions,
  type VersionedValue,
} from './versioned-collection.js';
export {
  createMemoryCollectionBackend,
  type CollectionSourceState,
  type MemoryCollectionBackend,
  type MemoryCollectionBackendOptions,
  type MemoryCollectionPublishOptions,
} from './memory-collection.js';
export {
  createInMemorySyncDelivery,
  type InMemorySyncDelivery,
  type InMemorySyncDeliveryOptions,
  type SyncDelivery,
  type SyncDeliveryBeginOptions,
  type SyncDeliveryMessage,
  type SyncDeliveryOwner,
} from './delivery.js';
export {
  handleSyncRequest,
  type HandleSyncRequestOptions,
  type SyncBackend,
  type SyncLiveFrame,
  type SyncReadResult,
} from './handler.js';
export {
  createSyncTransactionCoordinator,
  createSyncTransactionHandler,
  transactionBindingFingerprint,
  type SyncTransactionCommitContext,
  type SyncTransactionCommitIdentity,
  type SyncTransactionCommitResult,
  type SyncTransactionCoordinator,
  type SyncTransactionCoordinatorOptions,
  type SyncTransactionEnvelope,
  type SyncTransactionHandler,
  type SyncTransactionHandlerOptions,
  type SyncTransactionReceiptResolver,
  type SyncTransactionReplayQuery,
  type SyncTransactionReplayResult,
  type SyncTransactionRouteOptions,
  type TransactionBindingInput,
} from './transaction-handler.js';
export {
  errorToSyncErrorEnvelope,
  SyncDomainError,
  toInternalErrorEnvelope,
  toSyncErrorEnvelope,
  type SyncDomainErrorInit,
} from './errors.js';
