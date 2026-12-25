/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef:
 * packages/app/src/data/provider-snapshot-cache.ts (versioned bounded index, oldest-first byte
 * eviction, serialized writes and corrupt-record recovery adapted to the SyncPersistence seam).
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

// Injected async key-value persistence for `SyncPartition`. Versioned records, daemon-scoped keys,
// an allowlist of persistent partitions, a byte-bounded oldest-first index and serialized
// operations. Other partitions stay memory-only so offline sync remains out of v1.

import type { PersistedSyncState, SyncPersistence } from './persistence.js';
import { createMemorySyncPersistence } from './persistence.js';

export const PERSISTENT_CACHE_VERSION = 1;
export const PERSISTENT_CACHE_KEY_PREFIX = '@ophinion/client-sync/v1';
export const DEFAULT_PERSISTENT_CACHE_MAX_BYTES = 4 * 1024 * 1024;
export const DEFAULT_PERSISTENT_CACHE_MAX_ENTRIES = 64;

const MAP_MARKER = '__ophinionSyncMap';

/** The subset of AsyncStorage the adapter needs; inject a test double or the real storage. */
export interface AsyncKeyValueStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  getAllKeys(): Promise<readonly string[]>;
}

export interface ManagedSyncPersistence<TState = unknown> extends SyncPersistence<TState> {
  /** Waits for every serialized load/save/delete queued so far. */
  flush(): Promise<void>;
  /** False when the adapter fell back to connection-scoped memory (missing daemon identity). */
  readonly persistent: boolean;
}

export type PersistedStateSanitizer = (
  partitionKey: string,
  state: PersistedSyncState<unknown>,
) => PersistedSyncState<unknown>;

export interface PersistentSyncPersistenceOptions {
  readonly storage: AsyncKeyValueStorage;
  /** Stable daemon identity; the cache scope. Must be a bounded non-empty string. */
  readonly daemonId: string;
  /** Partition prefixes persisted to storage; the rest stay memory-only. */
  readonly allowedPartitions?: readonly string[];
  /** Returns the sanitized authoritative state; throws to reject a corrupted/malformed update. */
  readonly sanitizeState?: PersistedStateSanitizer;
  readonly maxBytes?: number;
  readonly maxEntries?: number;
  readonly now?: () => number;
  readonly onError?: (error: unknown, context: string) => void;
}

interface CacheIndexEntry {
  key: string;
  partition: string;
  bytes: number;
  writtenAt: number;
}

interface StoredRecord {
  version: typeof PERSISTENT_CACHE_VERSION;
  daemonId: string;
  partition: string;
  writtenAt: number;
  persisted: PersistedSyncState<unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** Accepts a non-empty bounded identity string; malformed or missing values fall back safely. */
export function normalizeDaemonId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value.length === 0 || value.length > 128 || value.trim().length === 0) return null;
  return value;
}

export function partitionPrefixOf(key: string): string | null {
  try {
    const parsed: unknown = JSON.parse(key);
    if (Array.isArray(parsed) && typeof parsed[0] === 'string' && parsed[0].length > 0) {
      return parsed[0];
    }
  } catch {
    return null;
  }
  return null;
}

function isPersistedSyncState(value: unknown): value is PersistedSyncState<unknown> {
  if (!isRecord(value)) return false;
  const cursor = value.cursor;
  if (!isRecord(cursor)) return false;
  if (typeof cursor.epoch !== 'string') return false;
  if (!isNonNegativeSafeInteger(cursor.afterSyncId)) return false;
  if (typeof value.hasOlder !== 'boolean') return false;
  if (value.startSyncId !== undefined && !isNonNegativeSafeInteger(value.startSyncId)) {
    return false;
  }
  return Object.hasOwn(value, 'state');
}

function encodeMapReplacer(_key: string, value: unknown): unknown {
  if (!(value instanceof Map)) return value;
  const entries: Array<[unknown, unknown]> = [];
  for (const [entryKey, entryValue] of value.entries()) entries.push([entryKey, entryValue]);
  return { [MAP_MARKER]: true, entries };
}

