// Bounded, daemon-scoped cache for provider-type metadata. Versioned stored shape, serialized
// writes, corrupt/oversized recovery and metadata validation; no secrets travel in metadata.

import type { ProviderTypesResult } from '@ophinion/protocol/llm';
import { normalizeDaemonId, type AsyncKeyValueStorage } from '../sync/index.js';
import { parseProviderTypesResult } from './validation.js';

export const PROVIDER_TYPES_CACHE_VERSION = 1;
export const PROVIDER_TYPES_CACHE_KEY_PREFIX = '@ophinion/provider-types/v1';
export const DEFAULT_PROVIDER_TYPES_MAX_BYTES = 256 * 1024;

export interface ProviderTypesCacheOptions {
  readonly storage: AsyncKeyValueStorage;
  /** Stable daemon identity; cache entries never cross identities. */
  readonly daemonId: string;
  readonly maxBytes?: number;
  readonly now?: () => number;
  readonly onError?: (error: unknown, context: string) => void;
}

export interface ProviderTypesCache {
  load(): Promise<ProviderTypesResult | null>;
  save(result: ProviderTypesResult): Promise<void>;
  clear(): Promise<void>;
  flush(): Promise<void>;
}

interface StoredProviderTypes {
  version: typeof PROVIDER_TYPES_CACHE_VERSION;
  daemonId: string;
  writtenAt: number;
  result: ProviderTypesResult;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

function parseStoredProviderTypes(raw: string, daemonId: string): ProviderTypesResult | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (parsed.version !== PROVIDER_TYPES_CACHE_VERSION) return null;
  if (parsed.daemonId !== daemonId) return null;
  if (
    typeof parsed.writtenAt !== 'number' ||
    !Number.isFinite(parsed.writtenAt) ||
    parsed.writtenAt < 0
  ) {
    return null;
  }
  try {
    const result = parseProviderTypesResult(parsed.result, 'provider types cache');
    if (result.daemonId !== undefined && result.daemonId !== daemonId) return null;
    return result;
  } catch {
    return null;
  }
}

/** Creates a bounded daemon-scoped provider-type metadata cache over injected storage. */
export function createProviderTypesCache(options: ProviderTypesCacheOptions): ProviderTypesCache {
  const daemonId = normalizeDaemonId(options.daemonId);
  if (daemonId === null) {
    throw new RangeError('Provider types cache requires a bounded non-empty daemonId');
  }
  const maxBytes = options.maxBytes ?? DEFAULT_PROVIDER_TYPES_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new RangeError('Provider types cache maxBytes must be a positive integer');
  }
  const storage = options.storage;
  const now = options.now ?? Date.now;
  const key = `${PROVIDER_TYPES_CACHE_KEY_PREFIX}/${encodeURIComponent(daemonId)}`;
  let queue: Promise<void> = Promise.resolve();

  const report = (error: unknown, context: string): void => {
    options.onError?.(error, context);
  };

  const runSerialized = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = queue.then(operation);
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  return {
    load() {
      return runSerialized(async () => {
        const raw = await storage.getItem(key);
        if (raw === null) return null;
        if (utf8Bytes(raw) > maxBytes) {
          await storage.removeItem(key);
          report(
            new RangeError('Cached provider types exceed the byte bound'),
            'provider types cache',
          );
          return null;
        }
        const result = parseStoredProviderTypes(raw, daemonId);
        if (!result) {
          await storage.removeItem(key);
          report(
            new Error('Cached provider types are corrupt or unsupported'),
            'provider types cache',
          );
          return null;
        }
        return result;
      });
    },

    save(result) {
      return runSerialized(async () => {
        let sanitized: ProviderTypesResult;
        try {
          sanitized = parseProviderTypesResult(result, 'provider types cache');
        } catch (error) {
          report(error, 'provider types cache save');
          return;
        }
        if (sanitized.daemonId !== undefined && sanitized.daemonId !== daemonId) {
          report(
            new Error('Provider types metadata belongs to another daemon identity'),
            'provider types cache save',
          );
          return;
        }
        const record: StoredProviderTypes = {
          version: PROVIDER_TYPES_CACHE_VERSION,
          daemonId,
          writtenAt: now(),
          result: sanitized,
        };
        const serialized = JSON.stringify(record);
        if (utf8Bytes(serialized) > maxBytes) {
          report(
            new RangeError('Provider types cache exceeds the byte bound'),
            'provider types cache',
          );
          return;
        }
        await storage.setItem(key, serialized);
      });
    },

    clear() {
      return runSerialized(async () => {
        await storage.removeItem(key);
      });
    },

    async flush() {
      await queue;
    },
  };
}
