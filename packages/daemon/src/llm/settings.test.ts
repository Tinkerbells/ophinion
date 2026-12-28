import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { BUILTIN_PROVIDER_TYPES } from '@ophinion/protocol/llm';
import type {
  ExerciseAction,
  ExerciseResult,
  McpServerCatalog,
  McpServerConfig,
  McpServerSnapshot,
  PermissionRequest,
  PermissionResolution,
  ProviderCapabilities,
  ProviderConfig,
  ProviderConfigField,
  ProviderConfigSnapshot,
  ProviderStatusInfo,
  RoutingConfig,
  TaskRecord,
  TaskSubmitRequest,
  ToolDefinition,
} from '@ophinion/protocol/llm';
import { ChatStoreError } from './chat-store.js';
import { ConfigStore } from './config.js';
import {
  EXERCISE_GENERATION_CALLER_ID,
  EXERCISE_GENERATION_PURPOSE,
  GrantStore,
} from './grants.js';
import { McpManager, type McpServerEntry } from './mcp.js';
import { PermissionEngine } from './permissions.js';
import { ProviderRegistry, type ProviderAdapter } from './registry.js';
import { createBuiltinProviderRegistry } from './providers/builtin-registry.js';
import type { FetchLike } from './providers/types.js';
import { SecretStore, providerSecretKey } from './secrets.js';
import {
  createLlmSettingsRouter,
  handleLlmSettingsRequest,
  type LlmSettingsDeps,
  type LlmSettingsMcpPort,
  type LlmSettingsRequest,
  type LlmSettingsResponse,
  type LlmSettingsTaskPort,
} from './settings.js';
import { SyncSequencer } from '../sync/index.js';
import { createLlmSyncProjections, type LlmSyncProjections } from './sync-projection.js';

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const FIELDS: ProviderConfigField[] = [
  { key: 'endpoint', label: 'Endpoint', kind: 'text', required: true },
  { key: 'apiKey', label: 'API Key', kind: 'secret' },
  { key: 'model', label: 'Model', kind: 'text' },
];

const CAPABILITIES: ProviderCapabilities = {
  structuredOutput: true,
  streaming: false,
  vision: false,
  toolCalling: true,
  harnessTools: false,
  coreMcpTools: false,
  webTools: true,
  toolCategories: ['web', 'other'],
  permissionTiers: ['no_tools'],
  usageReporting: true,
  costReporting: true,
  modelDiscovery: true,
};

interface ProviderState {
  status: ProviderStatusInfo;
  statusError?: Error;
  catalog: { models: Array<{ id: string; label: string; supportsTools: boolean }> };
  catalogError?: Error;
}

class FakeMcp implements LlmSettingsMcpPort {
  readonly servers = new Map<string, McpServerSnapshot>();
  readonly secrets = new Map<string, Record<string, string>>();
  readonly snapshots: McpServerSnapshot[] = [];
  failRefresh = false;
  refreshCalls = 0;

  async upsertServer(entry: McpServerEntry): Promise<void> {
    const server = entry.config;
    const keys = server.transport === 'stdio' ? server.envKeys : server.headerNames;
    const presence: Record<string, boolean> = {};
    for (const key of keys) presence[key] = true;
    const base = {
      id: server.id,
      label: server.label,
      enabled: server.enabled,
      ...(server.filter ? { filter: server.filter } : {}),
      status: server.enabled ? ('unknown' as const) : ('disabled' as const),
      catalogStale: false,
      tools: [],
      secretPresence: presence,
    };
    const snapshot: McpServerSnapshot =
      server.transport === 'stdio'
        ? {
            ...base,
            transport: 'stdio',
            command: server.command,
            args: [...server.args],
            ...(server.cwd !== undefined ? { cwd: server.cwd } : {}),
            envKeys: [...server.envKeys],
          }
        : { ...base, transport: 'http', url: server.url, headerNames: [...server.headerNames] };
    this.servers.set(server.id, snapshot);
    this.snapshots.push(snapshot);
    if (entry.secrets) this.secrets.set(server.id, { ...entry.secrets });
  }

  async removeServer(serverId: string): Promise<void> {
    this.servers.delete(serverId);
    this.secrets.delete(serverId);
  }

  getSnapshot(serverId: string): McpServerSnapshot | undefined {
    return this.servers.get(serverId);
  }

  listSnapshots(): McpServerSnapshot[] {
    return [...this.servers.values()];
  }

  async refreshCatalog(serverId: string): Promise<McpServerCatalog> {
    this.refreshCalls += 1;
    const current = this.servers.get(serverId);
    if (!current) throw new Error(`missing ${serverId}`);
    if (!current.enabled) {
      return { serverId, tools: [], refreshedAt: '2026-12-25T00:00:00.000Z', stale: false };
    }
    if (this.failRefresh) {
      const failed: McpServerSnapshot = {
        ...current,
        status: 'failed',
        diagnostic: 'server refresh failed',
        catalogStale: true,
      };
      this.servers.set(serverId, failed);
      return {
        serverId,
        tools: current.tools,
        refreshedAt: '2026-12-25T00:00:00.000Z',
        stale: true,
      };
    }
    const tools = [
      {
        name: 'search',
        description: 'Search docs',
        inputSchema: { type: 'object', properties: {} },
      },
    ];
    const ready: McpServerSnapshot = {
      ...current,
      status: 'ready',
      catalogStale: false,
      tools,
    };
    this.servers.set(serverId, ready);
    return {
      serverId,
      tools,
      refreshedAt: '2026-12-25T00:00:00.000Z',
      stale: false,
    };
  }
}

function providerConfig(id: string, overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id,
    type: 'test-provider',
    label: `Provider ${id}`,
    enabled: true,
    settings: { endpoint: 'https://provider.example.test' },
    tools: { enabled: true, disabledTools: [] },
    ...overrides,
  };
}

function taskRecord(id: string, callerId: string, status: TaskRecord['status']): TaskRecord {
  return {
    id,
    callerId,
    idempotencyKey: `key-${id}`,
    payloadHash: 'hash',
    purpose: 'chat',
    request: { messages: [{ role: 'user', content: 'hi' }] },
    routeSnapshot: {
      configId: 'cfg-1',
      providerType: 'test-provider',
      model: 'model-a',
      toolPolicy: { preapproved: [], unmatched: 'deny' },
      fallbacks: [],
    },
    budget: { maxWallMs: 10_000 },
    deadlineAt: '2030-01-01T00:00:00.000Z',
    status,
    attempts: 0,
    createdAt: '2026-12-25T00:00:00.000Z',
    result: null,
    error: null,
    usage: null,
    toolCalls: { total: 0, events: [] },
    permissionSummary: { requested: 0, allowed: 0, denied: 0, timedOut: 0 },
    workspaceId: null,
    schemaVersion: 1,
  };
}

