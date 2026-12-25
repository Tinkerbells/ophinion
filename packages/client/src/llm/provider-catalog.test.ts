import { describe, expect, test } from 'vitest';
import type {
  ProviderConfig,
  ProviderConfigSnapshot,
  ProviderModelCuration,
  ProviderTypesResult,
} from '@ophinion/protocol/llm';
import type { CollectionState, SyncSnapshot, SyncStatus, SyncStore } from '../sync/index.js';
import { SyncRpcError } from '../sync/index.js';
import { FakeHost, deferred } from '../sync/test-utils/fake-host.js';
import { MemoryKeyValueStorage } from '../sync/test-utils/memory-storage.js';
import {
  LLM_SETTINGS_REQUEST_TYPE,
  LlmSettingsError,
  ProviderCatalogController,
  classifyProviderCatalog,
  createLlmSettingsClient,
  createProviderTypesCache,
} from './index.js';

const flush = async (turns = 8): Promise<void> => {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
};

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
      fetchedAt: '2026-12-25T00:00:00.000Z',
    },
    consents: { hostTools: false, network: false },
    secretPresence: {},
    ...overrides,
  };
}

function collectionState(
  items: ProviderConfigSnapshot[],
): CollectionState<ProviderConfigSnapshot, null> {
  return {
    items,
    byId: new Map(items.map((item) => [item.id, item])),
    meta: null,
  };
}

interface FakeProviderStore {
  readonly store: SyncStore<CollectionState<ProviderConfigSnapshot, null>>;
  set(items: ProviderConfigSnapshot[], status?: SyncStatus): void;
  listenerCount(): number;
}

function createFakeProviderStore(
  initial: ProviderConfigSnapshot[],
  status: SyncStatus = 'ready',
): FakeProviderStore {
  const listeners = new Set<() => void>();
  let snapshot: SyncSnapshot<CollectionState<ProviderConfigSnapshot, null>> = {
    status,
    data: collectionState(initial),
    hasOlder: false,
    loadingOlder: false,
    error: null,
    pending: new Set(),
    rejected: new Map(),
  };
  const notify = () => {
    for (const listener of Array.from(listeners)) listener();
  };
  const store: SyncStore<CollectionState<ProviderConfigSnapshot, null>> = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    retry: () => {},
    loadOlder: () => Promise.resolve(),
    read: () => Promise.resolve(snapshot.data),
    optimistic: () => ({ commit: () => {}, rollback: () => {} }),
  };
  return {
    store,
    set(items, nextStatus = status) {
      snapshot = { ...snapshot, status: nextStatus, data: collectionState(items) };
      notify();
    },
    listenerCount: () => listeners.size,
  };
}

interface CommandBehavior {
  refresh?: (configId: string) => Promise<{ snapshot: ProviderConfigSnapshot }>;
  test?: (configId: string) => Promise<{ snapshot: ProviderConfigSnapshot }>;
  getProviderTypes?: (types?: string[]) => Promise<ProviderTypesResult>;
  setProviderConfig?: (config: ProviderConfig) => Promise<{ snapshot: ProviderConfigSnapshot }>;
  setProviderModels?: (
    configId: string,
    models: ProviderModelCuration,
  ) => Promise<{ snapshot: ProviderConfigSnapshot }>;
}

class FakeCommands {
  readonly calls: Array<{ action: string; args: unknown }> = [];
  readonly behavior: CommandBehavior;

  constructor(behavior: CommandBehavior = {}) {
    this.behavior = behavior;
  }

  setProviderConfig(config: ProviderConfig): Promise<{ snapshot: ProviderConfigSnapshot }> {
    this.calls.push({ action: 'setProviderConfig', args: config });
    return this.behavior.setProviderConfig
      ? this.behavior.setProviderConfig(config)
      : Promise.resolve({ snapshot: providerSnapshot(config.id) });
  }

