// New file (not derived from Paseo): tests for the MobX LLM settings/catalog model.

import { afterEach, describe, expect, test, vi } from 'vitest';
import type {
  LlmRecoveryStatus,
  ProviderConfig,
  ProviderConfigSnapshot,
  ProviderModelCuration,
  ProviderTypesResult,
  RoutingConfig,
} from '@ophinion/protocol/llm';
import {
  LlmSettingsError,
  createProviderCatalogController,
  encodeLlmRouteId,
  type LlmSettingsResults,
  type LlmSettingsSetGrantArgs,
  type ProviderCatalogController,
  type ProviderRefreshBackoff,
} from '@ophinion/client/llm';
import type { CollectionState, SyncSnapshot, SyncStatus, SyncStore } from '@ophinion/client/sync';
import type {
  LlmConnectionHandle,
  LlmConnectionStatus,
  LlmSettingsCommands,
  LlmSessionStores,
} from './connection';
import { LLM_CHAT_CALLER_ID, LlmSettingsModel } from './model';

const NOW = Date.parse('2026-12-25T00:10:00.000Z');
const FRESH_WINDOW = 5 * 60_000;
const RUNTIME_TOKEN = 'runtime-secret-token';
const SECRET_VALUE = 'write-only-secret-value';

const TYPES: ProviderTypesResult = {
  daemonId: 'daemon-1',
  types: [
    {
      type: 'omp',
      label: 'OMP',
      configFields: [
        { kind: 'command', key: 'command', label: 'Command', required: true, defaultValue: 'omp' },
        { kind: 'text', key: 'model', label: 'Model', required: true },
        {
          kind: 'select',
          key: 'mode',
          label: 'Mode',
          options: [
            { value: 'safe', label: 'Safe' },
            { value: 'full', label: 'Full' },
          ],
          defaultValue: 'safe',
        },
        { kind: 'number', key: 'timeoutMs', label: 'Timeout', min: 100, max: 60_000 },
        { kind: 'secret', key: 'apiKey', label: 'API key' },
      ],
    },
  ],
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
    settings: { command: 'omp', model: 'model-a' },
    tools: { enabled: false, disabledTools: [] },
    status: { state: 'ready' },
    capabilities: {
      structuredOutput: true,
      streaming: true,
      vision: false,
      toolCalling: false,
      harnessTools: false,
      coreMcpTools: false,
      toolCategories: [],
      permissionTiers: [],
      usageReporting: true,
      costReporting: true,
      modelDiscovery: true,
    },
    catalog: {
      models: [{ id: 'model-a', label: 'Model A', supportsTools: false }],
      fetchedAt: '2026-12-25T00:09:00.000Z',
    },
    consents: { hostTools: false, network: false },
    secretPresence: {},
    ...overrides,
  };
}

function snapshotFromConfig(
  config: ProviderConfig,
  overrides: Partial<ProviderConfigSnapshot> = {},
): ProviderConfigSnapshot {
  return providerSnapshot(config.id, {
    type: config.type,
    label: config.label,
    enabled: config.enabled,
    settings: config.settings,
    tools: config.tools,
    ...(config.models !== undefined ? { models: config.models } : {}),
    ...overrides,
  });
}

function validConfig(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: 'omp-1',
    type: 'omp',
    label: 'OMP local',
    enabled: true,
    settings: { command: 'omp', model: 'model-a', mode: 'safe', timeoutMs: 30_000 },
    tools: { enabled: false, disabledTools: [] },
    ...overrides,
  };
}

interface FakeStore<T> {
  readonly store: SyncStore<CollectionState<T, null>>;
  set(items: readonly T[], status?: SyncStatus): void;
  status(): SyncStatus;
}

function createFakeStore<T>(
  initial: readonly T[],
  idOf: (item: T) => string,
  initialStatus: SyncStatus = 'ready',
): FakeStore<T> {
  const listeners = new Set<() => void>();
  const state = (items: readonly T[]): CollectionState<T, null> => ({
    items: [...items],
    byId: new Map(items.map((item) => [idOf(item), item])),
    meta: null,
  });
  let snapshot: SyncSnapshot<CollectionState<T, null>> = {
    status: initialStatus,
    data: state(initial),
    hasOlder: false,
    loadingOlder: false,
    error: null,
    pending: new Set(),
    rejected: new Map(),
  };
  const notify = (): void => {
    for (const listener of Array.from(listeners)) listener();
  };
  const store: SyncStore<CollectionState<T, null>> = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    retry: () => {},
    loadOlder: () => Promise.resolve(),
    read: () => Promise.resolve(snapshot.data),
    optimistic: () => ({ commit: () => {}, rollback: () => {} }),
  };
  return {
    store,
    set(items, status = initialStatus) {
      snapshot = { ...snapshot, status, data: state(items), error: null };
      notify();
    },
    status: () => snapshot.status,
  };
}