const testDefs: ToolDefinition[] = [
  {
    name: 'web_read',
    description: 'Read a page',
    inputSchema: { type: 'object' },
    source: { kind: 'builtin-web' },
    group: 'web',
    category: 'web',
    requiredGrant: 'web',
  },
  {
    name: 'core_note',
    description: 'Core tool',
    inputSchema: { type: 'object' },
    source: { kind: 'core' },
    group: 'core',
    category: 'other',
    requiredGrant: 'core',
  },
  {
    name: 'plugin_echo',
    description: 'Plugin tool',
    inputSchema: { type: 'object' },
    source: { kind: 'plugin', pluginId: 'notes' },
    group: 'plugin',
    category: 'other',
    requiredGrant: 'plugin',
  },
];

interface Harness {
  deps: LlmSettingsDeps;
  router: ReturnType<typeof createLlmSettingsRouter>;
  state: ProviderState;
  mcp: FakeMcp;
  projections: LlmSyncProjections;
  engine: PermissionEngine;
  grants: GrantStore;
  configStore: ConfigStore;
  secrets: SecretStore;
  registry: ProviderRegistry;
  tasks: Map<string, TaskRecord>;
  resolved: PermissionResolution[];
  cancelled: string[];
  errors: { error: unknown; context: string }[];
  call(
    request: LlmSettingsRequest,
    context?: { callerId?: string; admin?: boolean },
  ): Promise<LlmSettingsResponse>;
  flush(): Promise<void>;
}

async function createHarness(
  options: { mcp?: LlmSettingsMcpPort; builtin?: boolean; fetch?: FetchLike } = {},
): Promise<Harness> {
  const dataDir = await mkdtemp(join(tmpdir(), 'ophinion-settings-'));
  dirs.push(dataDir);
  const secrets = new SecretStore({ dataDir });
  await secrets.reload();
  const configStore = new ConfigStore({ dataDir, secrets });
  const state: ProviderState = {
    status: { state: 'ready' },
    catalog: { models: [{ id: 'model-a', label: 'Model A', supportsTools: true }] },
  };
  const registry = options.builtin
    ? createBuiltinProviderRegistry(
        {
          secretPresence: (configId, field) => secrets.hasSync(providerSecretKey(configId, field)),
          redact: (text) => secrets.redact(text),
        },
        { ...(options.fetch ? { fetch: options.fetch } : {}) },
      )
    : new ProviderRegistry({
        secretPresence: (configId, field) => secrets.hasSync(providerSecretKey(configId, field)),
        redact: (text) => secrets.redact(text),
      });
  if (!options.builtin) {
    registry.register({
      type: 'test-provider',
      label: 'Test Provider',
      configFields: FIELDS,
      createAdapter: (): ProviderAdapter => ({
        capabilities: () => CAPABILITIES,
        status: async () => {
          if (state.statusError) throw state.statusError;
          return state.status;
        },
        listCatalog: async () => {
          if (state.catalogError) throw state.catalogError;
          return state.catalog;
        },
      }),
    });
  }
  const grants = new GrantStore();
  const engine = new PermissionEngine({ permissionTimeoutMs: 60_000 });
  const mcp = new FakeMcp();
  const projections = createLlmSyncProjections({ sequencer: new SyncSequencer() });
  const tasks = new Map<string, TaskRecord>();
  const resolved: PermissionResolution[] = [];
  const cancelled: string[] = [];
  const errors: { error: unknown; context: string }[] = [];
  const taskPort: LlmSettingsTaskPort = {
    getTask: (taskId) => tasks.get(taskId),
    cancelTask: async (taskId) => {
      cancelled.push(taskId);
      const record = tasks.get(taskId);
      if (record) tasks.set(taskId, { ...record, status: 'cancelled' });
      return true;
    },
    resolvePermission: (resolution) => {
      resolved.push(resolution);
    },
  };
  const deps: LlmSettingsDeps = {
    configStore,
    secrets,
    registry,
    grants,
    permissions: engine,
    mcp: options.mcp ?? mcp,
    projections,
    tasks: taskPort,
    listToolDefinitions: () => testDefs,
    reportError: (error, context) => errors.push({ error, context }),
  };
  const router = createLlmSettingsRouter(deps);
  return {
    deps,
    router,
    state,
    mcp: mcp,
    projections,
    engine,
    grants,
    configStore,
    secrets,
    registry,
    tasks,
    resolved,
    cancelled,
    errors,
    call: (request, context) => router.handle(request, context ?? { admin: true }),
    flush: () => router.flush(),
  };
}

function request<A extends LlmSettingsRequest['action']>(
  action: A,
  args: Extract<LlmSettingsRequest, { action: A }>['args'],
  requestId = 'req-1',
): LlmSettingsRequest {
  return { requestId, action, args } as LlmSettingsRequest;
}

async function expectOk(response: LlmSettingsResponse): Promise<unknown> {
  expect(response.error).toBeNull();
  return response.result;
}