  setProviderModels(
    configId: string,
    models: ProviderModelCuration,
  ): Promise<{ snapshot: ProviderConfigSnapshot }> {
    this.calls.push({ action: 'setProviderModels', args: { configId, models } });
    return this.behavior.setProviderModels
      ? this.behavior.setProviderModels(configId, models)
      : Promise.resolve({ snapshot: providerSnapshot(configId, { models }) });
  }

  getProviderTypes(types?: string[]): Promise<ProviderTypesResult> {
    this.calls.push({ action: 'getProviderTypes', args: types });
    return this.behavior.getProviderTypes
      ? this.behavior.getProviderTypes(types)
      : Promise.resolve({ types: [] });
  }

  refreshCatalog(configId: string): Promise<{ snapshot: ProviderConfigSnapshot }> {
    this.calls.push({ action: 'refreshCatalog', args: configId });
    return this.behavior.refresh
      ? this.behavior.refresh(configId)
      : Promise.resolve({ snapshot: providerSnapshot(configId) });
  }

  testProvider(configId: string): Promise<{ snapshot: ProviderConfigSnapshot }> {
    this.calls.push({ action: 'testProvider', args: configId });
    return this.behavior.test
      ? this.behavior.test(configId)
      : Promise.resolve({ snapshot: providerSnapshot(configId) });
  }

  count(action: string): number {
    return this.calls.filter((call) => call.action === action).length;
  }
}

const NOW = Date.parse('2026-12-25T00:10:00.000Z');

const validTypes: ProviderTypesResult = {
  daemonId: 'daemon-identity-1234567890',
  types: [
    {
      type: 'omp',
      label: 'OMP',
      configFields: [
        { kind: 'command', key: 'command', label: 'Command', defaultValue: 'omp' },
        { kind: 'number', key: 'timeoutMs', label: 'Timeout', min: 100, max: 60_000 },
        {
          kind: 'select',
          key: 'mode',
          label: 'Mode',
          options: [{ value: 'safe', label: 'Safe' }],
          defaultValue: 'safe',
        },
        { kind: 'secret', key: 'apiKey', label: 'API key' },
      ],
    },
  ],
};

describe('classifyProviderCatalog', () => {
  test('classifies stale flag, unchecked, expired and fresh snapshots without fabricating time', () => {
    const now = () => NOW;
    const staleFlag = classifyProviderCatalog(
      providerSnapshot('a', {
        catalog: {
          models: [],
          fetchedAt: '2026-12-25T00:09:00.000Z',
          stale: true,
        },
      }),
      { now },
    );
    expect(staleFlag).toEqual({
      stale: true,
      checkedAt: '2026-12-25T00:09:00.000Z',
      reason: 'stale-flag',
    });

    expect(
      classifyProviderCatalog(providerSnapshot('a', { catalog: { models: [] } }), { now }),
    ).toEqual({ stale: true, checkedAt: null, reason: 'unchecked' });

    expect(
      classifyProviderCatalog(
        providerSnapshot('a', { catalog: { models: [], fetchedAt: 'not-a-date' } }),
        { now },
      ),
    ).toEqual({ stale: true, checkedAt: null, reason: 'unchecked' });

    expect(
      classifyProviderCatalog(
        providerSnapshot('a', {
          catalog: { models: [], fetchedAt: '2026-12-25T00:00:00.000Z' },
        }),
        { now, freshnessWindowMs: 5 * 60_000 },
      ),
    ).toEqual({ stale: true, checkedAt: '2026-12-25T00:00:00.000Z', reason: 'expired' });

    expect(
      classifyProviderCatalog(
        providerSnapshot('a', {
          catalog: { models: [], fetchedAt: '2026-12-25T00:08:00.000Z' },
        }),
        { now, freshnessWindowMs: 5 * 60_000 },
      ),
    ).toEqual({ stale: false, checkedAt: '2026-12-25T00:08:00.000Z', reason: 'fresh' });
  });
});

