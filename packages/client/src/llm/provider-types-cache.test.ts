import { describe, expect, test } from 'vitest';
import type { ProviderTypesResult } from '@ophinion/protocol/llm';
import { MemoryKeyValueStorage } from '../sync/test-utils/memory-storage.js';
import {
  PROVIDER_TYPES_CACHE_KEY_PREFIX,
  createProviderTypesCache,
} from './provider-types-cache.js';

const DAEMON_A = 'daemon-identity-aaaaaaaaaaaa';
const DAEMON_B = 'daemon-identity-bbbbbbbbbbbb';

const result: ProviderTypesResult = {
  daemonId: DAEMON_A,
  types: [
    {
      type: 'omp',
      label: 'OMP',
      configFields: [
        { kind: 'command', key: 'command', label: 'Command', defaultValue: 'omp' },
        { kind: 'secret', key: 'apiKey', label: 'API key' },
      ],
    },
  ],
};

function keyFor(daemonId: string): string {
  return `${PROVIDER_TYPES_CACHE_KEY_PREFIX}/${encodeURIComponent(daemonId)}`;
}

describe('createProviderTypesCache', () => {
  test('round-trips daemon-scoped metadata and isolates daemon identities', async () => {
    const storage = new MemoryKeyValueStorage();
    const cacheA = createProviderTypesCache({ storage, daemonId: DAEMON_A });
    const cacheB = createProviderTypesCache({ storage, daemonId: DAEMON_B });
    await cacheA.save(result);
    await cacheA.flush();
    await expect(cacheA.load()).resolves.toEqual(result);
    await expect(cacheB.load()).resolves.toBeNull();
    await cacheB.save({ types: [{ type: 'ollama', label: 'Ollama', configFields: [] }] });
    await cacheB.flush();
    await expect(cacheA.load()).resolves.toEqual(result);
    await expect(cacheB.load()).resolves.toEqual({
      types: [{ type: 'ollama', label: 'Ollama', configFields: [] }],
    });
  });

  test('ignores and evicts corrupt, unsupported, cross-daemon and oversized entries', async () => {
    const storage = new MemoryKeyValueStorage();
    const errors: string[] = [];
    const cache = createProviderTypesCache({
      storage,
      daemonId: DAEMON_A,
      maxBytes: 1_024,
      onError: (_error, context) => errors.push(context),
    });
    const key = keyFor(DAEMON_A);

    storage.entries.set(key, '{bad json');
    await expect(cache.load()).resolves.toBeNull();
    expect(storage.entries.has(key)).toBe(false);

    storage.entries.set(
      key,
      JSON.stringify({ version: 99, daemonId: DAEMON_A, writtenAt: 1, result }),
    );
    await expect(cache.load()).resolves.toBeNull();
    expect(storage.entries.has(key)).toBe(false);

    storage.entries.set(
      key,
      JSON.stringify({ version: 1, daemonId: DAEMON_B, writtenAt: 1, result }),
    );
    await expect(cache.load()).resolves.toBeNull();
    expect(storage.entries.has(key)).toBe(false);

    storage.entries.set(
      key,
      JSON.stringify({
        version: 1,
        daemonId: DAEMON_A,
        writtenAt: 1,
        result: {
          types: [
            {
              type: 'omp',
              label: 'OMP',
              configFields: [{ kind: 'secret', key: 'x', label: 'X', defaultValue: 'leak' }],
            },
          ],
        },
      }),
    );
    // Secret defaultValue is stripped by validation, not stored as a secret value.
    const stripped = await cache.load();
    expect(stripped).toEqual({
      types: [
        { type: 'omp', label: 'OMP', configFields: [{ kind: 'secret', key: 'x', label: 'X' }] },
      ],
    });
    expect(JSON.stringify(stripped)).not.toContain('leak');

    storage.entries.set(key, 'x'.repeat(2_000));
    await expect(cache.load()).resolves.toBeNull();
    expect(storage.entries.has(key)).toBe(false);

    const oversizedResult = {
      types: Array.from({ length: 20 }, (_, index) => ({
        type: `type-${index}`,
        label: `Type ${index}`,
        configFields: [
          {
            kind: 'text' as const,
            key: 'key',
            label: 'Label',
            description: 'd'.repeat(100),
          },
        ],
      })),
    };
    await cache.save(oversizedResult);
    await cache.flush();
    expect(storage.entries.has(key)).toBe(false);

    await cache.save(result);
    await cache.flush();
    await cache.clear();
    await cache.flush();
    expect(storage.entries.has(key)).toBe(false);
    expect(errors.length).toBeGreaterThan(0);
  });

  test('accepts empty text defaults and rejects malformed provider type metadata', async () => {
    const storage = new MemoryKeyValueStorage();
    const errors: string[] = [];
    const cache = createProviderTypesCache({
      storage,
      daemonId: DAEMON_A,
      onError: (_error, context) => errors.push(context),
    });
    const emptyDefaults: ProviderTypesResult = {
      types: [
        {
          type: 'omp',
          label: 'OMP',
          configFields: [
            {
              kind: 'text',
              key: 'model',
              label: 'Model',
              description: '',
              placeholder: '',
              defaultValue: '',
            },
          ],
        },
      ],
    };
    await cache.save(emptyDefaults);
    await cache.flush();
    await expect(cache.load()).resolves.toEqual(emptyDefaults);

    await cache.save({ types: [{ type: 'Bad Type', label: 'Bad', configFields: [] }] });
    await cache.flush();
    expect(errors.length).toBeGreaterThan(0);
    await expect(cache.load()).resolves.toEqual(emptyDefaults);
  });
});