describe('LLM settings provider and secret handlers', () => {
  test('validates provider configs, persists atomically, isolates secrets and publishes snapshots', async () => {
    const h = await createHarness();
    const invalid = await h.call(
      request('setProviderConfig', {
        config: providerConfig('cfg-1', { settings: {} }),
      }),
    );
    expect(invalid.error).toMatchObject({
      code: 'provider_config_invalid',
      details: { field: 'settings.endpoint' },
    });

    const saved = await expectOk(
      await h.call(request('setProviderConfig', { config: providerConfig('cfg-1') })),
    );
    expect(saved).toMatchObject({ snapshot: { id: 'cfg-1', status: { state: 'ready' } } });

    const secretValue = 'sk-super-secret-value';
    const secretResult = await expectOk(
      await h.call(
        request('setSecret', {
          target: 'provider',
          id: 'cfg-1',
          key: 'apiKey',
          value: secretValue,
        }),
      ),
    );
    expect(secretResult).toMatchObject({
      target: 'provider',
      id: 'cfg-1',
      key: 'apiKey',
      present: true,
      presence: { apiKey: true },
    });
    expect(JSON.stringify(secretResult)).not.toContain(secretValue);

    const snapshot = (await expectOk(
      await h.call(request('testProvider', { configId: 'cfg-1' })),
    )) as { snapshot: ProviderConfigSnapshot };
    expect(snapshot.snapshot.secretPresence).toEqual({ apiKey: true });
    expect(snapshot.snapshot.settings).not.toHaveProperty('apiKey');
    const projected = h.projections.providers.getItem('cfg-1');
    expect(projected?.secretPresence).toEqual({ apiKey: true });
    const providerMessages = await h.projections.providers.backend.read({}, undefined);
    expect(JSON.stringify(providerMessages)).not.toContain(secretValue);
    expect(h.errors.map((entry) => String(entry.error))).not.toContain(secretValue);

    const beforeFailure = await h.configStore.getProvider('cfg-1');
    const firstCatalog = (await expectOk(
      await h.call(request('refreshCatalog', { configId: 'cfg-1' })),
    )) as { snapshot: ProviderConfigSnapshot };
    expect(firstCatalog.snapshot.catalog).toMatchObject({
      stale: false,
      models: [{ id: 'model-a' }],
    });
    h.state.catalogError = new Error(`catalog failed with ${secretValue}`);
    const refreshed = (await expectOk(
      await h.call(request('refreshCatalog', { configId: 'cfg-1' })),
    )) as { snapshot: ProviderConfigSnapshot };
    expect(refreshed.snapshot.catalog).toMatchObject({
      stale: true,
      models: [{ id: 'model-a' }],
    });
    expect(JSON.stringify(refreshed)).not.toContain(secretValue);
    expect(JSON.stringify(h.projections.providers.getItem('cfg-1'))).not.toContain(secretValue);
    expect(await h.configStore.getProvider('cfg-1')).toEqual(beforeFailure);

    const cleared = await expectOk(
      await h.call(request('clearSecret', { target: 'provider', id: 'cfg-1', key: 'apiKey' })),
    );
    expect(cleared).toMatchObject({ present: false, presence: { apiKey: false } });

    const invalidUpdate = await h.call(
      request('setProviderConfig', {
        config: providerConfig('cfg-1', { settings: { endpoint: '   ' } }),
      }),
    );
    expect(invalidUpdate.error?.code).toBe('provider_config_invalid');
    expect((await h.configStore.getProvider('cfg-1'))?.settings.endpoint).toBe(
      'https://provider.example.test',
    );

    const removed = await expectOk(
      await h.call(request('removeProviderConfig', { configId: 'cfg-1' })),
    );
    expect(removed).toEqual({ configId: 'cfg-1', removed: true });
    expect(h.projections.providers.getItem('cfg-1')).toBeUndefined();
    await h.router.flush();
    await h.projections.closeAndDrain();
    await h.engine.shutdown();
  });

  test('exposes provider type metadata and daemon identity to authenticated clients', async () => {
    const h = await createHarness({ builtin: true });
    try {
      h.deps.daemonId = 'daemon-identity-test-123';
      const response = await h.router.handle(request('getProviderTypes', {}), {
        callerId: 'client-1',
      });
      expect(response.error).toBeNull();
      const result = response.result as {
        types: Array<{
          type: string;
          label: string;
          configFields: ProviderConfigField[];
        }>;
        daemonId?: string;
      };
      expect(result.daemonId).toBe('daemon-identity-test-123');
      expect(result.types.map((entry) => entry.type)).toEqual([...BUILTIN_PROVIDER_TYPES]);
      const omp = result.types.find((entry) => entry.type === 'omp');
      expect(omp?.label).toBe('Oh My Pi');
      expect(omp?.configFields.map((field) => field.key)).toEqual([
        'command',
        'model',
        'timeoutMs',
        'hostConsent',
        'mode',
      ]);
      expect(omp?.configFields.find((field) => field.key === 'command')).toMatchObject({
        kind: 'command',
        required: true,
        defaultValue: 'omp',
      });
      expect(omp?.configFields.find((field) => field.key === 'timeoutMs')).toMatchObject({
        kind: 'number',
        min: 1000,
        max: 3_600_000,
        defaultValue: 300_000,
      });
      expect(omp?.configFields.find((field) => field.key === 'hostConsent')).toMatchObject({
        kind: 'toggle',
        defaultValue: false,
      });
      expect(omp?.configFields.find((field) => field.key === 'mode')).toMatchObject({
        kind: 'select',
        defaultValue: 'rpc',
        options: [
          { value: 'headless', label: 'Headless' },
          { value: 'rpc', label: 'RPC' },
        ],
      });
      const validOmp = h.registry.validateConfig({
        id: 'omp-check',
        type: 'omp',
        label: 'OMP check',
        enabled: true,
        settings: {
          command: 'omp',
          model: 'model-a',
          timeoutMs: 300_000,
          hostConsent: false,
          mode: 'rpc',
        },
        tools: { enabled: false, disabledTools: [] },
      });
      expect(validOmp.valid).toBe(true);
      const invalidOmp = h.registry.validateConfig({
        id: 'omp-check',
        type: 'omp',
        label: 'OMP check',
        enabled: true,
        settings: { command: 'omp', mode: 'bogus', timeoutMs: 1 },
        tools: { enabled: false, disabledTools: [] },
      });
      expect(invalidOmp.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ field: 'settings.timeoutMs', code: 'out_of_range' }),
          expect.objectContaining({ field: 'settings.mode', code: 'invalid_option' }),
        ]),
      );
      const http = result.types.find((entry) => entry.type === 'openai-compatible');
      expect(http?.configFields.find((field) => field.key === 'apiKey')).toMatchObject({
        kind: 'secret',
      });
      expect(http?.configFields.find((field) => field.key === 'baseUrl')).toMatchObject({
        kind: 'text',
        required: true,
      });
      for (const entry of result.types) {
        expect(entry.configFields).toEqual(
          h.registry.getType(entry.type)?.configFields ?? expect.anything(),
        );
      }
      expect(JSON.stringify(result)).not.toContain('createAdapter');
      expect(JSON.stringify(result)).not.toContain('secretValue');

      const filtered = await h.router.handle(
        request('getProviderTypes', { types: ['omp', 'unknown-type'] }),
        { callerId: 'client-1' },
      );
      expect(filtered.error).toBeNull();
      const filteredResult = filtered.result as { types: Array<{ type: string }> };
      expect(filteredResult.types.map((entry) => entry.type)).toEqual(['omp']);
      const unknown = await h.router.handle(
        request('getProviderTypes', { types: ['unknown-type'] }),
        { callerId: 'client-1' },
      );
      expect(unknown.result).toMatchObject({ types: [] });

      const malformed = await h.router.handle(
        request('getProviderTypes', { types: 'omp' as never }),
        {
          callerId: 'client-1',
        },
      );
      expect(malformed.error?.code).toBe('invalid_request');
      const duplicate = await h.router.handle(
        request('getProviderTypes', { types: ['omp', 'omp'] }),
        { callerId: 'client-1' },
      );
      expect(duplicate.error?.code).toBe('invalid_request');
      const extraKey = await h.router.handle(
        request('getProviderTypes', { unexpected: true } as never),
        { callerId: 'client-1' },
      );
      expect(extraKey.error?.code).toBe('invalid_request');
    } finally {
      await h.router.flush();
      await h.projections.closeAndDrain();
      await h.engine.shutdown();
    }
  });

  test('updates shared model curation without round-tripping settings and publishes effective catalogs', async () => {
    const h = await createHarness();
    try {
      await expectOk(
        await h.call(
          request('setProviderConfig', {
            config: providerConfig('cfg-1', {
              settings: { endpoint: 'https://provider.example.test', model: 'model-a' },
            }),
          }),
        ),
      );
      h.state.catalog = {
        models: [
          { id: 'model-a', label: 'Model A', supportsTools: true },
          { id: 'model-b', label: 'Model B', supportsTools: true },
        ],
      };
      const refreshed = (await expectOk(
        await h.call(request('refreshCatalog', { configId: 'cfg-1' })),
      )) as { snapshot: ProviderConfigSnapshot };
      expect(refreshed.snapshot.catalog.models.map((model) => model.id)).toEqual([
        'model-a',
        'model-b',
      ]);

      const manual = { id: 'manual-model', label: 'Manual model', contextWindow: 4096 };
      const added = (await expectOk(
        await h.call(
          request('setProviderModels', {
            configId: 'cfg-1',
            models: { manual: [manual], hidden: [] },
          }),
        ),
      )) as { snapshot: ProviderConfigSnapshot };
      expect(added.snapshot.models).toEqual({ manual: [manual], hidden: [] });
      expect(added.snapshot.settings).toEqual({
        endpoint: 'https://provider.example.test',
        model: 'model-a',
      });
      expect(added.snapshot.catalog.models.map((model) => model.id)).toEqual([
        'model-a',
        'model-b',
        'manual-model',
      ]);
      expect(added.snapshot.catalog.models.find((model) => model.id === 'manual-model')).toEqual({
        id: 'manual-model',
        label: 'Manual model',
        supportsTools: true,
        contextWindow: 4096,
      });
      expect(h.projections.providers.getItem('cfg-1')).toMatchObject({
        models: { manual: [manual], hidden: [] },
        catalog: { models: [{ id: 'model-a' }, { id: 'model-b' }, { id: 'manual-model' }] },
      });
      expect((await h.configStore.getProvider('cfg-1'))?.models).toEqual({
        manual: [manual],
        hidden: [],
      });

      const hidden = (await expectOk(
        await h.call(
          request('setProviderModels', {
            configId: 'cfg-1',
            models: { manual: [manual], hidden: ['model-b'] },
          }),
        ),
      )) as { snapshot: ProviderConfigSnapshot };
      expect(hidden.snapshot.catalog.models.map((model) => model.id)).toEqual([
        'model-a',
        'manual-model',
      ]);
      const previousProjection = h.projections.providers.getItem('cfg-1');
      const previousConfig = await h.configStore.getProvider('cfg-1');

      const hideDefault = await h.call(
        request('setProviderModels', {
          configId: 'cfg-1',
          models: { manual: [manual], hidden: ['model-a'] },
        }),
      );
      expect(hideDefault.error).toMatchObject({
        code: 'provider_config_invalid',
        details: { field: 'models.hidden' },
      });
      for (const models of [
        { manual: [{ id: '  ' }], hidden: ['model-b'] },
        { manual: [{ id: 'dup' }, { id: 'dup' }], hidden: ['model-b'] },
        { manual: [manual], hidden: ['model-b', 'model-b'] },
        { manual: [{ id: 'bad', contextWindow: 0 }], hidden: ['model-b'] },
        { manual: [{ id: 'bad', supportsTools: 'yes' }], hidden: ['model-b'] },
      ]) {
        const invalid = await h.call(
          request('setProviderModels', {
            configId: 'cfg-1',
            models: models as never,
          }),
        );
        expect(invalid.error?.code).toBe('provider_config_invalid');
      }
      expect(h.projections.providers.getItem('cfg-1')).toEqual(previousProjection);
      expect(await h.configStore.getProvider('cfg-1')).toEqual(previousConfig);

      const restored = (await expectOk(
        await h.call(
          request('setProviderModels', {
            configId: 'cfg-1',
            models: { manual: [manual], hidden: [] },
          }),
        ),
      )) as { snapshot: ProviderConfigSnapshot };
      expect(restored.snapshot.catalog.models.map((model) => model.id)).toEqual([
        'model-a',
        'model-b',
        'manual-model',
      ]);
      const settingsUpdate = (await expectOk(
        await h.call(
          request('setProviderConfig', {
            config: providerConfig('cfg-1', {
              label: 'Renamed provider',
              settings: { endpoint: 'https://provider.example.test', model: 'model-a' },
            }),
          }),
        ),
      )) as { snapshot: ProviderConfigSnapshot };
      expect(settingsUpdate.snapshot.label).toBe('Renamed provider');
      expect(settingsUpdate.snapshot.models).toEqual({ manual: [manual], hidden: [] });
      expect(settingsUpdate.snapshot.catalog.models.map((model) => model.id)).toEqual([
        'model-a',
        'model-b',
        'manual-model',
      ]);
      expect((await h.configStore.getProvider('cfg-1'))?.models).toEqual({
        manual: [manual],
        hidden: [],
      });
      await h.router.flush();
      expect(JSON.stringify(h.projections.providers.getItem('cfg-1'))).toContain('manual-model');
      expect(JSON.stringify(h.projections.providers.getItem('cfg-1'))).not.toContain(
        'provider-secret-value',
      );

      const missing = await h.call(
        request('setProviderModels', {
          configId: 'missing',
          models: { manual: [], hidden: [] },
        }),
      );
      expect(missing.error?.code).toBe('not_found');
    } finally {
      await h.router.flush();
      await h.projections.closeAndDrain();
      await h.engine.shutdown();
    }
  });

  test('maps provider status errors to redacted diagnostics without leaking secrets', async () => {
    const h = await createHarness();
    await expectOk(await h.call(request('setProviderConfig', { config: providerConfig('cfg-1') })));
    const secret = 'provider-secret-value';
    await expectOk(
      await h.call(
        request('setSecret', {
          target: 'provider',
          id: 'cfg-1',
          key: 'apiKey',
          value: secret,
        }),
      ),
    );
    h.state.statusError = new Error(`unreachable with ${secret}`);
    const result = (await expectOk(
      await h.call(request('testProvider', { configId: 'cfg-1' })),
    )) as { snapshot: ProviderConfigSnapshot };
    expect(result.snapshot.status.state).toBe('unreachable');
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(JSON.stringify(h.errors)).not.toContain(secret);
    await h.router.flush();
    await h.projections.closeAndDrain();
    await h.engine.shutdown();
  });
});

