/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

// Adapted from Paseo's sync registry: bounded persistence contract and memory LRU.

import type { SyncCursor } from '@ophinion/protocol/sync/descriptor';

/** What a cache keeps for a partition between subscriptions and across restarts. */
export interface PersistedSyncState<TState = unknown> {
  cursor: SyncCursor;
  state: TState;
  hasOlder: boolean;
  startSyncId?: number;
}

/** Stores state between subscriptions. Loads may be synchronous so cached data shows at once. */
export interface SyncPersistence<TState = unknown> {
  load(key: string): PersistedSyncState<TState> | null | Promise<PersistedSyncState<TState> | null>;
  save(key: string, value: PersistedSyncState<TState>): void | Promise<void>;
  delete(key: string): void | Promise<void>;
}

export const DEFAULT_PERSISTENCE_ENTRIES = 64;

export interface MemorySyncPersistenceOptions {
  maxEntries?: number;
  /** Reports save/delete failures. Without it, failures propagate to the caller. */
  onError?: (error: unknown, context: string) => void;
}

/**
 * Keeps the most recently used partitions in memory (Map insertion order = LRU). Only the
 * authoritative view passed by the registry is stored; overlays never reach this layer.
 */
export function createMemorySyncPersistence<TState = unknown>(
  options: MemorySyncPersistenceOptions | number = {},
): SyncPersistence<TState> {
  const resolved = typeof options === 'number' ? { maxEntries: options } : options;
  const maxEntries = resolved.maxEntries ?? DEFAULT_PERSISTENCE_ENTRIES;
  if (!Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new Error(`Memory sync persistence maxEntries must be a positive integer`);
  }
  const onError = resolved.onError;
  const saved = new Map<string, PersistedSyncState<TState>>();
  const report = (error: unknown, context: string): void => {
    if (!onError) throw error;
    onError(error, context);
  };
  return {
    load: (key) => {
      const value = saved.get(key);
      if (value === undefined) return null;
      saved.delete(key);
      saved.set(key, value);
      return value;
    },
    save: (key, value) => {
      try {
        saved.delete(key);
        saved.set(key, value);
        while (saved.size > maxEntries) {
          const oldest = saved.keys().next().value;
          if (oldest === undefined) break;
          saved.delete(oldest);
        }
      } catch (error) {
        report(error, `persist save ${key}`);
      }
    },
    delete: (key) => {
      try {
        saved.delete(key);
      } catch (error) {
        report(error, `persist delete ${key}`);
      }
    },
  };
}