interface CommandBehavior {
  setProviderConfig?: (config: ProviderConfig) => Promise<{ snapshot: ProviderConfigSnapshot }>;
  setProviderModels?: (
    configId: string,
    models: ProviderModelCuration,
  ) => Promise<{ snapshot: ProviderConfigSnapshot }>;
  getProviderTypes?: () => Promise<ProviderTypesResult>;
  removeProviderConfig?: (configId: string) => Promise<{ configId: string; removed: true }>;
  setSecret?: (
    target: 'provider' | 'mcp',
    id: string,
    key: string,
    value: string,
  ) => Promise<{
    target: 'provider' | 'mcp';
    id: string;
    key: string;
    present: boolean;
    presence: Record<string, boolean>;
  }>;
  clearSecret?: (
    target: 'provider' | 'mcp',
    id: string,
    key: string,
  ) => Promise<{
    target: 'provider' | 'mcp';
    id: string;
    key: string;
    present: false;
    presence: Record<string, boolean>;
  }>;
  testProvider?: (configId: string) => Promise<{ snapshot: ProviderConfigSnapshot }>;
  refreshCatalog?: (configId: string) => Promise<{ snapshot: ProviderConfigSnapshot }>;
  setRouting?: (routing: RoutingConfig | null) => Promise<{ routing: RoutingConfig | null }>;
  setGrant?: (args: LlmSettingsSetGrantArgs) => Promise<LlmSettingsResults['setGrant']>;
}

class FakeCommands implements LlmSettingsCommands {
  readonly calls: Array<{ action: string; args: unknown }> = [];
  readonly behavior: CommandBehavior;
  providerTypes: ProviderTypesResult = TYPES;
  readonly presence = new Map<string, Record<string, boolean>>();

  constructor(behavior: CommandBehavior = {}) {
    this.behavior = behavior;
  }

  private record(action: string, args: unknown): void {
    this.calls.push({ action, args });
  }

  count(action: string): number {
    return this.calls.filter((call) => call.action === action).length;
  }

  setProviderConfig(config: ProviderConfig): Promise<{ snapshot: ProviderConfigSnapshot }> {
    this.record('setProviderConfig', config);
    if (this.behavior.setProviderConfig) return this.behavior.setProviderConfig(config);
    return Promise.resolve({ snapshot: snapshotFromConfig(config) });
  }

  setProviderModels(
    configId: string,
    models: ProviderModelCuration,
  ): Promise<{ snapshot: ProviderConfigSnapshot }> {
    this.record('setProviderModels', { configId, models });
    if (this.behavior.setProviderModels) return this.behavior.setProviderModels(configId, models);
    return Promise.resolve({ snapshot: providerSnapshot(configId, { models }) });
  }

  getProviderTypes(): Promise<ProviderTypesResult> {
    this.record('getProviderTypes', undefined);
    if (this.behavior.getProviderTypes) return this.behavior.getProviderTypes();
    return Promise.resolve(this.providerTypes);
  }

  removeProviderConfig(configId: string): Promise<{ configId: string; removed: true }> {
    this.record('removeProviderConfig', configId);
    if (this.behavior.removeProviderConfig) return this.behavior.removeProviderConfig(configId);
    return Promise.resolve({ configId, removed: true });
  }

  setSecret(
    target: 'provider' | 'mcp',
    id: string,
    key: string,
    value: string,
  ): Promise<{
    target: 'provider' | 'mcp';
    id: string;
    key: string;
    present: boolean;
    presence: Record<string, boolean>;
  }> {
    this.record('setSecret', { target, id, key, value });
    if (this.behavior.setSecret) return this.behavior.setSecret(target, id, key, value);
    const presence = {
      ...(this.presence.get(id) ?? {}),
      ...(target === 'provider' ? { [key]: true } : {}),
    };
    this.presence.set(id, presence);
    return Promise.resolve({ target, id, key, present: true, presence });
  }

  clearSecret(
    target: 'provider' | 'mcp',
    id: string,
    key: string,
  ): Promise<{
    target: 'provider' | 'mcp';
    id: string;
    key: string;
    present: false;
    presence: Record<string, boolean>;
  }> {
    this.record('clearSecret', { target, id, key });
    if (this.behavior.clearSecret) return this.behavior.clearSecret(target, id, key);
    const presence = {
      ...(this.presence.get(id) ?? {}),
      ...(target === 'provider' ? { [key]: false } : {}),
    };
    this.presence.set(id, presence);
    return Promise.resolve({ target, id, key, present: false, presence });
  }

  testProvider(configId: string): Promise<{ snapshot: ProviderConfigSnapshot }> {
    this.record('testProvider', configId);
    if (this.behavior.testProvider) return this.behavior.testProvider(configId);
    return Promise.resolve({ snapshot: providerSnapshot(configId) });
  }