describe('LLM settings MCP handlers', () => {
  test('configures, tests, refreshes and removes MCP servers with stale catalog preservation', async () => {
    const h = await createHarness();
    const server: McpServerConfig = {
      id: 'docs',
      label: 'Docs',
      enabled: true,
      transport: 'stdio',
      command: 'node',
      args: ['server.js'],
      envKeys: ['API_KEY'],
    };
    const secret = 'mcp-secret-value';
    const created = (await expectOk(
      await h.call(
        request('setMcpServer', {
          mutation: { action: 'upsert', server, secretValues: { API_KEY: secret } },
        }),
      ),
    )) as { serverId: string; removed: boolean; snapshot: McpServerSnapshot };
    expect(created).toMatchObject({
      serverId: 'docs',
      removed: false,
      snapshot: {
        id: 'docs',
        status: 'unknown',
        secretPresence: { API_KEY: true },
      },
    });
    expect(JSON.stringify(created)).not.toContain(secret);
    const source = h.projections.toolSources.getItem('docs');
    expect(source).toMatchObject({ id: 'docs', kind: 'mcp' });
    expect(JSON.stringify(source)).not.toContain(secret);

    const tested = (await expectOk(
      await h.call(request('testMcpServer', { serverId: 'docs' })),
    )) as { snapshot: McpServerSnapshot };
    expect(tested.snapshot).toMatchObject({
      status: 'ready',
      catalogStale: false,
      tools: [{ name: 'search' }],
    });
    const groups = await h.projections.toolGroups.backend.read({}, undefined);
    if (groups.mode !== 'snapshot') throw new Error('expected snapshot');
    expect(groups.snapshot.items.find((item) => item.value.group === 'mcp')?.value.toolCount).toBe(
      1,
    );

    h.mcp.failRefresh = true;
    const stale = (await expectOk(
      await h.call(request('refreshMcpCatalog', { serverId: 'docs' })),
    )) as { snapshot: McpServerSnapshot };
    expect(stale.snapshot).toMatchObject({
      status: 'failed',
      catalogStale: true,
      tools: [{ name: 'search' }],
    });
    expect(h.projections.toolSources.getItem('docs')).toMatchObject({
      kind: 'mcp',
      server: { status: 'failed', catalogStale: true },
    });

    const setSecret = await expectOk(
      await h.call(
        request('setSecret', {
          target: 'mcp',
          id: 'docs',
          key: 'API_KEY',
          value: 'rotated-secret',
        }),
      ),
    );
    expect(setSecret).toMatchObject({ present: true, presence: { API_KEY: true } });
    expect(JSON.stringify(setSecret)).not.toContain('rotated-secret');
    const cleared = await expectOk(
      await h.call(request('clearSecret', { target: 'mcp', id: 'docs', key: 'API_KEY' })),
    );
    expect(cleared).toMatchObject({ present: false, presence: { API_KEY: false } });

    const removed = await expectOk(
      await h.call(request('setMcpServer', { mutation: { action: 'remove', serverId: 'docs' } })),
    );
    expect(removed).toMatchObject({ serverId: 'docs', removed: true, snapshot: null });
    expect(h.projections.toolSources.getItem('docs')).toBeUndefined();
    await h.router.flush();
    await h.projections.closeAndDrain();
    await h.engine.shutdown();
  });

  test('integrates with the real McpManager port and reports failed refresh as stale', async () => {
    const manager = new McpManager({
      transportFactory: async () => {
        throw new Error('transport unavailable');
      },
    });
    const h = await createHarness({ mcp: manager });
    const server: McpServerConfig = {
      id: 'remote',
      label: 'Remote',
      enabled: true,
      transport: 'http',
      url: 'https://mcp.example.test/rpc',
      headerNames: [],
    };
    await expectOk(
      await h.call(request('setMcpServer', { mutation: { action: 'upsert', server } })),
    );
    const tested = (await expectOk(
      await h.call(request('testMcpServer', { serverId: 'remote' })),
    )) as { snapshot: McpServerSnapshot };
    expect(tested.snapshot).toMatchObject({
      id: 'remote',
      status: 'failed',
      catalogStale: true,
      tools: [],
    });
    await manager.shutdown();
    await h.router.flush();
    await h.projections.closeAndDrain();
    await h.engine.shutdown();
  });
});