function reviveMap(value: unknown): unknown {
  if (!isRecord(value) || value[MAP_MARKER] !== true) return value;
  if (!Array.isArray(value.entries)) throw new Error('Corrupt map marker');
  const map = new Map<string, unknown>();
  for (const entry of value.entries) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string') {
      throw new Error('Corrupt map entry');
    }
    map.set(entry[0], entry[1]);
  }
  return map;
}

function parseJson(text: string): unknown {
  return JSON.parse(text, (_key, value: unknown) => reviveMap(value));
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

function oldestFirst(left: CacheIndexEntry, right: CacheIndexEntry): number {
  if (left.writtenAt !== right.writtenAt) return left.writtenAt - right.writtenAt;
  if (left.key === right.key) return 0;
  return left.key < right.key ? -1 : 1;
}

function parseStoredRecord(raw: string, daemonId: string, partition: string): StoredRecord | null {
  let parsed: unknown;
  try {
    parsed = parseJson(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (parsed.version !== PERSISTENT_CACHE_VERSION) return null;
  if (parsed.daemonId !== daemonId || parsed.partition !== partition) return null;
  if (
    typeof parsed.writtenAt !== 'number' ||
    !Number.isFinite(parsed.writtenAt) ||
    parsed.writtenAt < 0
  ) {
    return null;
  }
  if (!isPersistedSyncState(parsed.persisted)) return null;
  return {
    version: PERSISTENT_CACHE_VERSION,
    daemonId,
    partition,
    writtenAt: parsed.writtenAt,
    persisted: parsed.persisted,
  };
}

function boundEntries(
  entries: readonly CacheIndexEntry[],
  maxBytes: number,
  maxEntries: number,
): { retained: CacheIndexEntry[]; evicted: CacheIndexEntry[] } {
  const ordered = [...entries].sort(oldestFirst);
  let totalBytes = ordered.reduce((sum, entry) => sum + entry.bytes, 0);
  let firstRetained = 0;
  while (ordered.length - firstRetained > maxEntries || totalBytes > maxBytes) {
    const evicted = ordered[firstRetained];
    if (!evicted) break;
    totalBytes -= evicted.bytes;
    firstRetained += 1;
  }
  return { retained: ordered.slice(firstRetained), evicted: ordered.slice(0, firstRetained) };
}

/**
 * Persistent SyncPersistence scoped to one daemon identity. Reads/writes are serialized; every
 * stored value is validated and sanitized; corrupt/unsupported records are removed safely and
 * eviction drops the oldest records first within the byte and entry bounds.
 */
export function createPersistentSyncPersistence(
  options: PersistentSyncPersistenceOptions,
): ManagedSyncPersistence<unknown> {
  const daemonId = normalizeDaemonId(options.daemonId);
  if (daemonId === null) {
    throw new RangeError('Persistent sync persistence requires a bounded non-empty daemonId');
  }
  const maxBytes = options.maxBytes ?? DEFAULT_PERSISTENT_CACHE_MAX_BYTES;
  const maxEntries = options.maxEntries ?? DEFAULT_PERSISTENT_CACHE_MAX_ENTRIES;
  if (!isPositiveSafeInteger(maxBytes) || maxBytes < 1) {
    throw new RangeError('Persistent sync persistence maxBytes must be a positive integer');
  }
  if (!isPositiveSafeInteger(maxEntries)) {
    throw new RangeError('Persistent sync persistence maxEntries must be a positive integer');
  }
  const allowed = new Set(options.allowedPartitions ?? ['llm.providers']);
  const sanitizeState = options.sanitizeState;
  const now = options.now ?? Date.now;
  const storage = options.storage;
  const scopePrefix = `${PERSISTENT_CACHE_KEY_PREFIX}/${encodeURIComponent(daemonId)}/`;
  const indexKey = `${scopePrefix}index`;
  const recordPrefix = `${scopePrefix}record/`;
  const memory = createMemorySyncPersistence<unknown>({
    maxEntries,
    ...(options.onError ? { onError: options.onError } : {}),
  });

  let queue: Promise<void> = Promise.resolve();
  let index: CacheIndexEntry[] | null = null;
  let storedIndex: string | null = null;

  const report = (error: unknown, context: string): void => {
    options.onError?.(error, context);
  };

  const recordKeyOf = (partition: string): string =>
    `${recordPrefix}${encodeURIComponent(partition)}`;

  const partitionOfRecordKey = (key: string): string | null => {
    if (!key.startsWith(recordPrefix)) return null;
    try {
      const partition = decodeURIComponent(key.slice(recordPrefix.length));
      return partition.length > 0 ? partition : null;
    } catch {
      return null;
    }
  };

  const isAllowed = (partitionKey: string): boolean => {
    const prefix = partitionPrefixOf(partitionKey);
    return prefix !== null && allowed.has(prefix);
  };

  const sanitizePersisted = (
    partitionKey: string,
    persisted: PersistedSyncState<unknown>,
  ): PersistedSyncState<unknown> | null => {
    if (!isPersistedSyncState(persisted)) return null;
    if (!sanitizeState) return persisted;
    try {
      const sanitized = sanitizeState(partitionKey, persisted);
      return isPersistedSyncState(sanitized) ? sanitized : null;
    } catch {
      return null;
    }
  };

  const commitIndex = async (entries: CacheIndexEntry[]): Promise<void> => {
    const serialized = JSON.stringify({
      version: PERSISTENT_CACHE_VERSION,
      daemonId,
      entries,
    });
    if (serialized !== storedIndex) {
      await storage.setItem(indexKey, serialized);
      storedIndex = serialized;
    }
    index = entries;
  };

  const reconcile = async (): Promise<CacheIndexEntry[]> => {
    const allKeys = await storage.getAllKeys();
    const recordKeys = allKeys.filter((key) => key.startsWith(recordPrefix));
    const entries: CacheIndexEntry[] = [];
    const toRemove: string[] = [];
    for (const key of recordKeys) {
      const partition = partitionOfRecordKey(key);
      if (partition === null || !isAllowed(partition)) {
        toRemove.push(key);
        continue;
      }
      const raw = await storage.getItem(key);
      if (raw === null) continue;
      const bytes = utf8Bytes(key) + utf8Bytes(raw);
      if (bytes > maxBytes) {
        toRemove.push(key);
        continue;
      }
      const record = parseStoredRecord(raw, daemonId, partition);
      const persisted = record ? sanitizePersisted(partition, record.persisted) : null;
      if (!record || !persisted) {
        toRemove.push(key);
        continue;
      }
      entries.push({
        key,
        partition,
        bytes,
        writtenAt: record.writtenAt,
      });
    }
    const bounded = boundEntries(entries, maxBytes, maxEntries);
    for (const evicted of bounded.evicted) toRemove.push(evicted.key);
    const uniqueRemovals = Array.from(new Set(toRemove));
    for (const key of uniqueRemovals) await storage.removeItem(key);
    await commitIndex(bounded.retained);
    return bounded.retained;
  };

  const ensureIndex = async (): Promise<CacheIndexEntry[]> => {
    if (index !== null) return index;
    return reconcile();
  };

  const runSerialized = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = queue.then(operation);
    queue = result.then(
      () => undefined,
      () => {
        index = null;
        storedIndex = null;
      },
    );
    return result;
  };

  const removeFromIndex = async (entries: CacheIndexEntry[], key: string): Promise<void> => {
    if (!entries.some((entry) => entry.key === key)) return;
    await commitIndex(entries.filter((entry) => entry.key !== key));
  };

  return {
    persistent: true,

    async load(key) {
      if (!isAllowed(key)) return await memory.load(key);
      return runSerialized(async () => {
        const entries = await ensureIndex();
        const recordKey = recordKeyOf(key);
        const raw = await storage.getItem(recordKey);
        if (raw === null) {
          await removeFromIndex(entries, recordKey);
          return null;
        }
        if (utf8Bytes(recordKey) + utf8Bytes(raw) > maxBytes) {
          await storage.removeItem(recordKey);
          await removeFromIndex(entries, recordKey);
          report(
            new RangeError(`Persisted record for '${key}' exceeds the ${maxBytes} byte bound`),
            `persist load ${key}`,
          );
          return null;
        }
        const record = parseStoredRecord(raw, daemonId, key);
        const persisted = record ? sanitizePersisted(key, record.persisted) : null;
        if (!record || !persisted) {
          await storage.removeItem(recordKey);
          await removeFromIndex(entries, recordKey);
          return null;
        }
        return persisted;
      });
    },

    async save(key, value) {
      if (!isAllowed(key)) {
        await memory.save(key, value);
        return;
      }
      const sanitized = sanitizePersisted(key, value);
      if (!sanitized) {
        report(new Error(`Invalid persisted state for partition '${key}'`), `persist save ${key}`);
        return;
      }
      const writtenAt = now();
      const record: StoredRecord = {
        version: PERSISTENT_CACHE_VERSION,
        daemonId,
        partition: key,
        writtenAt,
        persisted: sanitized,
      };
      let serialized: string;
      try {
        serialized = JSON.stringify(record, (entryKey, entryValue) =>
          encodeMapReplacer(entryKey, entryValue),
        );
      } catch (error) {
        report(error, `persist save ${key}`);
        return;
      }
      const recordKey = recordKeyOf(key);
      const bytes = utf8Bytes(recordKey) + utf8Bytes(serialized);
      await runSerialized(async () => {
        const entries = await ensureIndex();
        const existing = entries.find((entry) => entry.key === recordKey);
        if (bytes > maxBytes) {
          if (existing) {
            await storage.removeItem(recordKey);
            await commitIndex(entries.filter((entry) => entry.key !== recordKey));
          }
          report(
            new RangeError(`Persisted record for '${key}' exceeds the ${maxBytes} byte bound`),
            `persist save ${key}`,
          );
          return;
        }
        const nextEntry: CacheIndexEntry = { key: recordKey, partition: key, bytes, writtenAt };
        const bounded = boundEntries(
          [...entries.filter((entry) => entry.key !== recordKey), nextEntry],
          maxBytes,
          maxEntries,
        );
        const retainNew = bounded.retained.some((entry) => entry.key === recordKey);
        for (const evicted of bounded.evicted) {
          if (evicted.key !== recordKey) await storage.removeItem(evicted.key);
        }
        if (!retainNew) {
          if (existing) await storage.removeItem(recordKey);
          await commitIndex(bounded.retained);
          return;
        }
        await storage.setItem(recordKey, serialized);
        await commitIndex(bounded.retained);
      });
    },

    async delete(key) {
      if (!isAllowed(key)) {
        await memory.delete(key);
        return;
      }
      await runSerialized(async () => {
        const entries = await ensureIndex();
        const recordKey = recordKeyOf(key);
        await storage.removeItem(recordKey);
        await removeFromIndex(entries, recordKey);
      });
    },

    async flush() {
      await queue;
    },
  };
}

export interface DaemonMemoryFallbackOptions {
  readonly maxEntries?: number;
  readonly sanitizeState?: PersistedStateSanitizer;
  readonly onError?: (error: unknown, context: string) => void;
}

/** Connection-scoped in-memory fallback used when the daemon exposes no usable identity. */
export function createDaemonMemoryPersistence(
  options: DaemonMemoryFallbackOptions = {},
): ManagedSyncPersistence<unknown> {
  const memory = createMemorySyncPersistence<unknown>({
    ...(options.maxEntries !== undefined ? { maxEntries: options.maxEntries } : {}),
    ...(options.onError ? { onError: options.onError } : {}),
  });
  const report = (error: unknown, context: string): void => {
    options.onError?.(error, context);
  };
  const sanitize = (key: string, persisted: unknown): PersistedSyncState<unknown> | null => {
    if (!isPersistedSyncState(persisted)) return null;
    if (!options.sanitizeState) return persisted;
    try {
      const sanitized = options.sanitizeState(key, persisted);
      return isPersistedSyncState(sanitized) ? sanitized : null;
    } catch {
      return null;
    }
  };
  return {
    persistent: false,
    load: (key) => {
      const value = memory.load(key);
      if (value === null || value === undefined) return null;
      const sanitized = sanitize(key, value);
      if (sanitized === null) {
        memory.delete(key);
        report(new Error(`Invalid persisted state for partition '${key}'`), `persist load ${key}`);
        return null;
      }
      return sanitized;
    },
    save: (key, value) => {
      const sanitized = sanitize(key, value);
      if (sanitized === null) {
        report(new Error(`Invalid persisted state for partition '${key}'`), `persist save ${key}`);
        return;
      }
      memory.save(key, sanitized);
    },
    delete: (key) => memory.delete(key),
    flush: () => Promise.resolve(),
  };
}
