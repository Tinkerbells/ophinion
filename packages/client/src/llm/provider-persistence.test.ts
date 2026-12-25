import { describe, expect, test } from 'vitest';
import type { ProviderConfigSnapshot } from '@ophinion/protocol/llm';
import type { SyncUpdatePayload } from '@ophinion/protocol/sync/descriptor';
import { PERSISTENT_CACHE_KEY_PREFIX, SyncedStoreRegistry, SyncRpcError } from '../sync/index.js';
import { FakeHost } from '../sync/test-utils/fake-host.js';
import { MemoryKeyValueStorage } from '../sync/test-utils/memory-storage.js';
import {
  LLM_SETTINGS_REQUEST_TYPE,
  ProviderCatalogController,
  createLlmProviderSyncPersistence,
  createLlmSettingsClient,
  openLlmSyncStores,
} from './index.js';

const flush = async (turns = 120): Promise<void> => {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
};

const DAEMON_A = 'daemon-identity-remote-1234';
const DAEMON_B = 'daemon-identity-other-5678';
const NOW = Date.parse('2026-12-25T00:10:00.000Z');

function providerSnapshot(
  id: string,
  overrides: Partial<ProviderConfigSnapshot> = {},
): ProviderConfigSnapshot {
  return {
    id,
    type: 'omp',
    label: `Provider ${id}`,
    enabled: true,
    settings: { model: 'default-model' },
    tools: { enabled: true, disabledTools: [] },
    status: { state: 'ready' },
    capabilities: {
      structuredOutput: true,
      streaming: true,
      vision: false,
      toolCalling: true,
      harnessTools: true,
      coreMcpTools: false,
      toolCategories: ['shell'],
      permissionTiers: ['no_tools'],
      usageReporting: true,
      costReporting: true,
      modelDiscovery: true,
    },
    catalog: {
      models: [{ id: 'model-a', label: 'Model A', supportsTools: true }],
      fetchedAt: '2026-12-25T00:09:00.000Z',
    },
    consents: { hostTools: false, network: false },
    secretPresence: {},
    ...overrides,
  };
}

function providerState(items: ProviderConfigSnapshot[]) {
  return {
    items,
    byId: new Map(items.map((item) => [item.id, item])),
    meta: null,
  };
}

function providerSnapshotPayload(
  epoch: string,
  headSyncId: number,
  items: ProviderConfigSnapshot[],
  reason?: string,
): Record<string, unknown> {
  return {
    requestId: 'snapshot',
    sync: {
      mode: 'snapshot',
      epoch,
      headSyncId,
      ...(reason !== undefined ? { reason } : {}),
    },
    snapshot: {
      items: items.map((value, index) => ({
        syncId: headSyncId - items.length + index + 1,
        value,
      })),
      meta: null,
    },
    error: null,
  };
}

function providerChangesPayload(
  epoch: string,
  headSyncId: number,
  upserts: Array<{ syncId: number; value: ProviderConfigSnapshot }>,
): Record<string, unknown> {
  return {
    requestId: 'changes',
    sync: { mode: 'changes', epoch, headSyncId },
    delta: { upserts, removals: [] },
    error: null,
  };
}

function providerUpdateFrame(
  subscriptionId: string,
  epoch: string,
  prevSyncId: number,
  syncId: number,
  value: ProviderConfigSnapshot,
): SyncUpdatePayload<unknown> {
  return {
    subscriptionId,
    epoch,
    prevSyncId,
    syncId,
    event: { upserts: [{ syncId, value }], removals: [] },
  };
}

const providerKey = JSON.stringify(['llm.providers', 'global']);

function recordKey(daemonId: string, partition: string): string {
  return `${PERSISTENT_CACHE_KEY_PREFIX}/${encodeURIComponent(daemonId)}/record/${encodeURIComponent(partition)}`;
}