describe('LLM settings tool, routing, grant and consent handlers', () => {
  test('updates tool groups in both stores and publishes group state and tool sources', async () => {
    const h = await createHarness();
    const enabled = await expectOk(await h.call(request('setToolsEnabled', { enabled: true })));
    expect(enabled).toMatchObject({ settings: { enabled: true } });
    await expectOk(await h.call(request('setToolGroup', { group: 'web', enabled: true })));
    await expectOk(await h.call(request('setToolGroup', { group: 'core', enabled: true })));
    expect(await h.configStore.getToolGroups()).toMatchObject({
      enabled: true,
      groups: { web: true, core: true, plugin: false, mcp: false },
    });
    expect(h.grants.getToolGroups()).toMatchObject({
      enabled: true,
      groups: { web: true, core: true, plugin: false, mcp: false },
    });
    const groups = await h.projections.toolGroups.backend.read({}, undefined);
    if (groups.mode !== 'snapshot') throw new Error('expected snapshot');
    expect(groups.snapshot.meta).toEqual({ enabled: true });
    expect(groups.snapshot.items.find((item) => item.value.group === 'web')?.value).toEqual({
      group: 'web',
      enabled: true,
      toolCount: 1,
    });
    const coreSource = h.projections.toolSources.getItem('core');
    expect(coreSource).toMatchObject({ id: 'core', kind: 'core', enabled: true });
    await h.router.flush();
    await h.projections.closeAndDrain();
    await h.engine.shutdown();
  });

  test('updates grants and consents and validates routing against current settings', async () => {
    const h = await createHarness();
    await expectOk(await h.call(request('setProviderConfig', { config: providerConfig('cfg-1') })));
    const caller = await expectOk(
      await h.call(
        request('setGrant', {
          target: 'caller',
          callerId: 'plugin:notes',
          grants: ['llm.generate', 'llm.tools'],
        }),
      ),
    );
    expect(caller).toEqual({
      target: 'caller',
      callerId: 'plugin:notes',
      grants: ['llm.generate', 'llm.tools'],
    });
    const route = await expectOk(
      await h.call(
        request('setGrant', {
          target: 'route',
          routeKey: 'default',
          grants: { web: true },
        }),
      ),
    );
    expect(route).toEqual({
      target: 'route',
      routeKey: 'default',
      grants: { web: true },
    });
    await expectOk(
      await h.call(
        request('setGrant', {
          target: 'task',
          taskId: 'task-1',
          grants: { coreTools: ['core_note'] },
        }),
      ),
    );
    expect(h.grants.getTaskGrants('task-1')).toEqual({ coreTools: ['core_note'] });
    await expectOk(
      await h.call(
        request('setGrant', { target: 'task', taskId: 'task-1', grants: { coreTools: false } }),
      ),
    );
    expect(h.grants.getTaskGrants('task-1')).toEqual({ coreTools: false });

    const consent = await expectOk(
      await h.call(request('setConsent', { consent: 'network', enabled: true })),
    );
    expect(consent).toMatchObject({ consents: { network: true } });
    expect(h.grants.getConsents().network).toBe(true);

    const invalidRouting = await h.call(
      request('setRouting', {
        routing: {
          defaultRoute: { configId: 'missing-provider', model: 'model-a' },
          purposes: {},
        },
      }),
    );
    expect(invalidRouting.error?.code).toBe('provider_not_configured');
    expect(await h.configStore.getRouting()).toBeNull();

    const validRouting: RoutingConfig = {
      defaultRoute: { configId: 'cfg-1', model: 'model-a' },
      purposes: { grading: { configId: 'cfg-1', model: 'model-a' } },
    };
    const saved = await expectOk(await h.call(request('setRouting', { routing: validRouting })));
    expect(saved).toMatchObject({ routing: { defaultRoute: { configId: 'cfg-1' } } });
    expect(h.projections.routing.getItem('routing')).toMatchObject({
      defaultRoute: { configId: 'cfg-1' },
    });
    await expectOk(await h.call(request('setRouting', { routing: null })));
    expect(h.projections.routing.getItem('routing')).toBeUndefined();
    await h.router.flush();
    await h.projections.closeAndDrain();
    await h.engine.shutdown();
  });
});