describe('ProviderCatalogController', () => {
  test('coalesces concurrent opens, derives busy/checked state and keeps last catalog on refresh', async () => {
    const store = createFakeProviderStore([
      providerSnapshot('cfg-1', {
        catalog: {
          models: [{ id: 'model-a', label: 'Model A', supportsTools: true }],
          fetchedAt: '2026-12-25T00:00:00.000Z',
          stale: true,
        },
      }),
    ]);
    const pending = deferred<{ snapshot: ProviderConfigSnapshot }>();
    const commands = new FakeCommands({ refresh: () => pending.promise });
    const controller = new ProviderCatalogController({
      settings: commands,
      providers: store.store,
      now: () => NOW,
    });
    let notifications = 0;
    controller.subscribe(() => {
      notifications += 1;
    });
    expect(store.listenerCount()).toBe(1);

    const before = controller.getView('cfg-1');
    expect(before).toMatchObject({
      configId: 'cfg-1',
      stale: true,
      checkedAt: '2026-12-25T00:00:00.000Z',
      busy: false,
      refreshing: false,
      canMutate: true,
    });

    const first = controller.refreshIfStale('cfg-1');
    const second = controller.refreshIfStale('cfg-1');
    await flush(1);
    expect(commands.count('refreshCatalog')).toBe(1);
    expect(controller.getView('cfg-1')).toMatchObject({
      busy: true,
      refreshing: true,
      stale: true,
      checkedAt: '2026-12-25T00:00:00.000Z',
    });
    expect(controller.getView('cfg-1').snapshot?.catalog.models).toHaveLength(1);
    pending.resolve({ snapshot: providerSnapshot('cfg-1') });
    await expect(Promise.all([first, second])).resolves.toEqual(['refreshed', 'refreshed']);
    expect(commands.count('refreshCatalog')).toBe(1);
    expect(controller.getView('cfg-1')).toMatchObject({ busy: false, refreshing: false });
    expect(controller.getView('cfg-1').snapshot?.catalog.models).toHaveLength(1);
    expect(notifications).toBeGreaterThan(0);
    controller.dispose();
    expect(store.listenerCount()).toBe(0);
  });

  test('applies the freshness window and refreshes missing or expired check times on open', async () => {
    let now = NOW;
    const fresh = providerSnapshot('fresh', {
      catalog: { models: [], fetchedAt: '2026-12-25T00:09:30.000Z' },
    });
    const expired = providerSnapshot('expired', {
      catalog: { models: [], fetchedAt: '2026-12-25T00:00:00.000Z' },
    });
    const unchecked = providerSnapshot('unchecked', { catalog: { models: [] } });
    const store = createFakeProviderStore([fresh, expired, unchecked]);
    const commands = new FakeCommands();
    const controller = new ProviderCatalogController({
      settings: commands,
      providers: store.store,
      now: () => now,
      freshnessWindowMs: 45_000,
    });
    await expect(controller.refreshIfStale('fresh')).resolves.toBe('skipped-fresh');
    expect(commands.count('refreshCatalog')).toBe(0);
    await expect(controller.refreshIfStale('expired')).resolves.toBe('refreshed');
    await expect(controller.refreshIfStale('unchecked')).resolves.toBe('refreshed');
    expect(commands.calls.map((call) => call.args)).toEqual(['expired', 'unchecked']);
    expect(controller.getView('unchecked').checkedAt).toBeNull();
    now += 60_000;
    await expect(controller.refreshIfStale('fresh')).resolves.toBe('refreshed');
    controller.dispose();
  });

  test('backs off exponentially after failures, resets on success and lets explicit actions bypass', async () => {
    let now = NOW;
    const store = createFakeProviderStore([
      providerSnapshot('cfg-1', {
        catalog: { models: [], fetchedAt: '2026-12-25T00:00:00.000Z', stale: true },
      }),
    ]);
    let fail = true;
    const commands = new FakeCommands({
      refresh: () => {
        if (fail) {
          return Promise.reject(
            new SyncRpcError({ code: 'unavailable', message: 'probe failed', retryable: true }),
          );
        }
        return Promise.resolve({ snapshot: providerSnapshot('cfg-1') });
      },
    });
    const controller = new ProviderCatalogController({
      settings: commands,
      providers: store.store,
      now: () => now,
      backoff: { initialMs: 1_000, maxMs: 4_000, factor: 2 },
    });

    await expect(controller.refreshIfStale('cfg-1')).resolves.toBe('failed');
    expect(controller.getView('cfg-1').lastError).toEqual({
      code: 'unavailable',
      message: 'probe failed',
      retryable: true,
    });
    expect(controller.getView('cfg-1').backoffUntil).toBe(NOW + 1_000);
    expect(commands.count('refreshCatalog')).toBe(1);

    await expect(controller.refreshIfStale('cfg-1')).resolves.toBe('skipped-backoff');
    expect(commands.count('refreshCatalog')).toBe(1);
    now += 999;
    await expect(controller.refreshIfStale('cfg-1')).resolves.toBe('skipped-backoff');
    now += 1;
    await expect(controller.refreshIfStale('cfg-1')).resolves.toBe('failed');
    expect(commands.count('refreshCatalog')).toBe(2);
    expect(controller.getView('cfg-1').backoffUntil).toBe(now + 2_000);

    now += 1_999;
    await expect(controller.refreshIfStale('cfg-1')).resolves.toBe('skipped-backoff');
    fail = false;
    // Explicit refresh bypasses the active failure backoff.
    await expect(controller.refreshCatalog('cfg-1')).resolves.toMatchObject({ id: 'cfg-1' });
    expect(commands.count('refreshCatalog')).toBe(3);
    // Explicit test bypasses freshness too.
    await expect(controller.testProvider('cfg-1')).resolves.toMatchObject({ id: 'cfg-1' });
    expect(commands.count('testProvider')).toBe(1);

    await expect(controller.refreshIfStale('cfg-1')).resolves.toBe('refreshed');
    expect(controller.getView('cfg-1').lastError).toBeNull();
    expect(controller.getView('cfg-1').backoffUntil).toBeNull();
    controller.dispose();
  });

  test('marks a provider stale when the sync store is not ready', async () => {
    const store = createFakeProviderStore(
      [
        providerSnapshot('cfg-1', {
          catalog: { models: [], fetchedAt: '2026-12-25T00:09:30.000Z' },
        }),
      ],
      'error',
    );
    const commands = new FakeCommands();
    const controller = new ProviderCatalogController({
      settings: commands,
      providers: store.store,
      now: () => NOW,
    });
    expect(controller.getView('cfg-1')).toMatchObject({
      stale: true,
      syncStatus: 'error',
      checkedAt: '2026-12-25T00:09:30.000Z',
    });
    await expect(controller.refreshIfStale('cfg-1')).resolves.toBe('refreshed');
    expect(commands.count('refreshCatalog')).toBe(1);
    controller.dispose();
  });

  test('redacts host paths from refresh failure diagnostics', async () => {
    const store = createFakeProviderStore([
      providerSnapshot('cfg-1', {
        catalog: { models: [], fetchedAt: '2026-12-25T00:00:00.000Z', stale: true },
      }),
    ]);
    const commands = new FakeCommands({
      refresh: () => Promise.reject(new Error('spawn /home/alice/bin/omp failed')),
    });
    const controller = new ProviderCatalogController({
      settings: commands,
      providers: store.store,
      now: () => NOW,
    });
    await expect(controller.refreshIfStale('cfg-1')).resolves.toBe('failed');
    expect(controller.getView('cfg-1').lastError).toEqual({
      code: 'unavailable',
      message: 'spawn [redacted] failed',
      retryable: true,
    });
    controller.dispose();
  });

  test('sends nothing while disconnected and exposes blocked mutation state', async () => {
    const store = createFakeProviderStore(
      [
        providerSnapshot('cfg-1', {
          catalog: { models: [], fetchedAt: '2026-12-25T00:00:00.000Z', stale: true },
        }),
      ],
      'stale',
    );
    const commands = new FakeCommands();
    let connected = false;
    const connectionListeners = new Set<() => void>();
    const controller = new ProviderCatalogController({
      settings: commands,
      providers: store.store,
      isConnected: () => connected,
      subscribeConnection: (listener) => {
        connectionListeners.add(listener);
        return () => connectionListeners.delete(listener);
      },
      now: () => NOW,
    });
    expect(controller.getView('cfg-1')).toMatchObject({
      connected: false,
      canMutate: false,
      stale: true,
      syncStatus: 'stale',
    });
    await expect(controller.refreshIfStale('cfg-1')).resolves.toBe('disconnected');
    await expect(controller.refreshAllIfStale()).resolves.toEqual([
      { configId: 'cfg-1', outcome: 'disconnected' },
    ]);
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
    expect(commands.calls).toHaveLength(0);

    const viewListener = () => {};
    controller.subscribe(viewListener);
    connected = true;
    for (const listener of connectionListeners) listener();
    expect(controller.getView('cfg-1')).toMatchObject({ connected: true, canMutate: true });
    await expect(
      controller.setProviderModels('cfg-1', {
        manual: [{ id: 'manual-model', label: 'Manual' }],
        hidden: ['model-a'],
      }),
    ).resolves.toMatchObject({
      id: 'cfg-1',
      models: { manual: [{ id: 'manual-model' }], hidden: ['model-a'] },
    });
    expect(commands.calls.at(-1)).toMatchObject({
      action: 'setProviderModels',
      args: {
        configId: 'cfg-1',
        models: { manual: [{ id: 'manual-model' }], hidden: ['model-a'] },
      },
    });
    await expect(controller.refreshCatalog('cfg-1')).resolves.toMatchObject({ id: 'cfg-1' });
    controller.dispose();
  });

  test('caches provider types when connected and serves them with filters while disconnected', async () => {
    const storage = new MemoryKeyValueStorage();
    const cache = createProviderTypesCache({ storage, daemonId: 'daemon-identity-1234567890' });
    const commands = new FakeCommands({
      getProviderTypes: () => Promise.resolve(validTypes),
    });
    const store = createFakeProviderStore([]);
    let connected = true;
    const controller = new ProviderCatalogController({
      settings: commands,
      providers: store.store,
      isConnected: () => connected,
      providerTypesCache: cache,
    });
    await expect(controller.getProviderTypes()).resolves.toEqual(validTypes);
    await cache.flush();
    connected = false;
    await expect(controller.getProviderTypes()).resolves.toEqual(validTypes);
    await expect(controller.getProviderTypes(['missing'])).resolves.toEqual({
      ...validTypes,
      types: [],
    });
    expect(commands.count('getProviderTypes')).toBe(1);
    controller.dispose();
  });
});