  refreshCatalog(configId: string): Promise<{ snapshot: ProviderConfigSnapshot }> {
    this.record('refreshCatalog', configId);
    if (this.behavior.refreshCatalog) return this.behavior.refreshCatalog(configId);
    return Promise.resolve({ snapshot: providerSnapshot(configId) });
  }

  setRouting(routing: RoutingConfig | null): Promise<{ routing: RoutingConfig | null }> {
    this.record('setRouting', routing);
    if (this.behavior.setRouting) return this.behavior.setRouting(routing);
    return Promise.resolve({ routing });
  }

  setGrant(args: LlmSettingsSetGrantArgs): Promise<LlmSettingsResults['setGrant']> {
    this.record('setGrant', args);
    if (this.behavior.setGrant) return this.behavior.setGrant(args);
    return Promise.resolve(args as LlmSettingsResults['setGrant']);
  }

  submitTask(): Promise<never> {
    return Promise.reject(new Error('submitTask is not used in this model test'));
  }

  getTask(): Promise<never> {
    return Promise.reject(new Error('getTask is not used in this model test'));
  }

  cancelTask(): Promise<never> {
    return Promise.reject(new Error('cancelTask is not used in this model test'));
  }
}

class FakeConnection implements LlmConnectionHandle {
  status: LlmConnectionStatus = 'ready';
  error: string | null = null;
  desktop = false;
  daemonId: string | null = 'daemon-1';
  scopeKey: string | null = 'daemon:daemon-1';
  clearEpoch = 1;
  sessionGeneration = 1;
  readonly stores: LlmSessionStores;
  readonly controller: ProviderCatalogController;
  readonly settings: FakeCommands;
  readonly connectSpy = vi.fn<(endpoint: string, token: string) => void>();
  readonly startSharedSpy = vi.fn<() => void>();
  readonly disconnectSpy = vi.fn<() => void>();
  readonly disposeSpy = vi.fn<() => void>();
  private readonly listeners = new Set<() => void>();
  private readonly providerStore: FakeStore<ProviderConfigSnapshot>;
  private readonly routingStore: FakeStore<RoutingConfig>;
  private readonly recoveryStore: FakeStore<LlmRecoveryStatus>;

  constructor(
    options: {
      readonly now?: () => number;
      readonly freshnessWindowMs?: number;
      readonly backoff?: ProviderRefreshBackoff;
      readonly status?: LlmConnectionStatus;
      readonly providers?: readonly ProviderConfigSnapshot[];
      readonly providerStatus?: SyncStatus;
      readonly routing?: readonly RoutingConfig[];
      readonly recovery?: readonly LlmRecoveryStatus[];
      readonly behavior?: CommandBehavior;
    } = {},
  ) {
    this.status = options.status ?? 'ready';
    this.settings = new FakeCommands(options.behavior ?? {});
    this.providerStore = createFakeStore(
      options.providers ?? [],
      (item) => item.id,
      options.providerStatus ?? 'ready',
    );
    this.routingStore = createFakeStore(options.routing ?? [], () => 'routing');
    this.recoveryStore = createFakeStore(options.recovery ?? [], () => 'status');
    this.stores = {
      providers: this.providerStore.store,
      routing: this.routingStore.store,
      recovery: this.recoveryStore.store,
    };
    this.controller = createProviderCatalogController({
      settings: this.settings,
      providers: this.stores.providers,
      isConnected: () => this.isConnected,
      subscribeConnection: (listener) => this.addChangeListener(listener),
      ...(options.now ? { now: options.now } : {}),
      ...(options.freshnessWindowMs !== undefined
        ? { freshnessWindowMs: options.freshnessWindowMs }
        : {}),
      ...(options.backoff ? { backoff: options.backoff } : {}),
    });
  }

  get isConnected(): boolean {
    return this.status === 'ready' && this.stores !== null;
  }