test('saves and refreshes a built-in Ollama provider through settings', async () => {
  const fetchPort: FetchLike = async (url) => ({
    status: 200,
    headers: { get: () => 'application/json' },
    text: async () =>
      url.endsWith('/api/tags')
        ? JSON.stringify({ models: [{ name: 'llama3:latest', details: {} }] })
        : JSON.stringify({}),
    body: null,
  });
  const h = await createHarness({ builtin: true, fetch: fetchPort });
  try {
    const saved = await expectOk(
      await h.call(
        request('setProviderConfig', {
          config: {
            id: 'ollama-local',
            type: 'ollama',
            label: 'Local Ollama',
            enabled: true,
            settings: { baseUrl: 'http://127.0.0.1:11434', model: 'llama3:latest' },
            tools: { enabled: true, disabledTools: [] },
          },
        }),
      ),
    );
    expect(saved).toMatchObject({ snapshot: { id: 'ollama-local', type: 'ollama' } });
    const refreshed = await expectOk(
      await h.call(request('refreshCatalog', { configId: 'ollama-local' })),
    );
    expect(refreshed).toMatchObject({
      snapshot: { catalog: { models: [{ id: 'llama3:latest' }] } },
    });
  } finally {
    h.router.dispose();
    await h.projections.closeAndDrain();
  }
});

