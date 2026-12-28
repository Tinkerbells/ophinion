import { describe, expect, test } from 'vitest';
import type { ProviderConfigSnapshot } from '@ophinion/protocol/llm';
import { SyncedStoreRegistry } from '../sync/index.js';
import { FakeHost } from '../sync/test-utils/fake-host.js';
import { MemoryKeyValueStorage } from '../sync/test-utils/memory-storage.js';
import { createLlmProviderSyncPersistence, openLlmSyncStores } from './index.js';
import {
  parseProviderConfigSnapshot,
  parseProviderSnapshotResult,
  sanitizeProviderSnapshotForCache,
} from './validation.js';

const DAEMON_ID = 'daemon-identity-cache-1234';
const PROVIDER_KEY = JSON.stringify(['llm.providers', 'global']);

const flush = async (turns = 120): Promise<void> => {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
};

function snapshot(overrides: Partial<ProviderConfigSnapshot> = {}): ProviderConfigSnapshot {
  return {
    id: 'cfg-1',
    type: 'ollama',
    label: 'Local Ollama',
    enabled: true,
    settings: { baseUrl: 'http://127.0.0.1:11434' },
    tools: { enabled: true, disabledTools: [] },
    status: { state: 'ready' },
    capabilities: {
      structuredOutput: true,
      streaming: true,
      vision: false,
      toolCalling: true,
      harnessTools: false,
      coreMcpTools: false,
      toolCategories: ['other'],
      permissionTiers: [],
      usageReporting: true,
      costReporting: false,
      modelDiscovery: true,
    },
    catalog: {
      models: [{ id: 'model-a', label: 'Model A', supportsTools: true }],
    },
    consents: { hostTools: false, network: false },
    secretPresence: {},
    ...overrides,
  };
}