  addChangeListener(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  startShared(): void {
    this.startSharedSpy();
  }

  connect(endpoint: string, token: string): void {
    this.connectSpy(endpoint, token);
    this.status = 'connecting';
    this.emit();
  }

  disconnect(): void {
    this.disconnectSpy();
    this.status = 'disconnected';
    this.emit();
  }

  dispose(): void {
    this.disposeSpy();
    this.controller.dispose();
    this.status = 'disconnected';
    this.scopeKey = null;
  }

  redact(text: string): string {
    return text.split(RUNTIME_TOKEN).join('[redacted]');
  }

  emit(): void {
    for (const listener of Array.from(this.listeners)) listener();
  }

  setProviders(items: readonly ProviderConfigSnapshot[], status: SyncStatus = 'ready'): void {
    this.providerStore.set(items, status);
  }

  setRouting(items: readonly RoutingConfig[]): void {
    this.routingStore.set(items);
  }

  setRecovery(items: readonly LlmRecoveryStatus[]): void {
    this.recoveryStore.set(items);
  }

  setProviderTypes(types: ProviderTypesResult): void {
    this.settings.providerTypes = types;
  }

  switchDaemon(daemonId: string, providers: readonly ProviderConfigSnapshot[]): void {
    this.daemonId = daemonId;
    this.scopeKey = `daemon:${daemonId}`;
    this.clearEpoch += 1;
    this.sessionGeneration += 1;
    this.routingStore.set([]);
    this.recoveryStore.set([]);
    this.providerStore.set(providers, 'ready');
    this.emit();
  }

  listenerCount(): number {
    return this.listeners.size;
  }
}

const models: LlmSettingsModel[] = [];

afterEach(() => {
  for (const model of models.splice(0)) model.dispose();
});

async function flush(turns = 10): Promise<void> {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
}

async function makeModel(options: ConstructorParameters<typeof FakeConnection>[0] = {}): Promise<{
  readonly connection: FakeConnection;
  readonly model: LlmSettingsModel;
}> {
  const connection = new FakeConnection({
    now: () => NOW,
    freshnessWindowMs: FRESH_WINDOW,
    ...options,
  });
  const model = new LlmSettingsModel(connection, {
    now: () => NOW,
    freshnessWindowMs: FRESH_WINDOW,
  });
  models.push(model);
  model.start();
  await flush();
  return { connection, model };
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function observableState(model: LlmSettingsModel): string {
  return JSON.stringify({
    providers: model.providers,
    providerTypes: model.providerTypes,
    routing: model.routing,
    recovery: model.recovery,
    providerActionError: model.providerActionError,
    providerFieldErrors: model.providerFieldErrors,
    secretError: model.secretError,
    chatGrantError: model.chatGrantError,
    endpointDraft: model.endpointDraft,
    tokenDraft: model.tokenDraft,
    connectionError: model.connectionError,
    connectError: model.connectError,
  });
}

describe('LlmSettingsModel connection lifecycle', () => {
  test('start attaches to the shared connection and dispose detaches and clears', async () => {
    const { connection, model } = await makeModel({
      providers: [providerSnapshot('omp-1')],
    });
    expect(connection.startSharedSpy).toHaveBeenCalledTimes(1);
    expect(connection.listenerCount()).toBe(2);
    expect(model.providers).toHaveLength(1);

    model.dispose();
    expect(connection.disposeSpy).toHaveBeenCalledTimes(1);
    expect(connection.listenerCount()).toBe(0);
    expect(model.providers).toEqual([]);
    expect(model.modelOptions).toEqual([]);
    expect(model.connectionStatus).toBe('disconnected');
  });

  test('direct connect trims input and clears the token after handoff', async () => {
    const { connection, model } = await makeModel({ status: 'disconnected' });
    model.setEndpointDraft(' ws://127.0.0.1:4317 ');
    model.setTokenDraft('direct-secret-token');
    model.connect();
    expect(connection.connectSpy).toHaveBeenCalledWith(
      'ws://127.0.0.1:4317',
      'direct-secret-token',
    );
    expect(model.tokenDraft).toBe('');
    expect(observableState(model)).not.toContain('direct-secret-token');
  });
});

describe('LlmSettingsModel catalog mapping', () => {
  test('maps provider catalogs to routes with ready and unavailable states', async () => {
    const ready = providerSnapshot('p1', {
      label: 'Ready provider',
      catalog: {
        models: [
          {
            id: 'org/model',
            label: 'Org Model',
            supportsTools: true,
            thinkingOptions: ['low', 'high'],
            contextWindow: 8000,
          },
        ],
        fetchedAt: '2026-12-25T00:09:00.000Z',
      },
    });
    const disabled = providerSnapshot('p2', {
      enabled: false,
      status: { state: 'disabled' },
      catalog: {
        models: [{ id: 'm2', label: 'Model 2', supportsTools: false }],
        fetchedAt: '2026-12-25T00:09:00.000Z',
      },
    });
    const unauthenticated = providerSnapshot('p3', {
      status: { state: 'unauthenticated' },
      catalog: {
        models: [{ id: 'm3', label: 'Model 3', supportsTools: false }],
        fetchedAt: '2026-12-25T00:09:00.000Z',
      },
    });
    const unreachable = providerSnapshot('p4', {
      status: { state: 'unreachable' },
      catalog: {
        models: [{ id: 'm4', label: 'Model 4', supportsTools: false }],
        fetchedAt: '2026-12-25T00:09:00.000Z',
      },
    });
    const { model } = await makeModel({
      providers: [ready, disabled, unauthenticated, unreachable],
    });

    const options = model.modelOptions;
    expect(options[0]).toEqual({
      id: encodeLlmRouteId('p1', 'org/model'),
      label: 'Org Model',
      providerLabel: 'Ready provider',
      status: 'ready',
      reasoningLevels: ['low', 'high'],
      contextWindow: 8000,
    });
    expect(options[1]).toMatchObject({ status: 'unavailable', unavailableReason: 'disabled' });
    expect(options[2]).toMatchObject({
      status: 'unavailable',
      unavailableReason: 'unauthenticated',
    });
    expect(options[3]).toMatchObject({ status: 'unavailable', unavailableReason: 'unreachable' });

    expect(model.providers.map((view) => [view.configId, view.status, view.enabled])).toEqual([
      ['p1', 'ready', true],
      ['p2', 'disabled', false],
      ['p3', 'unauthenticated', true],
      ['p4', 'unreachable', true],
    ]);
  });

  test('shows stale and unchecked catalog states without fabricating check times', async () => {
    const stale = providerSnapshot('stale', {
      catalog: {
        models: [{ id: 'm1', label: 'Model 1', supportsTools: false }],
        fetchedAt: '2026-12-25T00:00:00.000Z',
        stale: true,
      },
    });
    const unchecked = providerSnapshot('unchecked', {
      catalog: { models: [{ id: 'm2', label: 'Model 2', supportsTools: false }] },
    });
    const { connection, model } = await makeModel({
      providers: [stale, unchecked],
      providerStatus: 'stale',
    });
    const staleView = model.providerView('stale');
    expect(staleView?.stale).toBe(true);
    expect(staleView?.checkedAt).toBe('2026-12-25T00:00:00.000Z');
    expect(staleView?.freshnessReason).toBe('stale-flag');
    expect(staleView?.models).toHaveLength(1);

    connection.setProviders([stale, unchecked], 'ready');
    const uncheckedView = model.providerView('unchecked');
    expect(uncheckedView?.stale).toBe(true);
    expect(uncheckedView?.checkedAt).toBeNull();
    expect(uncheckedView?.unchecked).toBe(true);
    expect(uncheckedView?.freshnessReason).toBe('unchecked');
    expect(model.modelOptions[0]).toMatchObject({
      status: 'unavailable',
      unavailableReason: 'stale',
    });
    expect(model.modelOptions[1]).toMatchObject({ status: 'ready', stale: true });
  });

  test('age alone does not block a live model, but unsynced rows cannot be selected', async () => {
    const expired = providerSnapshot('p1', {
      catalog: {
        models: [{ id: 'm', label: 'Model', supportsTools: true }],
        fetchedAt: '2026-12-25T00:00:00.000Z',
      },
    });
    const { connection, model } = await makeModel({
      providers: [expired],
      providerStatus: 'stale',
    });
    expect(model.modelOptions[0]?.status).toBe('unavailable');
    connection.setProviders([expired], 'ready');
    expect(model.modelOptions[0]).toMatchObject({ status: 'ready', stale: true });
  });

  test('keeps last non-empty rows while refreshing and coalesces concurrent opens', async () => {
    const stale = providerSnapshot('p1', {
      catalog: {
        models: [{ id: 'old-model', label: 'Old model', supportsTools: false }],
        fetchedAt: '2026-12-25T00:00:00.000Z',
        stale: true,
      },
    });
    const refresh = deferred<{ snapshot: ProviderConfigSnapshot }>();
    const { connection, model } = await makeModel({
      providers: [stale],
      providerStatus: 'stale',
      behavior: { refreshCatalog: () => refresh.promise },
    });
    expect(model.providerView('p1')?.models.map((item) => item.id)).toEqual(['old-model']);

    const first = model.openCatalog();
    const second = model.openCatalog();
    await flush();
    expect(connection.settings.count('refreshCatalog')).toBe(1);
    expect(model.providerView('p1')?.refreshing).toBe(true);
    expect(model.providerView('p1')?.models.map((item) => item.id)).toEqual(['old-model']);

    connection.setProviders(
      [
        providerSnapshot('p1', {
          catalog: {
            models: [],
            fetchedAt: '2026-12-25T00:09:00.000Z',
            stale: true,
          },
        }),
      ],
      'ready',
    );
    expect(model.providerView('p1')?.models.map((item) => item.id)).toEqual(['old-model']);

    const fresh = providerSnapshot('p1', {
      catalog: {
        models: [{ id: 'new-model', label: 'New model', supportsTools: false }],
        fetchedAt: '2026-12-25T00:09:30.000Z',
      },
    });
    refresh.resolve({ snapshot: fresh });
    connection.setProviders([fresh], 'ready');
    await Promise.all([first, second]);
    expect(connection.settings.count('refreshCatalog')).toBe(1);
    expect(model.providerView('p1')?.refreshing).toBe(false);
    expect(model.providerView('p1')?.stale).toBe(false);
    expect(model.providerView('p1')?.models.map((item) => item.id)).toEqual(['new-model']);
  });

  test('keeps rows and exposes a safe diagnostic when refresh fails', async () => {
    const stale = providerSnapshot('p1', {
      catalog: {
        models: [{ id: 'model-a', label: 'Model A', supportsTools: false }],
        fetchedAt: '2026-12-25T00:00:00.000Z',
        stale: true,
      },
    });
    const { model } = await makeModel({
      providers: [stale],
      providerStatus: 'stale',
      behavior: {
        refreshCatalog: () =>
          Promise.reject(
            new LlmSettingsError({
              code: 'llm_unavailable',
              message: `Refresh failed ${RUNTIME_TOKEN} token=abc /home/secret`,
              retryable: true,
            }),
          ),
      },
    });
    const result = await model.refreshProvider('p1');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message.length).toBeLessThanOrEqual(240);
      expect(result.message).not.toContain(RUNTIME_TOKEN);
      expect(result.message).not.toContain('token=abc');
      expect(result.message).not.toContain('/home/secret');
    }
    const view = model.providerView('p1');
    expect(view?.models.map((item) => item.id)).toEqual(['model-a']);
    expect(view?.stale).toBe(true);
    expect(view?.lastError?.message).not.toContain(RUNTIME_TOKEN);
    expect(view?.lastError?.message).not.toContain('/home/secret');
    expect(view?.lastError?.code).toBe('llm_unavailable');
    expect(model.providerActionError).not.toContain('/home/secret');
  });

  test('clears providers, catalogs, metadata, routing and secrets on daemon switch', async () => {
    const initial = providerSnapshot('p1', { label: 'Daemon one provider' });
    const routing: RoutingConfig = {
      defaultRoute: { configId: 'p1', model: 'model-a' },
      purposes: {},
    };
    const recovery: LlmRecoveryStatus = {
      state: 'ready',
      admissionPaused: false,
      pendingTransitions: 0,
      pendingPermissionWrites: 0,
      updatedAt: '2026-12-25T00:09:00.000Z',
    };
    const { connection, model } = await makeModel({
      providers: [initial],
      routing: [routing],
      recovery: [recovery],
    });
    expect(model.providers).toHaveLength(1);
    expect(model.providerTypesLoaded).toBe(true);
    expect(model.routing).toEqual(routing);
    expect(model.recovery).toEqual(recovery);

    await model.setProviderSecret('p1', 'apiKey', SECRET_VALUE);
    expect(model.providerView('p1')?.secretPresence.apiKey).toBe(true);

    connection.switchDaemon('daemon-2', []);
    expect(model.daemonId).toBe('daemon-2');
    expect(model.providers).toEqual([]);
    expect(model.modelOptions).toEqual([]);
    expect(model.providerTypes).toEqual([]);
    expect(model.providerTypesLoaded).toBe(false);
    expect(model.routing).toBeNull();
    expect(model.recovery).toBeNull();
    expect(model.chatAccess).toBe('unknown');
    expect(model.providerActionError).toBeNull();
    expect(model.secretError).toBeNull();
    expect(observableState(model)).not.toContain(SECRET_VALUE);
  });

  test('never stores secret values and scrubs diagnostics in model state', async () => {
    const withSecret = providerSnapshot('p1', {
      settings: { command: 'omp', model: 'model-a', apiKey: 'leaked-secret-key' },
      secretPresence: { apiKey: true },
      status: { state: 'unauthenticated', diagnostic: 'auth failed token=abc /home/secret' },
      diagnostic: 'raw diagnostic /home/secret',
    });
    const { model } = await makeModel({ providers: [withSecret] });
    const view = model.providerView('p1');
    expect(view?.secretPresence).toEqual({ apiKey: true });
    expect(view?.config.settings).not.toHaveProperty('apiKey');
    expect(view?.statusDiagnostic).not.toContain('token=abc');
    expect(view?.statusDiagnostic).not.toContain('/home/secret');
    expect(view?.diagnostic).not.toContain('/home/secret');
    expect(observableState(model)).not.toContain('leaked-secret-key');
    expect(observableState(model)).not.toContain('/home/secret');

    await model.setProviderSecret('p1', 'apiKey', SECRET_VALUE);
    expect(observableState(model)).not.toContain(SECRET_VALUE);
    expect(model.providerView('p1')?.secretPresence.apiKey).toBe(true);
  });
});