describe('LLM provider persistent cache integration', () => {
  test('cold start with an unreachable remote daemon hydrates cached providers as stale and blocks mutations', async () => {
    const storage = new MemoryKeyValueStorage();
    const seedPersistence = createLlmProviderSyncPersistence({
      storage,
      daemonId: DAEMON_A,
      now: () => NOW,
    });
    const seedHost = new FakeHost();
    const seedRegistry = new SyncedStoreRegistry({ host: seedHost, persistence: seedPersistence });
    const seedStores = openLlmSyncStores(seedRegistry);
    const unsubscribeSeed = seedStores.providers.subscribe(() => {});
    await flush();
    await seedHost.subscriptions[0]?.waitForObserver();
    const cachedProvider = providerSnapshot('cfg-1', {
      catalog: {
        models: [
          { id: 'model-a', label: 'Model A', supportsTools: true },
          { id: 'model-b', label: 'Model B', supportsTools: true },
        ],
        fetchedAt: '2026-12-25T00:05:00.000Z',
        stale: true,
      },
    });
    seedHost.acceptObserve(0, providerSnapshotPayload('e1', 4, [cachedProvider]));
    await flush();
    await seedPersistence.flush();
    expect(seedStores.providers.getSnapshot().data?.items).toHaveLength(1);
    unsubscribeSeed();
    seedRegistry.clear();

    const persistence = createLlmProviderSyncPersistence({
      storage,
      daemonId: DAEMON_A,
      now: () => NOW,
    });
    const host = new FakeHost();
    const registry = new SyncedStoreRegistry({ host, persistence });
    const stores = openLlmSyncStores(registry);
    const unsubscribe = stores.providers.subscribe(() => {});
    await flush();
    // Async hydration supplies cached data immediately, still marked stale.
    expect(stores.providers.getSnapshot().status).toBe('stale');
    expect(stores.providers.getSnapshot().data?.items.map((item) => item.id)).toEqual(['cfg-1']);
    expect(
      stores.providers.getSnapshot().data?.items[0]?.catalog.models.map((model) => model.id),
    ).toEqual(['model-a', 'model-b']);

    await host.subscriptions[0]?.waitForObserver();
    const unreachable = new SyncRpcError({
      code: 'unavailable',
      message: 'daemon unavailable',
      retryable: true,
    });
    host.requests.at(-1)!.reject(unreachable);
    await flush();
    expect(stores.providers.getSnapshot().status).toBe('error');
    expect(stores.providers.getSnapshot().data?.items.map((item) => item.id)).toEqual(['cfg-1']);

    const commands = createLlmSettingsClient(host, {
      requestIdFactory: () => 'blocked',
      isConnected: () => false,
    });
    const controller = new ProviderCatalogController({
      settings: commands,
      providers: stores.providers,
      isConnected: () => false,
      now: () => NOW,
    });
    const view = controller.getView('cfg-1');
    expect(view).toMatchObject({
      connected: false,
      canMutate: false,
      stale: true,
      checkedAt: '2026-12-25T00:05:00.000Z',
    });
    await expect(controller.refreshIfStale('cfg-1')).resolves.toBe('disconnected');
    await expect(controller.refreshCatalog('cfg-1')).rejects.toBeInstanceOf(SyncRpcError);
    await expect(controller.testProvider('cfg-1')).rejects.toBeInstanceOf(SyncRpcError);
    await expect(
      controller.setProviderModels('cfg-1', { manual: [], hidden: [] }),
    ).rejects.toBeInstanceOf(SyncRpcError);
    await expect(
      controller.setProviderConfig({
        id: 'cfg-1',
        type: 'omp',
        label: 'Provider',
        enabled: true,
        settings: {},
        tools: { enabled: true, disabledTools: [] },
      }),
    ).rejects.toBeInstanceOf(SyncRpcError);
    await expect(controller.getProviderTypes()).rejects.toBeInstanceOf(SyncRpcError);
    expect(
      host.requests.filter((request) => request.message.type === LLM_SETTINGS_REQUEST_TYPE),
    ).toHaveLength(0);
    controller.dispose();
    unsubscribe();
    registry.clear();
  });

  test('updates the cache on live sync and keeps the last catalog when a refresh fails', async () => {
    const storage = new MemoryKeyValueStorage();
    const persistence = createLlmProviderSyncPersistence({
      storage,
      daemonId: DAEMON_A,
      now: () => NOW,
    });
    const host = new FakeHost();
    const registry = new SyncedStoreRegistry({ host, persistence });
    const stores = openLlmSyncStores(registry);
    const unsubscribe = stores.providers.subscribe(() => {});
    await flush();
    await host.subscriptions[0]?.waitForObserver();
    const initial = providerSnapshot('cfg-1');
    host.acceptObserve(0, providerSnapshotPayload('e1', 1, [initial]));
    await flush();
    await persistence.flush();
    let cached = await createLlmProviderSyncPersistence({
      storage,
      daemonId: DAEMON_A,
    }).load(providerKey);
    let cachedProvider = (cached?.state as { items: ProviderConfigSnapshot[] }).items[0];
    expect(cachedProvider?.catalog.models.map((model) => model.id)).toEqual(['model-a']);

    const reported = providerSnapshot('cfg-1', {
      status: { state: 'unreachable', diagnostic: 'spawn failed' },
      diagnostic: 'probe failed',
      catalog: {
        models: [
          { id: 'model-a', label: 'Model A', supportsTools: true },
          { id: 'model-b', label: 'Model B', supportsTools: true },
        ],
        fetchedAt: '2026-12-25T00:09:30.000Z',
        stale: true,
      },
    });
    const sub = host.subscriptions[0]!;
    sub.emit(providerUpdateFrame(sub.subscriptionId ?? 'sub-1', 'e1', 1, 2, reported));
    await flush();
    await persistence.flush();
    cached = await createLlmProviderSyncPersistence({ storage, daemonId: DAEMON_A }).load(
      providerKey,
    );
    cachedProvider = (cached?.state as { items: ProviderConfigSnapshot[] }).items[0];
    expect(cachedProvider?.catalog.models.map((model) => model.id)).toEqual(['model-a', 'model-b']);
    expect(cachedProvider?.catalog.stale).toBe(true);
    expect(cachedProvider?.diagnostic).toBe('probe failed');

    const settings = createLlmSettingsClient(host, {
      isConnected: () => true,
      requestIdFactory: () => 'refresh-1',
    });
    const controller = new ProviderCatalogController({
      settings,
      providers: stores.providers,
      isConnected: () => true,
      now: () => NOW,
    });
    const refresh = controller.refreshCatalog('cfg-1');
    await flush(1);
    const request = host.requests.at(-1)!;
    expect(request.message).toMatchObject({
      type: LLM_SETTINGS_REQUEST_TYPE,
      action: 'refreshCatalog',
      args: { configId: 'cfg-1' },
    });
    request.resolve({
      requestId: 'refresh-1',
      action: 'refreshCatalog',
      result: null,
      error: { code: 'llm_unavailable', message: 'probe failed', retryable: true },
    });
    await expect(refresh).rejects.toMatchObject({ envelope: { code: 'llm_unavailable' } });
    await flush();
    await persistence.flush();
    // Failed refresh keeps both the visible catalog and the cached catalog.
    expect(stores.providers.getSnapshot().data?.byId.get('cfg-1')?.catalog.models).toHaveLength(2);
    cached = await createLlmProviderSyncPersistence({ storage, daemonId: DAEMON_A }).load(
      providerKey,
    );
    cachedProvider = (cached?.state as { items: ProviderConfigSnapshot[] }).items[0];
    expect(cachedProvider?.catalog.models.map((model) => model.id)).toEqual(['model-a', 'model-b']);
    controller.dispose();
    unsubscribe();
    registry.clear();
  });

  test('resumes stale cursor catch-up and reconciles a gap snapshot', async () => {
    const storage = new MemoryKeyValueStorage();
    const seed = createLlmProviderSyncPersistence({ storage, daemonId: DAEMON_A });
    const initial = providerSnapshot('cfg-1');
    await seed.save(providerKey, {
      cursor: { epoch: 'e1', afterSyncId: 5 },
      state: providerState([initial]),
      hasOlder: false,
    });
    await seed.flush();

    const host = new FakeHost();
    const persistence = createLlmProviderSyncPersistence({ storage, daemonId: DAEMON_A });
    const registry = new SyncedStoreRegistry({ host, persistence });
    const stores = openLlmSyncStores(registry);
    const unsubscribe = stores.providers.subscribe(() => {});
    await flush();
    expect(stores.providers.getSnapshot().status).toBe('stale');
    await host.subscriptions[0]?.waitForObserver();
    const catchUpRequest = host.requests.at(-1)!;
    expect(catchUpRequest.message.sync).toEqual({ epoch: 'e1', afterSyncId: 5 });

    const updated = providerSnapshot('cfg-1', {
      catalog: {
        models: [{ id: 'model-new', label: 'Model New', supportsTools: true }],
        fetchedAt: '2026-12-25T00:09:50.000Z',
      },
    });
    host.acceptObserve(0, providerChangesPayload('e1', 6, [{ syncId: 6, value: updated }]));
    await flush();
    expect(stores.providers.getSnapshot().status).toBe('ready');
    expect(stores.providers.getSnapshot().data?.byId.get('cfg-1')?.catalog.models[0]?.id).toBe(
      'model-new',
    );
    await persistence.flush();
    const cached = await createLlmProviderSyncPersistence({ storage, daemonId: DAEMON_A }).load(
      providerKey,
    );
    expect(cached?.cursor).toEqual({ epoch: 'e1', afterSyncId: 6 });
    unsubscribe();
    registry.clear();

    // Gap: a changed epoch returns a snapshot that replaces state and advances the cached cursor.
    const gapHost = new FakeHost();
    const gapPersistence = createLlmProviderSyncPersistence({ storage, daemonId: DAEMON_A });
    const gapRegistry = new SyncedStoreRegistry({ host: gapHost, persistence: gapPersistence });
    const gapStores = openLlmSyncStores(gapRegistry);
    const unsubscribeGap = gapStores.providers.subscribe(() => {});
    await flush();
    await gapHost.subscriptions[0]?.waitForObserver();
    expect(gapHost.requests.at(-1)?.message.sync).toEqual({ epoch: 'e1', afterSyncId: 6 });
    const replacement = providerSnapshot('cfg-2');
    gapHost.acceptObserve(0, providerSnapshotPayload('e2', 9, [replacement], 'epoch_changed'));
    await flush();
    expect(gapStores.providers.getSnapshot().status).toBe('ready');
    expect(gapStores.providers.getSnapshot().data?.items.map((item) => item.id)).toEqual(['cfg-2']);
    await gapPersistence.flush();
    const reconciled = await createLlmProviderSyncPersistence({
      storage,
      daemonId: DAEMON_A,
    }).load(providerKey);
    expect(reconciled?.cursor).toEqual({ epoch: 'e2', afterSyncId: 9 });
    expect(
      (reconciled?.state as { items: ProviderConfigSnapshot[] }).items.map((item) => item.id),
    ).toEqual(['cfg-2']);
    unsubscribeGap();
    gapRegistry.clear();
  });

  test('stores no secret values, runtime tokens, host paths or raw provider fields', async () => {
    const storage = new MemoryKeyValueStorage();
    const persistence = createLlmProviderSyncPersistence({
      storage,
      daemonId: DAEMON_A,
      now: () => NOW,
    });
    const rawSnapshot = {
      ...providerSnapshot('cfg-1', {
        settings: {
          model: 'default-model',
          endpoint: 'http://localhost:11434',
          command: '/home/alice/bin/omp',
          apiKey: 'sk-secret-value',
          token: 'sk-runtime-token-123',
        },
        diagnostic: 'spawn /home/alice/bin/omp failed',
        status: { state: 'unreachable', diagnostic: 'exec /usr/local/bin/omp missing' },
        secretPresence: { apiKey: true, token: true },
      }),
      rawResponse: { body: 'raw-body' },
    } as unknown as ProviderConfigSnapshot;
    await persistence.save(providerKey, {
      cursor: { epoch: 'e1', afterSyncId: 2 },
      state: providerState([rawSnapshot]),
      hasOlder: false,
    });
    await persistence.flush();
    const stored = storage.serialized();
    expect(stored).not.toContain('sk-secret-value');
    expect(stored).not.toContain('sk-runtime-token-123');
    expect(stored).not.toContain('/home/alice');
    expect(stored).not.toContain('/usr/local/bin/omp');
    expect(stored).not.toContain('raw-body');
    expect(stored).toContain('[redacted]');
    expect(stored).toContain('http://localhost:11434');

    const loaded = await persistence.load(providerKey);
    const provider = (loaded?.state as { items: ProviderConfigSnapshot[] }).items[0];
    expect(provider?.settings).toEqual({
      model: 'default-model',
      endpoint: 'http://localhost:11434',
      command: '[redacted]',
    });
    expect(provider?.secretPresence).toEqual({ apiKey: true, token: true });
    expect(provider?.diagnostic).toBe('spawn [redacted] failed');
    expect(provider?.status.diagnostic).toBe('exec [redacted] missing');
    expect(provider !== undefined && 'rawResponse' in provider).toBe(false);
  });

  test('falls back to a connection-scoped in-memory cache when daemon identity is missing', async () => {
    const storage = new MemoryKeyValueStorage();
    const fallback = createLlmProviderSyncPersistence({ storage, daemonId: undefined });
    expect(fallback.persistent).toBe(false);
    const raw = {
      ...providerSnapshot('cfg-1', {
        settings: { command: '/home/alice/bin/omp', apiKey: 'sk-memory-secret' },
        diagnostic: 'spawn /home/alice/bin/omp failed',
        secretPresence: { apiKey: true },
      }),
      rawResponse: 'raw-body',
    } as unknown as ProviderConfigSnapshot;
    await fallback.save(providerKey, {
      cursor: { epoch: 'e1', afterSyncId: 1 },
      state: providerState([raw]),
      hasOlder: false,
    });
    const loaded = await fallback.load(providerKey);
    const state = loaded?.state;
    if (!state || typeof state !== 'object' || !('items' in state) || !Array.isArray(state.items)) {
      throw new Error('Expected provider items in memory fallback state');
    }
    const first: ProviderConfigSnapshot = state.items[0] as ProviderConfigSnapshot;
    expect(first.settings).toEqual({ command: '[redacted]' });
    expect(first.diagnostic).toBe('spawn [redacted] failed');
    expect(first.secretPresence).toEqual({ apiKey: true });
    expect(JSON.stringify(loaded)).not.toContain('sk-memory-secret');
    expect(JSON.stringify(loaded)).not.toContain('/home/alice');
    expect(JSON.stringify(loaded)).not.toContain('raw-body');
    await fallback.flush();
    expect(storage.entries.size).toBe(0);
    const another = createLlmProviderSyncPersistence({ storage, daemonId: '' });
    expect(another.persistent).toBe(false);
    expect(await another.load(providerKey)).toBeNull();
  });

  test('isolates daemon cache scopes and ignores corrupt provider cache records', async () => {
    const storage = new MemoryKeyValueStorage();
    const persistenceA = createLlmProviderSyncPersistence({ storage, daemonId: DAEMON_A });
    const persistenceB = createLlmProviderSyncPersistence({ storage, daemonId: DAEMON_B });
    await persistenceA.save(providerKey, {
      cursor: { epoch: 'e1', afterSyncId: 1 },
      state: providerState([providerSnapshot('provider-a')]),
      hasOlder: false,
    });
    await persistenceB.save(providerKey, {
      cursor: { epoch: 'e1', afterSyncId: 1 },
      state: providerState([providerSnapshot('provider-b')]),
      hasOlder: false,
    });
    await Promise.all([persistenceA.flush(), persistenceB.flush()]);
    const loadedB = await createLlmProviderSyncPersistence({
      storage,
      daemonId: DAEMON_B,
    }).load(providerKey);
    expect(
      (loadedB?.state as { items: ProviderConfigSnapshot[] }).items.map((item) => item.id),
    ).toEqual(['provider-b']);

    const corruptKey = recordKey(DAEMON_A, providerKey);
    storage.entries.set(corruptKey, '{not-json');
    const reopenedA = createLlmProviderSyncPersistence({ storage, daemonId: DAEMON_A });
    await expect(reopenedA.load(providerKey)).resolves.toBeNull();
    expect(storage.entries.has(corruptKey)).toBe(false);

    const host = new FakeHost();
    const registry = new SyncedStoreRegistry({ host, persistence: reopenedA });
    const stores = openLlmSyncStores(registry);
    const unsubscribe = stores.providers.subscribe(() => {});
    await flush();
    await host.subscriptions[0]?.waitForObserver();
    // Corrupt cache starts empty rather than hydrating bad state.
    expect(stores.providers.getSnapshot().data).toBeNull();
    unsubscribe();
    registry.clear();
  });
});