describe('LlmSettingsClient provider discovery and curation', () => {
  test('strips secret-looking settings from validated provider snapshots', async () => {
    const host = new FakeHost();
    const client = createLlmSettingsClient(host, { requestIdFactory: () => 'req-secret' });
    const promise = client.refreshCatalog('cfg-1');
    host.requests.at(-1)!.resolve({
      requestId: 'req-secret',
      action: 'refreshCatalog',
      result: {
        snapshot: providerSnapshot('cfg-1', {
          settings: {
            model: 'default-model',
            endpoint: 'http://localhost:11434',
            apiKey: 'sk-secret-value',
            accessToken: 'sk-access-token',
          },
          secretPresence: { apiKey: true, accessToken: false },
        }),
      },
    });
    const result = await promise;
    expect(result.snapshot.settings).toEqual({
      model: 'default-model',
      endpoint: 'http://localhost:11434',
    });
    expect(result.snapshot.secretPresence).toEqual({ apiKey: true, accessToken: false });
    expect(JSON.stringify(result)).not.toContain('sk-secret-value');
    expect(JSON.stringify(result)).not.toContain('sk-access-token');
  });

  test('rejects malformed command arguments before sending any request', async () => {
    const host = new FakeHost();
    const client = createLlmSettingsClient(host, { requestIdFactory: () => 'req-invalid' });
    await expect(client.setProviderModels('', { manual: [], hidden: [] })).rejects.toMatchObject({
      envelope: { code: 'invalid_request' },
    });
    await expect(
      client.setProviderModels('cfg-1', { manual: [{ id: '   ' }], hidden: [] }),
    ).rejects.toMatchObject({ envelope: { code: 'invalid_request' } });
    await expect(client.getProviderTypes(['omp', 'omp'])).rejects.toMatchObject({
      envelope: { code: 'invalid_request' },
    });
    await expect(client.getProviderTypes([''])).rejects.toMatchObject({
      envelope: { code: 'invalid_request' },
    });
    await expect(client.getTask('')).rejects.toMatchObject({
      envelope: { code: 'invalid_request' },
    });
    await expect(client.cancelTask('')).rejects.toMatchObject({
      envelope: { code: 'invalid_request' },
    });
    await expect(client.refreshCatalog('   ')).rejects.toMatchObject({
      envelope: { code: 'invalid_request' },
    });
    await expect(
      client.submitTask({
        idempotencyKey: '',
        purpose: 'chat',
        messages: [{ role: 'user', content: 'hi' }],
        budget: { maxWallMs: 1_000 },
        deadlineAt: '2026-12-25T00:00:00.000Z',
      }),
    ).rejects.toMatchObject({ envelope: { code: 'invalid_request' } });
    await expect(
      client.submitTask({
        idempotencyKey: 'key-1',
        purpose: 'chat',
        messages: [{ role: 'user', content: 'hi' }],
        budget: { maxWallMs: 1_000 },
        deadlineAt: 'not-a-timestamp',
      }),
    ).rejects.toMatchObject({ envelope: { code: 'invalid_request' } });
    expect(host.requests).toHaveLength(0);
  });
  test('sends getProviderTypes and setProviderModels actions and validates results', async () => {
    const host = new FakeHost();
    const client = createLlmSettingsClient(host, { requestIdFactory: () => 'req-1' });

    const typesPromise = client.getProviderTypes();
    const typesRequest = host.requests.at(-1)!;
    expect(typesRequest.message).toEqual({
      type: LLM_SETTINGS_REQUEST_TYPE,
      requestId: 'req-1',
      action: 'getProviderTypes',
      args: {},
    });
    typesRequest.resolve({ requestId: 'req-1', action: 'getProviderTypes', result: validTypes });
    await expect(typesPromise).resolves.toEqual(validTypes);

    const filteredPromise = client.getProviderTypes(['omp']);
    const filteredRequest = host.requests.at(-1)!;
    expect(filteredRequest.message.args).toEqual({ types: ['omp'] });
    filteredRequest.resolve({
      requestId: filteredRequest.message.requestId,
      action: 'getProviderTypes',
      result: { types: validTypes.types },
    });
    await expect(filteredPromise).resolves.toEqual({ types: validTypes.types });

    const curation: ProviderModelCuration = {
      manual: [{ id: 'manual-a', label: 'Manual A', supportsTools: true }],
      hidden: ['model-b'],
    };
    const modelsPromise = client.setProviderModels('cfg-1', curation);
    const modelsRequest = host.requests.at(-1)!;
    expect(modelsRequest.message.action).toBe('setProviderModels');
    expect(modelsRequest.message.args).toEqual({ configId: 'cfg-1', models: curation });
    const snapshot = providerSnapshot('cfg-1', { models: curation });
    modelsRequest.resolve({
      requestId: modelsRequest.message.requestId,
      action: 'setProviderModels',
      result: { snapshot },
    });
    await expect(modelsPromise).resolves.toEqual({ snapshot });
  });

  test('rejects malformed metadata and catalog responses with structured internal errors', async () => {
    const host = new FakeHost();
    const client = createLlmSettingsClient(host, {
      requestIdFactory: () => `req-${host.requests.length + 1}`,
    });

    const malformedTypes = client.getProviderTypes();
    host.requests.at(-1)!.resolve({
      requestId: host.requests.at(-1)!.message.requestId,
      action: 'getProviderTypes',
      result: {
        types: [
          {
            type: 'omp',
            label: 'OMP',
            configFields: [{ kind: 'select', key: 'mode', label: 'Mode', options: [] }],
          },
        ],
      },
    });
    await expect(malformedTypes).rejects.toBeInstanceOf(LlmSettingsError);
    await expect(malformedTypes).rejects.toMatchObject({
      envelope: { code: 'internal' },
    });

    const badFieldKind = client.getProviderTypes();
    host.requests.at(-1)!.resolve({
      requestId: host.requests.at(-1)!.message.requestId,
      action: 'getProviderTypes',
      result: {
        types: [
          {
            type: 'omp',
            label: 'OMP',
            configFields: [{ kind: 'mystery', key: 'x', label: 'X' }],
          },
        ],
      },
    });
    await expect(badFieldKind).rejects.toMatchObject({
      name: 'LlmSettingsError',
      envelope: { code: 'internal' },
    });

    const malformedCatalog = client.refreshCatalog('cfg-1');
    host.requests.at(-1)!.resolve({
      requestId: host.requests.at(-1)!.message.requestId,
      action: 'refreshCatalog',
      result: {
        snapshot: {
          ...providerSnapshot('cfg-1'),
          catalog: { models: 'not-an-array' },
        },
      },
    });
    await expect(malformedCatalog).rejects.toMatchObject({
      name: 'LlmSettingsError',
      envelope: { code: 'internal' },
    });

    const malformedProbe = client.testProvider('cfg-1');
    host.requests.at(-1)!.resolve({
      requestId: host.requests.at(-1)!.message.requestId,
      action: 'testProvider',
      result: { snapshot: { id: 'cfg-1' } },
    });
    await expect(malformedProbe).rejects.toBeInstanceOf(LlmSettingsError);

    const malformedCuration = client.setProviderModels('cfg-1', { manual: [], hidden: [] });
    host.requests.at(-1)!.resolve({
      requestId: host.requests.at(-1)!.message.requestId,
      action: 'setProviderModels',
      result: {
        snapshot: providerSnapshot('cfg-1', { catalog: { models: [], fetchedAt: 42 as never } }),
      },
    });
    await expect(malformedCuration).rejects.toMatchObject({
      name: 'LlmSettingsError',
      envelope: { code: 'internal' },
    });
  });

  test('connection gate rejects every settings command without sending a request', async () => {
    const host = new FakeHost();
    const client = createLlmSettingsClient(host, { isConnected: () => false });
    await expect(client.getProviderTypes()).rejects.toBeInstanceOf(SyncRpcError);
    await expect(client.refreshCatalog('cfg-1')).rejects.toBeInstanceOf(SyncRpcError);
    await expect(client.testProvider('cfg-1')).rejects.toBeInstanceOf(SyncRpcError);
    await expect(
      client.setProviderModels('cfg-1', { manual: [], hidden: [] }),
    ).rejects.toBeInstanceOf(SyncRpcError);
    await expect(
      client.setProviderConfig({
        id: 'cfg-1',
        type: 'omp',
        label: 'Provider',
        enabled: true,
        settings: {},
        tools: { enabled: true, disabledTools: [] },
      }),
    ).rejects.toBeInstanceOf(SyncRpcError);
    expect(host.requests).toHaveLength(0);
  });
});

describe('provider view refresh outcomes', () => {
  test('open returns missing and disabled without requests', async () => {
    const store = createFakeProviderStore([
      providerSnapshot('disabled', { enabled: false, status: { state: 'disabled' } }),
    ]);
    const commands = new FakeCommands();
    const controller = new ProviderCatalogController({
      settings: commands,
      providers: store.store,
      now: () => NOW,
    });
    await expect(controller.refreshIfStale('unknown')).resolves.toBe('missing');
    await expect(controller.refreshIfStale('disabled')).resolves.toBe('disabled');
    expect(commands.calls).toHaveLength(0);
    controller.dispose();
    await flush();
  });
});