describe('LlmSettingsModel provider management', () => {
  test('validates provider configuration fields before calling the daemon', async () => {
    const { connection, model } = await makeModel();
    expect(model.providerTypesLoaded).toBe(true);

    const blank = await model.saveProvider(
      validConfig({ id: ' ', label: ' ', type: 'Bad_Type', settings: {} }),
    );
    expect(blank.ok).toBe(false);
    if (!blank.ok) {
      expect(blank.fieldErrors.id).toBeDefined();
      expect(blank.fieldErrors.label).toBeDefined();
      expect(blank.fieldErrors.type).toBeDefined();
    }
    expect(connection.settings.count('setProviderConfig')).toBe(0);

    const missing = await model.saveProvider(
      validConfig({ settings: { mode: 'safe', timeoutMs: 30_000 } }),
    );
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.fieldErrors['settings.command']).toBeDefined();
      expect(missing.fieldErrors['settings.model']).toBeDefined();
    }

    const invalidValues = await model.saveProvider(
      validConfig({
        settings: { command: 'omp', model: 'm', mode: 'invalid', timeoutMs: 10 },
      }),
    );
    expect(invalidValues.ok).toBe(false);
    if (!invalidValues.ok) {
      expect(invalidValues.fieldErrors['settings.mode']).toBeDefined();
      expect(invalidValues.fieldErrors['settings.timeoutMs']).toBeDefined();
    }
    expect(connection.settings.count('setProviderConfig')).toBe(0);
    expect(model.providerFieldErrors).not.toEqual({});

    const saved = await model.saveProvider(validConfig());
    expect(saved.ok).toBe(true);
    expect(connection.settings.count('setProviderConfig')).toBe(1);
    expect(model.providerActionError).toBeNull();
    expect(model.providerFieldErrors).toEqual({});
  });

  test('maps daemon field validation errors and preserves the previous configuration', async () => {
    const previous = providerSnapshot('omp-1', { label: 'Previous valid' });
    const { model } = await makeModel({
      providers: [previous],
      behavior: {
        setProviderConfig: () =>
          Promise.reject(
            new LlmSettingsError({
              code: 'provider_config_invalid',
              message: `settings.command is required token=abc /home/secret ${RUNTIME_TOKEN}`,
              retryable: false,
              details: { field: 'settings.command' },
            }),
          ),
      },
    });
    const result = await model.saveProvider(validConfig());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.fieldErrors['settings.command']).toBeDefined();
      expect(result.fieldErrors['settings.command']).not.toContain('token=abc');
      expect(result.fieldErrors['settings.command']).not.toContain('/home/secret');
      expect(result.message).not.toContain(RUNTIME_TOKEN);
    }
    expect(model.providerView('omp-1')?.label).toBe('Previous valid');
    expect(model.providerView('omp-1')?.config.settings.command).toBe('omp');
  });

  test('supports enable/disable, remove, unknown type read-only and curation', async () => {
    const current = providerSnapshot('omp-1', { label: 'OMP local' });
    const unknown = providerSnapshot('future-1', { type: 'future', label: 'Future provider' });
    const { connection, model } = await makeModel({ providers: [current, unknown] });
    expect(model.providerView('future-1')?.readOnly).toBe(true);
    expect(model.providerView('future-1')?.typeLabel).toBeNull();
    expect(model.providerView('omp-1')?.typeLabel).toBe('OMP');

    const disabled = await model.setProviderEnabled('omp-1', false);
    expect(disabled.ok).toBe(true);
    const setCall = connection.settings.calls.find((call) => call.action === 'setProviderConfig');
    expect((setCall?.args as ProviderConfig).enabled).toBe(false);

    const removed = await model.removeProvider('omp-1');
    expect(removed.ok).toBe(true);
    expect(connection.settings.calls.at(-1)).toMatchObject({
      action: 'removeProviderConfig',
      args: 'omp-1',
    });

    const curation: ProviderModelCuration = {
      manual: [{ id: 'manual-model', label: 'Manual model' }],
      hidden: ['other-model'],
    };
    const curated = await model.setProviderModels('omp-1', curation);
    expect(curated.ok).toBe(true);
    const modelsCall = connection.settings.calls.find(
      (call) => call.action === 'setProviderModels',
    );
    expect(modelsCall?.args).toEqual({ configId: 'omp-1', models: curation });

    const invalid = await model.setProviderModels('omp-1', {
      manual: [{ id: '' }],
      hidden: [],
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.fieldErrors['models.manual.0.id']).toBeDefined();
  });

  test('write-only secrets use presence-only state and clear cleanly', async () => {
    const { connection, model } = await makeModel({
      providers: [providerSnapshot('omp-1')],
    });
    const set = await model.setProviderSecret('omp-1', 'apiKey', SECRET_VALUE);
    expect(set.ok).toBe(true);
    expect(connection.settings.calls.at(-1)).toMatchObject({
      action: 'setSecret',
      args: { target: 'provider', id: 'omp-1', key: 'apiKey', value: SECRET_VALUE },
    });
    expect(model.providerView('omp-1')?.secretPresence.apiKey).toBe(true);
    expect(observableState(model)).not.toContain(SECRET_VALUE);

    const clear = await model.clearProviderSecret('omp-1', 'apiKey');
    expect(clear.ok).toBe(true);
    expect(connection.settings.calls.at(-1)).toMatchObject({
      action: 'clearSecret',
      args: { target: 'provider', id: 'omp-1', key: 'apiKey' },
    });
    expect(model.providerView('omp-1')?.secretPresence.apiKey).toBe(false);

    const blank = await model.setProviderSecret('omp-1', 'apiKey', '');
    expect(blank.ok).toBe(false);
    expect(model.secretError).toBeDefined();
    expect(connection.settings.count('setSecret')).toBe(1);
  });

  test('keeps rows on provider test failure and exposes a safe bounded error', async () => {
    const { model } = await makeModel({
      providers: [providerSnapshot('omp-1')],
      behavior: {
        testProvider: () =>
          Promise.reject(
            new LlmSettingsError({
              code: 'llm_auth_failed',
              message: `Provider probe failed ${RUNTIME_TOKEN} /home/secret`,
              retryable: false,
            }),
          ),
      },
    });
    const result = await model.testProvider('omp-1');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).not.toContain(RUNTIME_TOKEN);
      expect(result.message).not.toContain('/home/secret');
    }
    expect(model.providerView('omp-1')?.models).toHaveLength(1);
    expect(model.providerView('omp-1')?.lastError?.message).not.toContain('/home/secret');
    expect(model.providerActionError).not.toContain('/home/secret');
  });
});

