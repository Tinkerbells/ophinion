/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

export {
  type CollectionReducer,
  type CollectionState,
  createCollectionReducer,
} from './collection-reducer.js';
export type { SyncReducer } from './reducer.js';
export {
  MAX_PENDING_BYTES,
  MAX_PENDING_FRAMES,
  PendingFrameQueue,
  PendingHoldOverflowError,
  createPendingHoldError,
  pendingFrameBytes,
  type PendingHoldOptions,
} from './pending-hold.js';
export {
  DEFAULT_PERSISTENCE_ENTRIES,
  createMemorySyncPersistence,
  type MemorySyncPersistenceOptions,
  type PersistedSyncState,
  type SyncPersistence,
} from './persistence.js';
export {
  DEFAULT_PERSISTENT_CACHE_MAX_BYTES,
  DEFAULT_PERSISTENT_CACHE_MAX_ENTRIES,
  PERSISTENT_CACHE_KEY_PREFIX,
  PERSISTENT_CACHE_VERSION,
  createDaemonMemoryPersistence,
  createPersistentSyncPersistence,
  normalizeDaemonId,
  partitionPrefixOf,
  type AsyncKeyValueStorage,
  type DaemonMemoryFallbackOptions,
  type ManagedSyncPersistence,
  type PersistedStateSanitizer,
  type PersistentSyncPersistenceOptions,
} from './persistent-persistence.js';
export { RetryPolicy, type RetryPolicyOptions, type RetryScheduler } from './backoff.js';
export {
  DEFAULT_MAX_REJECTED,
  OptimisticOverlayStore,
  type OverlayProjection,
  type OverlayReconcileMeta,
  type OverlayStoreOptions,
  type SyncOptimisticHandle,
  type SyncOptimisticOverlay,
} from './overlays.js';
export {
  SyncRpcError,
  type SyncHost,
  type SyncRequestMessage,
  type SyncRequestOptions,
  type SyncSubscription,
  type SyncSubscriptionObserver,
} from './host.js';
export {
  SyncPartition,
  partitionKeyOf,
  reducerForResource,
  toEnvelope,
  type AnySyncReducer,
  type PartitionOptions,
  type SyncSnapshot,
  type SyncStatus,
  type SyncStore,
  type SyncStoreOptions,
  type SyncStreamStoreOptions,
  type SyncView,
} from './partition.js';
export {
  SyncedStoreRegistry,
  type SyncBackoff,
  type SyncedStoreRegistryOptions,
} from './registry.js';
export {
  SyncTransactionClient,
  type SubmitTransactionInput,
  type SyncTransactionClientOptions,
  type SyncTransactionResult,
} from './transactions.js';
