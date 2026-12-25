import { describe, expect, test } from 'vitest';
import {
  PERSISTENT_CACHE_KEY_PREFIX,
  createDaemonMemoryPersistence,
  createPersistentSyncPersistence,
  partitionPrefixOf,
} from './index.js';
import type { PersistedSyncState } from './index.js';
import { MemoryKeyValueStorage } from './test-utils/memory-storage.js';

const DAEMON_A = 'daemon-identity-aaaaaaaaaaaa';
const DAEMON_B = 'daemon-identity-bbbbbbbbbbbb';
const providerKey = JSON.stringify(['llm.providers', 'global']);
const permissionKey = JSON.stringify(['llm.permissions', 'global']);

function collectionState(id: string, text = 'x'): PersistedSyncState<unknown> {
  return {
    cursor: { epoch: 'e1', afterSyncId: 3 },
    state: {
      items: [{ id, text }],
      byId: new Map([[id, { id, text }]]),
      meta: null,
    },
    hasOlder: false,
    startSyncId: 1,
  };
}

function recordKey(daemonId: string, partition: string): string {
  return `${PERSISTENT_CACHE_KEY_PREFIX}/${encodeURIComponent(daemonId)}/record/${encodeURIComponent(partition)}`;
}

describe('createPersistentSyncPersistence', () => {
  test('round-trips collection Map state and keeps non-allowlisted partitions memory-only', async () => {
    const storage = new MemoryKeyValueStorage();
    const persistence = createPersistentSyncPersistence({
      storage,
      daemonId: DAEMON_A,
      allowedPartitions: ['llm.providers'],
    });
    expect(persistence.persistent).toBe(true);
    expect(partitionPrefixOf(providerKey)).toBe('llm.providers');
    expect(partitionPrefixOf(permissionKey)).toBe('llm.permissions');

    const saved = collectionState('provider-a');
    await persistence.save(providerKey, saved);
    await persistence.save(permissionKey, collectionState('permission-a'));
    await persistence.flush();

    const restored = createPersistentSyncPersistence({
      storage,
      daemonId: DAEMON_A,
      allowedPartitions: ['llm.providers'],
    });
    const loaded = await restored.load(providerKey);
    expect(loaded?.cursor).toEqual({ epoch: 'e1', afterSyncId: 3 });
    expect(loaded?.hasOlder).toBe(false);
    expect(loaded?.startSyncId).toBe(1);
    const state = loaded?.state as {
      items: Array<{ id: string }>;
      byId: Map<string, { id: string }>;
      meta: null;
    };
    expect(state.items).toEqual([{ id: 'provider-a', text: 'x' }]);
    expect(state.byId).toBeInstanceOf(Map);
    expect(state.byId.get('provider-a')).toEqual({ id: 'provider-a', text: 'x' });

    // Non-allowlisted partition never reaches storage and does not survive a restart.
    expect(storage.entries.has(recordKey(DAEMON_A, permissionKey))).toBe(false);
    expect(await restored.load(permissionKey)).toBeNull();
    expect(await persistence.load(permissionKey)).not.toBeNull();
    expect(Array.from(storage.entries.keys()).some((key) => key.includes('permissions'))).toBe(
      false,
    );

    await restored.delete(providerKey);
    await restored.flush();
    expect(storage.entries.has(recordKey(DAEMON_A, providerKey))).toBe(false);
  });

  test('bounds entries and bytes, evicting the oldest records first and rejecting oversized records', async () => {
    const storage = new MemoryKeyValueStorage();
    let now = 1_000;
    const errors: Array<{ error: unknown; context: string }> = [];
    const persistence = createPersistentSyncPersistence({
      storage,
      daemonId: DAEMON_A,
      allowedPartitions: ['llm.providers'],
      maxEntries: 2,
      maxBytes: 4_096,
      now: () => now,
      onError: (error, context) => errors.push({ error, context }),
    });
    const secondKey = JSON.stringify(['llm.providers', 'second']);
    const thirdKey = JSON.stringify(['llm.providers', 'third']);
    await persistence.save(providerKey, collectionState('one'));
    now += 1;
    await persistence.save(secondKey, collectionState('two'));
    now += 1;
    await persistence.save(thirdKey, collectionState('three'));
    await persistence.flush();
    const indexRaw = storage.entries.get(
      `${PERSISTENT_CACHE_KEY_PREFIX}/${encodeURIComponent(DAEMON_A)}/index`,
    );
    expect(indexRaw).toBeDefined();
    const index = JSON.parse(indexRaw ?? '{}') as {
      entries: Array<{ key: string; bytes: number; writtenAt: number }>;
    };
    expect(index.entries).toHaveLength(2);
    expect(index.entries.map((entry) => entry.writtenAt)).toEqual([1_001, 1_002]);
    expect(await persistence.load(providerKey)).toBeNull();
    expect(await persistence.load(secondKey)).not.toBeNull();
    expect(await persistence.load(thirdKey)).not.toBeNull();
    expect(index.entries.reduce((total, entry) => total + entry.bytes, 0)).toBeLessThanOrEqual(
      4_096,
    );

    // A single record over the byte bound is not written and removes any previous value.
    const tight = createPersistentSyncPersistence({
      storage: new MemoryKeyValueStorage(),
      daemonId: DAEMON_A,
      allowedPartitions: ['llm.providers'],
      maxBytes: 200,
      onError: (error, context) => errors.push({ error, context }),
    });
    await tight.save(providerKey, collectionState('too-big', 'x'.repeat(1_000)));
    await tight.flush();
    expect(await tight.load(providerKey)).toBeNull();
    expect(errors.some((entry) => entry.error instanceof RangeError)).toBe(true);
  });

  test('serializes concurrent writes and keeps the index consistent', async () => {
    const storage = new MemoryKeyValueStorage();
    const persistence = createPersistentSyncPersistence({
      storage,
      daemonId: DAEMON_A,
      allowedPartitions: ['llm.providers'],
      now: () => 5_000,
    });
    storage.hold();
    const otherKey = JSON.stringify(['llm.providers', 'second']);
    const first = persistence.save(providerKey, collectionState('old', 'first'));
    const second = persistence.save(providerKey, collectionState('new', 'second'));
    const third = persistence.save(otherKey, collectionState('other', 'third'));
    await Promise.resolve();
    expect(storage.activeOperations).toBe(1);
    storage.releaseAll();
    await Promise.all([first, second, third]);
    await persistence.flush();
    expect(storage.maxActiveOperations).toBe(1);
    const loaded = await persistence.load(providerKey);
    const state = loaded?.state as { items: Array<{ id: string; text: string }> };
    expect(state.items).toEqual([{ id: 'new', text: 'second' }]);
    const index = JSON.parse(
      storage.entries.get(`${PERSISTENT_CACHE_KEY_PREFIX}/${encodeURIComponent(DAEMON_A)}/index`) ??
        '{}',
    ) as { entries: Array<{ key: string }> };
    expect(index.entries.map((entry) => entry.key).sort()).toEqual(
      [recordKey(DAEMON_A, providerKey), recordKey(DAEMON_A, otherKey)].sort(),
    );
  });

  test('recovers from corrupt, unsupported, oversized and index-mismatched records', async () => {
    const storage = new MemoryKeyValueStorage();
    const errors: string[] = [];
    const key = recordKey(DAEMON_A, providerKey);
    storage.entries.set(key, '{not-json');
    let persistence = createPersistentSyncPersistence({
      storage,
      daemonId: DAEMON_A,
      allowedPartitions: ['llm.providers'],
      onError: (_error, context) => errors.push(context),
    });
    await expect(persistence.load(providerKey)).resolves.toBeNull();
    expect(storage.entries.has(key)).toBe(false);

    storage.entries.set(
      key,
      JSON.stringify({ version: 99, daemonId: DAEMON_A, partition: providerKey }),
    );
    await expect(persistence.load(providerKey)).resolves.toBeNull();
    expect(storage.entries.has(key)).toBe(false);

    storage.entries.set(
      key,
      JSON.stringify({
        version: 1,
        daemonId: DAEMON_A,
        partition: providerKey,
        writtenAt: 10,
        persisted: { cursor: { epoch: 'e1', afterSyncId: -1 }, state: {}, hasOlder: false },
      }),
    );
    await expect(persistence.load(providerKey)).resolves.toBeNull();
    expect(storage.entries.has(key)).toBe(false);

    // A valid record with an unsupported stored index is still recovered by reconciliation.
    await persistence.save(providerKey, collectionState('ok'));
    await persistence.flush();
    storage.entries.set(
      `${PERSISTENT_CACHE_KEY_PREFIX}/${encodeURIComponent(DAEMON_A)}/index`,
      JSON.stringify({ version: 99, entries: [] }),
    );
    persistence = createPersistentSyncPersistence({
      storage,
      daemonId: DAEMON_A,
      allowedPartitions: ['llm.providers'],
      onError: (_error, context) => errors.push(context),
    });
    expect(await persistence.load(providerKey)).not.toBeNull();

    // A record exceeding the byte bound is evicted during startup reconciliation.
    const smallStorage = new MemoryKeyValueStorage();
    const small = createPersistentSyncPersistence({
      storage: smallStorage,
      daemonId: DAEMON_A,
      allowedPartitions: ['llm.providers'],
      maxBytes: 2_048,
    });
    await small.save(providerKey, collectionState('ok'));
    await small.flush();
    const rawKey = recordKey(DAEMON_A, providerKey);
    const rawRecord = JSON.parse(smallStorage.entries.get(rawKey) ?? '{}') as Record<
      string,
      unknown
    >;
    rawRecord.persisted = { ...(rawRecord.persisted as object), padding: 'x'.repeat(3_000) };
    smallStorage.entries.set(rawKey, JSON.stringify(rawRecord));
    const reopened = createPersistentSyncPersistence({
      storage: smallStorage,
      daemonId: DAEMON_A,
      allowedPartitions: ['llm.providers'],
      maxBytes: 2_048,
    });
    expect(await reopened.load(providerKey)).toBeNull();
    expect(smallStorage.entries.has(rawKey)).toBe(false);
  });

  test('evicts non-allowlisted partitions during reconciliation and rejects oversized records on load', async () => {
    const storage = new MemoryKeyValueStorage();
    const wide = createPersistentSyncPersistence({
      storage,
      daemonId: DAEMON_A,
      allowedPartitions: ['llm.providers', 'llm.permissions'],
    });
    await wide.save(providerKey, collectionState('provider'));
    await wide.save(permissionKey, collectionState('permission'));
    await wide.flush();
    expect(storage.entries.has(recordKey(DAEMON_A, permissionKey))).toBe(true);

    const narrow = createPersistentSyncPersistence({
      storage,
      daemonId: DAEMON_A,
      allowedPartitions: ['llm.providers'],
    });
    expect(await narrow.load(providerKey)).not.toBeNull();
    expect(storage.entries.has(recordKey(DAEMON_A, permissionKey))).toBe(false);

    const errors: string[] = [];
    const bounded = createPersistentSyncPersistence({
      storage,
      daemonId: DAEMON_A,
      allowedPartitions: ['llm.providers'],
      maxBytes: 1_024,
      onError: (_error, context) => errors.push(context),
    });
    await bounded.save(providerKey, collectionState('small'));
    await bounded.flush();
    const rawKey = recordKey(DAEMON_A, providerKey);
    storage.entries.set(
      rawKey,
      JSON.stringify({
        version: 1,
        daemonId: DAEMON_A,
        partition: providerKey,
        writtenAt: 10,
        persisted: {
          cursor: { epoch: 'e1', afterSyncId: 1 },
          state: { items: [{ id: 'huge', text: 'x'.repeat(3_000) }], byId: {}, meta: null },
          hasOlder: false,
        },
      }),
    );
    await expect(bounded.load(providerKey)).resolves.toBeNull();
    expect(storage.entries.has(rawKey)).toBe(false);
    expect(errors.some((context) => context.includes('persist load'))).toBe(true);
  });

  test('isolates daemon identities sharing storage and falls back to memory without identity', async () => {
    const storage = new MemoryKeyValueStorage();
    const persistenceA = createPersistentSyncPersistence({
      storage,
      daemonId: DAEMON_A,
      allowedPartitions: ['llm.providers'],
    });
    const persistenceB = createPersistentSyncPersistence({
      storage,
      daemonId: DAEMON_B,
      allowedPartitions: ['llm.providers'],
    });
    await persistenceA.save(providerKey, collectionState('from-a'));
    await persistenceB.save(providerKey, collectionState('from-b'));
    await Promise.all([persistenceA.flush(), persistenceB.flush()]);
    const stateA = (await persistenceA.load(providerKey))?.state as {
      items: Array<{ id: string }>;
    };
    const stateB = (await persistenceB.load(providerKey))?.state as {
      items: Array<{ id: string }>;
    };
    expect(stateA.items[0]?.id).toBe('from-a');
    expect(stateB.items[0]?.id).toBe('from-b');
    await persistenceA.delete(providerKey);
    await persistenceA.flush();
    expect(await persistenceA.load(providerKey)).toBeNull();
    expect(await persistenceB.load(providerKey)).not.toBeNull();

    const memory = createDaemonMemoryPersistence();
    expect(memory.persistent).toBe(false);
    await memory.save(providerKey, collectionState('memory-only'));
    expect(await memory.load(providerKey)).not.toBeNull();
    await memory.flush();
    expect(storage.entries.has(recordKey(DAEMON_A, providerKey))).toBe(false);
  });
});