describe('LlmSettingsModel routing and chat grant', () => {
  test('saves default routing and rejects invalid route input', async () => {
    const { connection, model } = await makeModel();
    const saved = await model.setDefaultRoute({ configId: 'omp-1', model: 'model-a' });
    expect(saved.ok).toBe(true);
    expect(connection.settings.calls.at(-1)).toEqual({
      action: 'setRouting',
      args: { defaultRoute: { configId: 'omp-1', model: 'model-a' }, purposes: {} },
    });
    expect(model.routing).toEqual({
      defaultRoute: { configId: 'omp-1', model: 'model-a' },
      purposes: {},
    });

    const invalid = await model.saveRouting({
      defaultRoute: { configId: '', model: '' },
      purposes: {},
    });
    expect(invalid.ok).toBe(false);
    expect(model.routingError).toBeDefined();
    expect(connection.settings.count('setRouting')).toBe(1);

    const failed = await makeModel({
      behavior: {
        setRouting: () =>
          Promise.reject(
            new LlmSettingsError({
              code: 'no_compatible_provider',
              message: `Route is unavailable ${RUNTIME_TOKEN} /home/secret`,
              retryable: false,
              details: { path: 'defaultRoute' },
            }),
          ),
      },
    });
    const failure = await failed.model.setDefaultRoute({ configId: 'missing' });
    expect(failure.ok).toBe(false);
    if (!failure.ok) {
      expect(failure.message).not.toContain(RUNTIME_TOKEN);
      expect(failure.message).not.toContain('/home/secret');
    }
    expect(failed.model.routingError).not.toContain('/home/secret');
  });

  test('reports missing chat access and grants llm.generate explicitly', async () => {
    const { connection, model } = await makeModel();
    expect(model.chatAccess).toBe('unknown');
    model.reportChatUnauthorized();
    expect(model.chatAccess).toBe('missing');

    const allowed = await model.allowChat();
    expect(allowed.ok).toBe(true);
    expect(connection.settings.calls.at(-1)).toEqual({
      action: 'setGrant',
      args: { target: 'caller', callerId: LLM_CHAT_CALLER_ID, grants: ['llm.generate'] },
    });
    expect(connection.settings.calls.at(-1)).toMatchObject({
      args: { target: 'caller', callerId: 'local', grants: ['llm.generate'] },
    });
    expect(model.chatAccess).toBe('allowed');
    expect(model.chatGrantError).toBeNull();

    const failed = await makeModel({
      behavior: {
        setGrant: () =>
          Promise.reject(
            new LlmSettingsError({
              code: 'unauthorized',
              message: `Grant failed ${RUNTIME_TOKEN} /home/secret`,
              retryable: false,
            }),
          ),
      },
    });
    failed.model.reportChatUnauthorized();
    const denial = await failed.model.allowChat();
    expect(denial.ok).toBe(false);
    if (!denial.ok) {
      expect(denial.message).not.toContain(RUNTIME_TOKEN);
      expect(denial.message).not.toContain('/home/secret');
    }
    expect(failed.model.chatAccess).toBe('missing');
    expect(failed.model.chatGrantBusy).toBe(false);
    expect(failed.model.chatGrantError).not.toContain('/home/secret');
  });

  test('does not mutate or call the daemon while disconnected', async () => {
    const { connection, model } = await makeModel({ status: 'error' });
    connection.status = 'error';
    connection.emit();
    expect(model.connected).toBe(false);
    expect(model.taskClient).toBeNull();

    const save = await model.saveProvider(validConfig());
    expect(save.ok).toBe(false);
    if (!save.ok) expect(save.message).toBeDefined();
    const grant = await model.allowChat();
    expect(grant.ok).toBe(false);
    expect(connection.settings.count('setProviderConfig')).toBe(0);
    expect(connection.settings.count('setGrant')).toBe(0);
  });
});