describe('LLM settings permissions, tasks and error boundaries', () => {
  test('authorizes permission responses to the task owner and removes the pending request', async () => {
    const h = await createHarness();
    const pendingPromise = h.engine.authorize({
      taskId: 'task-1',
      callerId: 'caller-1',
      source: { kind: 'builtin-web' },
      tool: { kind: 'tool', name: 'web_read' },
      policy: { preapproved: [], unmatched: 'ask' },
    });
    for (let index = 0; index < 10 && h.engine.pendingCount() === 0; index += 1) {
      await Promise.resolve();
    }
    expect(h.engine.pendingCount()).toBe(1);
    const pending = h.engine.listPending()[0] as PermissionRequest;
    await h.flush();
    const permissionState = await h.projections.permissions.backend.read({}, undefined);
    if (permissionState.mode !== 'snapshot') throw new Error('expected snapshot');
    expect(permissionState.snapshot.meta).toEqual({ pendingCount: 1 });
    expect(permissionState.snapshot.items[0]?.value.id).toBe(pending.id);

    const intruder = await h.call(
      request('respondToPermission', { requestId: pending.id, decision: 'allow' }),
      { callerId: 'caller-2' },
    );
    expect(intruder.error?.code).toBe('unauthorized');
    expect(h.engine.pendingCount()).toBe(1);

    const allowed = await expectOk(
      await h.call(
        request('respondToPermission', {
          requestId: pending.id,
          decision: 'allow',
          scope: 'once',
        }),
        { callerId: 'caller-1' },
      ),
    );
    expect(allowed).toMatchObject({
      resolution: {
        requestId: pending.id,
        taskId: 'task-1',
        decision: 'allow',
      },
    });
    expect(await pendingPromise).toMatchObject({ decision: 'allow' });
    expect(h.resolved).toHaveLength(1);
    const cleared = await h.projections.permissions.backend.read({}, undefined);
    if (cleared.mode !== 'snapshot') throw new Error('expected snapshot');
    expect(cleared.snapshot.items).toEqual([]);
    expect(cleared.snapshot.meta).toEqual({ pendingCount: 0 });
    await h.router.flush();
    await h.projections.closeAndDrain();
    await h.engine.shutdown();
  });

  test('forwards task submission with the local runtime caller and requires admin context', async () => {
    const h = await createHarness();
    try {
      const calls: Array<{ callerId: string; submitted: TaskSubmitRequest }> = [];
      h.deps.submitTask = async (callerId, submitted) => {
        calls.push({ callerId, submitted });
        return { taskId: 'task-submitted', status: 'queued', deduplicated: false };
      };
      const submit: TaskSubmitRequest = {
        idempotencyKey: 'submit-key',
        purpose: 'chat',
        messages: [{ role: 'user', content: 'hello' }],
        budget: { maxWallMs: 10_000 },
        deadlineAt: '2030-01-01T00:00:00.000Z',
        route: { configId: 'cfg-1', model: 'org/model:latest' },
      };
      const denied = await h.call(request('submitTask', submit), { callerId: 'local' });
      expect(denied.error?.code).toBe('unauthorized');
      expect(calls).toEqual([]);

      const unknownKey = await h.call(
        request('submitTask', { ...submit, unexpected: true } as never),
        { callerId: 'local', admin: true },
      );
      expect(unknownKey.error?.code).toBe('invalid_request');
      expect(calls).toEqual([]);

      const submitted = await expectOk(
        await h.call(request('submitTask', submit), { callerId: 'local', admin: true }),
      );
      expect(submitted).toEqual({
        taskId: 'task-submitted',
        status: 'queued',
        deduplicated: false,
      });
      expect(calls).toEqual([{ callerId: 'local', submitted: submit }]);

      await expectOk(await h.call(request('submitTask', submit), { admin: true }));
      expect(calls[1]?.callerId).toBe('local');

      const unsupported = await createHarness();
      try {
        const result = await unsupported.call(request('submitTask', submit));
        expect(result.error?.code).toBe('unsupported');
      } finally {
        await unsupported.router.flush();
        await unsupported.projections.closeAndDrain();
        await unsupported.engine.shutdown();
      }
    } finally {
      await h.router.flush();
      await h.projections.closeAndDrain();
      await h.engine.shutdown();
    }
  });

  test('limits chat queries to the submitted turn and distinguishes explicit Stop after ownership checks', async () => {
    const h = await createHarness();
    const stops: string[] = [];
    const chat = {
      sessionId: 'session',
      turnId: 'turn',
      learnerMessageId: 'learner',
      assistantMessageId: 'assistant',
      create: false,
      modelId: 'cfg/model',
    };
    const task = taskRecord('turn-task', 'local', 'running');
    const message = { role: 'user' as const, content: 'next question' };
    task.request = {
      chat,
      messages: [
        ...Array.from({ length: 40 }, () => ({
          role: 'assistant' as const,
          content: 'x'.repeat(32000),
        })),
        message,
      ],
    };
    h.tasks.set(task.id, task);
    h.deps.chat = {
      async stop(id, cancel) {
        stops.push(id);
        return cancel();
      },
      update() {
        throw new ChatStoreError('conflict', 'private diagnostic');
      },
      fork() {
        throw new ChatStoreError('internal', 'private diagnostic');
      },
      delete() {
        throw new ChatStoreError('not_found', 'private diagnostic');
      },
    };
    try {
      const taskId = task.id;
      const result = await expectOk(await h.call(request('getTask', { taskId })));
      expect(result).toMatchObject({ task: { request: { chat, messages: [message] } } });
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(1024 * 1024);
      expect(task.request.messages).toHaveLength(41);
      Object.assign(chat, { tutor: { intent: 'teach' } });
      const legacy = await expectOk(await h.call(request('getTask', { taskId })));
      expect(legacy).not.toHaveProperty('task.request.chat.tutor');
      expect(legacy).toHaveProperty('task.request.chat.sessionId', chat.sessionId);
      expect(task.request.chat?.tutor?.intent).toBe('teach');
      const stop = request('cancelTask', { taskId, chatStop: true });
      expect((await h.call(stop, { callerId: 'other' })).error?.code).toBe('not_found');
      expect(
        (await h.call(request('cancelTask', { taskId, chatStop: 'yes' } as never))).error?.code,
      ).toBe('invalid_request');
      expect(stops).toEqual([]);
      expect(h.cancelled).toEqual([]);
      for (const [id, args] of [
        ['ordinary', {}],
        ['false', { chatStop: false }],
      ] as const) {
        h.tasks.set(id, { ...task, id });
        await expectOk(await h.call(request('cancelTask', { taskId: id, ...args })));
      }
      await expectOk(await h.call(stop));
      await expectOk(await h.call(stop));
      expect(stops).toEqual([taskId]);
      expect(h.cancelled).toEqual(['ordinary', 'false', taskId]);
      const { sessionId, modelId } = chat;
      for (const [command, code] of [
        [request('updateChatSession', { sessionId, modelId }), 'conflict'],
        [request('forkChatSession', { sessionId, messageId: 'learner' }), 'internal'],
        [request('deleteChatSession', { sessionId }), 'not_found'],
      ] as const) {
        const response = await h.call(command);
        expect(response.error?.code).toBe(code);
        expect(JSON.stringify(response)).not.toContain('private diagnostic');
      }
    } finally {
      await h.router.flush();
      await h.projections.closeAndDrain();
      await h.engine.shutdown();
    }
  });

  test('scopes task get/cancel to the owner and maps unexpected failures safely', async () => {
    const h = await createHarness();
    h.tasks.set('task-1', taskRecord('task-1', 'caller-1', 'running'));
    const foreign = await h.call(request('getTask', { taskId: 'task-1' }), {
      callerId: 'caller-2',
    });
    expect(foreign.error).toMatchObject({ code: 'not_found' });

    const own = await expectOk(
      await h.call(request('getTask', { taskId: 'task-1' }), { callerId: 'caller-1' }),
    );
    expect(own).toMatchObject({ task: { id: 'task-1', callerId: 'caller-1' } });

    const foreignCancel = await h.call(request('cancelTask', { taskId: 'task-1' }), {
      callerId: 'caller-2',
    });
    expect(foreignCancel.error?.code).toBe('not_found');
    expect(h.cancelled).toEqual([]);

    const cancelled = await expectOk(
      await h.call(request('cancelTask', { taskId: 'task-1' }), { callerId: 'caller-1' }),
    );
    expect(cancelled).toEqual({ taskId: 'task-1', status: 'cancelled', cancelled: true });
    expect(h.cancelled).toEqual(['task-1']);

    const secret = 'internal-secret-value';
    const failing = await createHarness();
    failing.deps.tasks = {
      getTask: () => {
        throw new Error(`boom ${secret} at /home/user/secret`);
      },
      cancelTask: () => false,
    };
    const failed = await handleLlmSettingsRequest(
      request('getTask', { taskId: 'task-x' }),
      failing.deps,
      { callerId: 'caller-1' },
    );
    expect(failed.error).toEqual({
      code: 'internal',
      message: 'The settings request could not be completed.',
      retryable: false,
    });
    expect(JSON.stringify(failed)).not.toContain(secret);
    expect(JSON.stringify(failing.errors)).not.toContain(secret);

    const badAction = await h.call({ requestId: 'r', action: 'nope', args: {} } as never);
    expect(badAction.error?.code).toBe('invalid_request');
    const badSecret = await h.call(
      request('setSecret', {
        target: 'provider',
        id: 'cfg-1',
        key: 'apiKey',
        value: 'x'.repeat(9000),
      }),
    );
    expect(badSecret.error?.code).toBe('invalid_request');
    const badPermission = await h.call(
      request('respondToPermission', { requestId: 'p', decision: 'maybe' } as never),
    );
    expect(badPermission.error?.code).toBe('invalid_request');
    const deniedMutation = await h.call(request('setConsent', { consent: 'host', enabled: true }), {
      callerId: 'caller-1',
    });
    expect(deniedMutation.error?.code).toBe('unauthorized');
    expect(h.deps.grants.getConsents().host).toBe(false);
    await h.router.flush();
    await h.projections.closeAndDrain();
    await failing.router.flush();
    await failing.projections.closeAndDrain();
    await h.engine.shutdown();
    await failing.engine.shutdown();
  });
});