describe('client provider snapshot capability validation', () => {
  test('preserves reasoningStream true and canonicalizes absent or false as absent', () => {
    const withReasoning = snapshot({
      capabilities: { ...snapshot().capabilities, reasoningStream: true },
    });
    const absent = snapshot();
    const withFalse = snapshot({
      capabilities: { ...snapshot().capabilities, reasoningStream: false },
    });
    const nonStreaming = snapshot({
      capabilities: {
        ...snapshot().capabilities,
        streaming: false,
        reasoningStream: true,
      },
    });

    expect(parseProviderConfigSnapshot(withReasoning).capabilities.reasoningStream).toBe(true);
    expect(parseProviderConfigSnapshot(absent).capabilities).not.toHaveProperty('reasoningStream');
    expect(parseProviderConfigSnapshot(withFalse).capabilities).not.toHaveProperty(
      'reasoningStream',
    );
    expect(parseProviderConfigSnapshot(nonStreaming).capabilities).not.toHaveProperty(
      'reasoningStream',
    );

    expect(
      parseProviderSnapshotResult({ snapshot: withReasoning }).snapshot.capabilities
        .reasoningStream,
    ).toBe(true);
    expect(sanitizeProviderSnapshotForCache(withReasoning).capabilities.reasoningStream).toBe(true);
    expect(sanitizeProviderSnapshotForCache(withFalse).capabilities).not.toHaveProperty(
      'reasoningStream',
    );
  });

  test('preserves isolatedMcpTools and leaves absent snapshots unverified', () => {
    const withIsolated = snapshot({
      capabilities: { ...snapshot().capabilities, isolatedMcpTools: true },
    });
    const absent = snapshot();
    const withFalse = snapshot({
      capabilities: { ...snapshot().capabilities, isolatedMcpTools: false },
    });

    expect(parseProviderConfigSnapshot(withIsolated).capabilities.isolatedMcpTools).toBe(true);
    expect(parseProviderConfigSnapshot(absent).capabilities).not.toHaveProperty('isolatedMcpTools');
    expect(parseProviderConfigSnapshot(withFalse).capabilities.isolatedMcpTools).toBe(false);
    expect(
      parseProviderSnapshotResult({ snapshot: withIsolated }).snapshot.capabilities
        .isolatedMcpTools,
    ).toBe(true);
    expect(sanitizeProviderSnapshotForCache(withIsolated).capabilities.isolatedMcpTools).toBe(true);
    expect(sanitizeProviderSnapshotForCache(withFalse).capabilities.isolatedMcpTools).toBe(false);
  });

  test('rejects malformed isolatedMcpTools values in snapshots and cache sanitization', () => {
    for (const isolatedMcpTools of ['yes', 1, null, {}]) {
      const malformed = snapshot({
        capabilities: {
          ...snapshot().capabilities,
          isolatedMcpTools,
        } as ProviderConfigSnapshot['capabilities'],
      });
      expect(() => parseProviderConfigSnapshot(malformed)).toThrow();
      expect(() => parseProviderSnapshotResult({ snapshot: malformed })).toThrow();
      expect(() => sanitizeProviderSnapshotForCache(malformed)).toThrow();
    }
  });

  test('round-trips isolatedMcpTools through provider cache persistence and hydration', async () => {
    const storage = new MemoryKeyValueStorage();
    const withIsolated = snapshot({
      capabilities: { ...snapshot().capabilities, isolatedMcpTools: true },
    });
    const writer = createLlmProviderSyncPersistence({
      storage,
      daemonId: DAEMON_ID,
      now: () => Date.parse('2026-12-25T00:10:00.000Z'),
    });
    await writer.save(PROVIDER_KEY, {
      cursor: { epoch: 'e1', afterSyncId: 1 },
      state: {
        items: [withIsolated],
        byId: new Map([[withIsolated.id, withIsolated]]),
        meta: null,
      },
      hasOlder: false,
    });
    await writer.flush();

    const loaded = await createLlmProviderSyncPersistence({
      storage,
      daemonId: DAEMON_ID,
    }).load(PROVIDER_KEY);
    const state = loaded?.state;
    if (!state || typeof state !== 'object' || !('items' in state) || !Array.isArray(state.items)) {
      throw new Error('Expected provider items in cache state');
    }
    const items = state.items as ProviderConfigSnapshot[];
    expect(items[0]?.capabilities.isolatedMcpTools).toBe(true);

    const host = new FakeHost();
    const persistence = createLlmProviderSyncPersistence({
      storage,
      daemonId: DAEMON_ID,
      now: () => Date.parse('2026-12-25T00:10:00.000Z'),
    });
    const registry = new SyncedStoreRegistry({ host, persistence });
    const stores = openLlmSyncStores(registry);
    const unsubscribe = stores.providers.subscribe(() => {});
    await flush();
    expect(stores.providers.getSnapshot().status).toBe('stale');
    expect(stores.providers.getSnapshot().data?.items[0]?.capabilities.isolatedMcpTools).toBe(true);
    unsubscribe();
    registry.clear();
  });

  test('rejects malformed reasoningStream values in snapshots and cache sanitization', () => {
    for (const reasoningStream of ['yes', 1, null, {}]) {
      const malformed = snapshot({
        capabilities: {
          ...snapshot().capabilities,
          reasoningStream,
        } as ProviderConfigSnapshot['capabilities'],
      });
      expect(() => parseProviderConfigSnapshot(malformed)).toThrow();
      expect(() => parseProviderSnapshotResult({ snapshot: malformed })).toThrow();
      expect(() => sanitizeProviderSnapshotForCache(malformed)).toThrow();
    }
  });

  test('round-trips reasoningStream through provider cache persistence and hydration', async () => {
    const storage = new MemoryKeyValueStorage();
    const withReasoning = snapshot({
      capabilities: { ...snapshot().capabilities, reasoningStream: true },
    });
    const writer = createLlmProviderSyncPersistence({
      storage,
      daemonId: DAEMON_ID,
      now: () => Date.parse('2026-12-25T00:10:00.000Z'),
    });
    await writer.save(PROVIDER_KEY, {
      cursor: { epoch: 'e1', afterSyncId: 1 },
      state: {
        items: [withReasoning],
        byId: new Map([[withReasoning.id, withReasoning]]),
        meta: null,
      },
      hasOlder: false,
    });
    await writer.flush();

    const loaded = await createLlmProviderSyncPersistence({
      storage,
      daemonId: DAEMON_ID,
    }).load(PROVIDER_KEY);
    const state = loaded?.state;
    if (!state || typeof state !== 'object' || !('items' in state) || !Array.isArray(state.items)) {
      throw new Error('Expected provider items in cache state');
    }
    const items = state.items as ProviderConfigSnapshot[];
    expect(items[0]?.capabilities.reasoningStream).toBe(true);

    const host = new FakeHost();
    const persistence = createLlmProviderSyncPersistence({
      storage,
      daemonId: DAEMON_ID,
      now: () => Date.parse('2026-12-25T00:10:00.000Z'),
    });
    const registry = new SyncedStoreRegistry({ host, persistence });
    const stores = openLlmSyncStores(registry);
    const unsubscribe = stores.providers.subscribe(() => {});
    await flush();
    expect(stores.providers.getSnapshot().status).toBe('stale');
    expect(stores.providers.getSnapshot().data?.items[0]?.capabilities.reasoningStream).toBe(true);
    unsubscribe();
    registry.clear();
  });
});
