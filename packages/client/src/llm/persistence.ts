// LLM provider partition persistence: allowlisted to provider snapshots/catalogs, scoped by the
// daemon identity and sanitized to non-secret display fields before anything reaches storage.

import type { ProviderConfigSnapshot } from '@ophinion/protocol/llm';
import type { CollectionState } from '../sync/index.js';
import {
  createDaemonMemoryPersistence,
  createPersistentSyncPersistence,
  normalizeDaemonId,
  partitionPrefixOf,
  type AsyncKeyValueStorage,
  type ManagedSyncPersistence,
  type PersistedSyncState,
} from '../sync/index.js';
import { sanitizeProviderSnapshotForCache } from './validation.js';

export const LLM_PERSISTENT_PARTITIONS = ['llm.providers'] as const;

export interface LlmProviderSyncPersistenceOptions {
  readonly storage: AsyncKeyValueStorage;
  /** Missing or unusable identity falls back to a connection-scoped in-memory cache. */
  readonly daemonId?: string | null;
  readonly maxBytes?: number;
  readonly maxEntries?: number;
  readonly now?: () => number;
  readonly onError?: (error: unknown, context: string) => void;
}

function providerCollectionState(value: unknown): CollectionState<ProviderConfigSnapshot, null> {
  if (typeof value !== 'object' || value === null || !('items' in value)) {
    throw new Error('Provider partition state is malformed');
  }
  const itemsValue = value.items;
  if (!Array.isArray(itemsValue)) throw new Error('Provider partition items are malformed');
  const items = itemsValue.map((entry) => sanitizeProviderSnapshotForCache(entry));
  const byId = new Map<string, ProviderConfigSnapshot>();
  for (const item of items) byId.set(item.id, item);
  return { items, byId, meta: null };
}

function sanitizeLlmPersistedState(
  partitionKey: string,
  persisted: PersistedSyncState<unknown>,
): PersistedSyncState<unknown> {
  if (partitionPrefixOf(partitionKey) !== 'llm.providers') return persisted;
  const state = providerCollectionState(persisted.state);
  return {
    cursor: { epoch: persisted.cursor.epoch, afterSyncId: persisted.cursor.afterSyncId },
    state,
    hasOlder: persisted.hasOlder,
    ...(persisted.startSyncId !== undefined ? { startSyncId: persisted.startSyncId } : {}),
  };
}

/**
 * Creates the LLM provider `SyncPersistence`: persistent and daemon-scoped when identity is known,
 * memory-only and connection-scoped when an older daemon exposes no identity. Non-allowlisted
 * partitions handled by the same registry fall back to memory inside the persistent adapter.
 */
export function createLlmProviderSyncPersistence(
  options: LlmProviderSyncPersistenceOptions,
): ManagedSyncPersistence {
  const daemonId = normalizeDaemonId(options.daemonId);
  if (daemonId === null) {
    return createDaemonMemoryPersistence({
      sanitizeState: sanitizeLlmPersistedState,
      ...(options.maxEntries !== undefined ? { maxEntries: options.maxEntries } : {}),
      ...(options.onError ? { onError: options.onError } : {}),
    });
  }
  return createPersistentSyncPersistence({
    storage: options.storage,
    daemonId,
    allowedPartitions: LLM_PERSISTENT_PARTITIONS,
    sanitizeState: sanitizeLlmPersistedState,
    ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
    ...(options.maxEntries !== undefined ? { maxEntries: options.maxEntries } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.onError ? { onError: options.onError } : {}),
  });
}