describe('LLM settings exercise and internal task boundaries', () => {
  test('routes local exerciseAction with validated args and results without leaking private drafts', async () => {
    const h = await createHarness();
    try {
      const calls: ExerciseAction[] = [];
      const result: ExerciseResult = { notice: 'Ready' };
      h.deps.exercise = {
        exerciseAction: async (action) => {
          calls.push(action);
          return result;
        },
      };
      expect(h.grants.getCallerGrants('local')).toEqual([]);
      const list: ExerciseAction = {
        sessionId: 's1',
        operationId: 'op-1',
        kind: 'list',
        conceptId: 'concept-1',
      };
      expect(
        await expectOk(
          await h.call(request('exerciseAction', list), { admin: true, callerId: 'local' }),
        ),
      ).toEqual(result);
      expect(calls).toEqual([list]);

      const privateMarker = 'private-reference-steep-hill-9281';
      const malformed = {
        sessionId: 's1',
        operationId: 'op-2',
        kind: 'save',
        draft: {
          conceptId: 'concept-1',
          mode: 'recall',
          format: 'answer',
          prompt: 'x'.repeat(4097),
          reference: privateMarker,
        },
      };
      const rejected = await h.call(request('exerciseAction', malformed as ExerciseAction));
      expect(rejected.error).toEqual({
        code: 'invalid_request',
        message: 'Invalid exercise action',
        retryable: false,
      });
      expect(JSON.stringify(rejected)).not.toContain(privateMarker);
      expect(JSON.stringify(h.errors)).not.toContain(privateMarker);
      expect(calls).toHaveLength(1);

      const remote = await h.call(request('exerciseAction', list), {
        admin: true,
        callerId: 'remote',
      });
      expect(remote.error?.code).toBe('unauthorized');
      const nonAdmin = await h.call(request('exerciseAction', list), { admin: false });
      expect(nonAdmin.error?.code).toBe('unauthorized');
      expect(calls).toHaveLength(1);

      h.deps.exercise = {
        exerciseAction: async () => ({ extra: true }) as unknown as ExerciseResult,
      };
      const malformedResult = await h.call(request('exerciseAction', list));
      expect(malformedResult.error).toEqual({
        code: 'internal',
        message: 'Exercise action returned an invalid result',
        retryable: false,
      });
      h.deps.exercise = undefined;
      const unavailable = await h.call(request('exerciseAction', list));
      expect(unavailable.error?.code).toBe('unsupported');
    } finally {
      await h.router.flush();
      await h.projections.closeAndDrain();
      await h.engine.shutdown();
    }
  });

  test('hides internal exercise-generation tasks from public task commands', async () => {
    const h = await createHarness();
    try {
      const submitted: Array<{ callerId: string; request: TaskSubmitRequest }> = [];
      h.deps.submitTask = async (callerId, submittedRequest) => {
        submitted.push({ callerId, request: submittedRequest });
        return { taskId: 'task-new', status: 'queued', deduplicated: false };
      };
      h.tasks.set(
        'task-internal',
        taskRecord('task-internal', EXERCISE_GENERATION_CALLER_ID, 'running'),
      );
      const hiddenTask = await h.call(request('getTask', { taskId: 'task-internal' }));
      expect(hiddenTask.error?.code).toBe('not_found');
      const hiddenCancel = await h.call(request('cancelTask', { taskId: 'task-internal' }));
      expect(hiddenCancel.error?.code).toBe('not_found');
      expect(h.cancelled).toEqual([]);

      const base = {
        idempotencyKey: 'key-1',
        messages: [{ role: 'user' as const, content: 'hi' }],
        budget: { maxWallMs: 1000 },
        deadlineAt: '2030-01-01T00:00:00.000Z',
      };
      const internalCaller = await h.call(request('submitTask', { ...base, purpose: 'chat' }), {
        admin: true,
        callerId: EXERCISE_GENERATION_CALLER_ID,
      });
      expect(internalCaller.error?.code).toBe('unauthorized');
      const internalPurpose = await h.call(
        request('submitTask', { ...base, purpose: EXERCISE_GENERATION_PURPOSE }),
      );
      expect(internalPurpose.error?.code).toBe('unauthorized');
      expect(submitted).toEqual([]);
    } finally {
      await h.router.flush();
      await h.projections.closeAndDrain();
      await h.engine.shutdown();
    }
  });
});
