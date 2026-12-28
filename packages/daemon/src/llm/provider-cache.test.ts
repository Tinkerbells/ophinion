import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import type {
  ProviderCapabilities,
  ProviderCatalog,
  ProviderConfig,
  ProviderConfigField,
  ProviderStatusInfo,
} from '@ophinion/protocol/llm/descriptor';
import { ProviderSnapshotCache } from './provider-cache.js';
import { ProviderRegistry, type ProviderAdapter } from './registry.js';
import type { ErrorReporter } from './secrets.js';

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ophinion-provider-cache-'));
  dirs.push(dir);
  return dir;
}

const CAPABILITIES: ProviderCapabilities = {
  structuredOutput: true,
  streaming: true,
  vision: false,
  toolCalling: true,
  harnessTools: false,
  coreMcpTools: false,
  webTools: false,
  toolCategories: ['other'],
  permissionTiers: ['no_tools'],
  usageReporting: true,
  costReporting: false,
  modelDiscovery: true,
};

const FIELDS: ProviderConfigField[] = [
  { key: 'endpoint', label: 'Endpoint', kind: 'text', required: true },
  { key: 'model', label: 'Model', kind: 'text' },
  { key: 'apiKey', label: 'API key', kind: 'secret' },
];

interface AdapterState {
  status: ProviderStatusInfo;
  catalog: ProviderCatalog;
  statusError?: Error;
  catalogError?: Error;
  statusCalls: number;
  catalogCalls: number;
}

function makeState(overrides: Partial<AdapterState> = {}): AdapterState {
  return {
    status: { state: 'ready', diagnostic: 'healthy' },
    catalog: {
      models: [{ id: 'model-a', label: 'Model A', supportsTools: true, contextWindow: 4096 }],
    },
    statusCalls: 0,
    catalogCalls: 0,
    ...overrides,
  };
}

function makeConfig(id = 'cfg-1', overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id,
    type: 'test-provider',
    label: 'Test Provider',
    enabled: true,
    settings: { endpoint: 'https://provider.example.test' },
    tools: { enabled: true, disabledTools: [] },
    ...overrides,
  };
}

function createRegistry(
  state: AdapterState,
  options: {
    cache?: ProviderSnapshotCache;
    now?: () => Date;
    redact?: (text: string) => string;
    errors?: { error: unknown; context: string }[];
  } = {},
): ProviderRegistry {
  const registry = new ProviderRegistry({
    now: options.now ?? (() => new Date('2026-12-25T10:00:00.000Z')),
    reportError: (error, context) => options.errors?.push({ error, context }),
    secretPresence: () => true,
    redact: options.redact ?? ((text) => text),
    ...(options.cache ? { cache: options.cache } : {}),
  });
  registry.register({
    type: 'test-provider',
    label: 'Test Provider',
    configFields: FIELDS,
    createAdapter: (): ProviderAdapter => ({
      capabilities: () => CAPABILITIES,
      status: async () => {
        state.statusCalls += 1;
        if (state.statusError) throw state.statusError;
        return state.status;
      },
      listCatalog: async () => {
        state.catalogCalls += 1;
        if (state.catalogError) throw state.catalogError;
        return state.catalog;
      },
    }),
  });
  return registry;
}

describe('ProviderSnapshotCache persistence', () => {
  test('restores stale catalogs after restart, preserves them on failed refresh and persists no secrets or paths', async () => {
    const dataDir = await tempDir();
    const errors: { error: unknown; context: string }[] = [];
    const cache = new ProviderSnapshotCache({
      dataDir,
      errorReporter: (error, context) => errors.push({ error, context }),
    });
    await cache.load();
    const firstState = makeState({
      status: {
        state: 'ready',
        diagnostic: 'healthy at /home/voiduser/private/provider.json sk-cache-secret',
      },
      catalog: {
        models: [
          {
            id: 'model-a',
            label: 'Model A',
            supportsTools: true,
            contextWindow: 4096,
            rawBody: 'raw-provider-body',
          } as never,
        ],
        rawBody: 'raw-provider-body',
      } as never,
    });
    const registry = createRegistry(firstState, {
      cache,
      redact: (text) => text.replace('sk-cache-secret', '[REDACTED]'),
      errors,
    });
    const config = makeConfig();
    registry.upsertConfig(config);
    await registry.refreshCatalog('cfg-1');
    await registry.getStatus('cfg-1');
    await registry.flushCache();

    const rawCache = await readFile(cache.path, 'utf8');
    expect(rawCache).not.toContain('sk-cache-secret');
    expect(rawCache).not.toContain('/home/voiduser');
    expect(rawCache).not.toContain('raw-provider-body');
    expect(rawCache).not.toContain('apiKey');
    const parsed = JSON.parse(rawCache) as {
      version: number;
      entries: Array<Record<string, unknown>>;
    };
    expect(parsed.version).toBe(1);
    expect(parsed.entries).toHaveLength(1);
    expect(Object.keys(parsed.entries[0] ?? {}).sort()).toEqual([
      'capabilities',
      'catalog',
      'checkedAt',
      'configId',
      'fingerprint',
      'status',
    ]);
    const snapshotText = JSON.stringify(await registry.getSnapshot('cfg-1', { probe: false }));
    expect(snapshotText).not.toContain('sk-cache-secret');
    expect(snapshotText).not.toContain('/home/voiduser');
    expect(snapshotText).not.toContain('raw-provider-body');

    const restoredCache = new ProviderSnapshotCache({ dataDir });
    await restoredCache.load();
    expect(restoredCache.isLoaded).toBe(true);
    const restoredState = makeState();
    restoredState.catalogError = new Error(
      'catalog offline at /opt/private/cache.json sk-cache-secret',
    );
    const restored = createRegistry(restoredState, {
      cache: restoredCache,
      redact: (text) => text.replace('sk-cache-secret', '[REDACTED]'),
    });
    restored.upsertConfig(config);
    expect(restoredState.statusCalls).toBe(0);
    expect(restoredState.catalogCalls).toBe(0);
    const staleSnapshot = await restored.getSnapshot('cfg-1', { probe: false });
    expect(staleSnapshot.status.state).toBe('ready');
    expect(staleSnapshot.catalog).toMatchObject({
      stale: true,
      fetchedAt: '2026-12-25T10:00:00.000Z',
      models: [{ id: 'model-a', label: 'Model A', supportsTools: true }],
    });
    expect(staleSnapshot.catalog.models).toEqual([
      { id: 'model-a', label: 'Model A', supportsTools: true, contextWindow: 4096 },
    ]);

    const failedCatalog = await restored.refreshCatalog('cfg-1');
    expect(failedCatalog).toMatchObject({
      stale: true,
      fetchedAt: '2026-12-25T10:00:00.000Z',
      models: [{ id: 'model-a' }],
    });
    const failedSnapshot = await restored.getSnapshot('cfg-1', { probe: false });
    expect(failedSnapshot.catalog).toMatchObject({ stale: true, models: [{ id: 'model-a' }] });
    expect(failedSnapshot.diagnostic).toContain('[REDACTED]');
    expect(failedSnapshot.diagnostic).not.toContain('/opt/private');
    expect(failedSnapshot.diagnostic).not.toContain('sk-cache-secret');
    await restored.flushCache();
    const afterFailureCache = await readFile(restoredCache.path, 'utf8');
    expect(afterFailureCache).not.toContain('sk-cache-secret');
    expect(afterFailureCache).not.toContain('/opt/private');
    expect(afterFailureCache).toContain('model-a');

    const thirdCache = new ProviderSnapshotCache({ dataDir });
    await thirdCache.load();
    const third = createRegistry(makeState(), { cache: thirdCache });
    third.upsertConfig(config);
    const thirdSnapshot = await third.getSnapshot('cfg-1', { probe: false });
    expect(thirdSnapshot.catalog).toMatchObject({ stale: true, models: [{ id: 'model-a' }] });
    expect(thirdSnapshot.diagnostic).toContain('[REDACTED]');
  });

  test('invalidates cached entries when provider type or settings change', async () => {
    const dataDir = await tempDir();
    const cache = new ProviderSnapshotCache({ dataDir });
    await cache.load();
    const state = makeState();
    const registry = createRegistry(state, { cache });
    const config = makeConfig();
    registry.upsertConfig(config);
    await registry.refreshCatalog('cfg-1');
    await registry.flushCache();

    const restoredCache = new ProviderSnapshotCache({ dataDir });
    await restoredCache.load();
    const restored = createRegistry(makeState(), { cache: restoredCache });
    restored.upsertConfig(config);
    expect(restored.getCatalog('cfg-1').models.map((model) => model.id)).toEqual(['model-a']);

    restored.upsertConfig(
      makeConfig('cfg-1', { settings: { endpoint: 'https://changed.example.test' } }),
    );
    expect(restored.getCatalog('cfg-1').models).toEqual([]);
    await restored.flushCache();
    expect(restoredCache.list()).toEqual([]);
    const cacheFile = JSON.parse(await readFile(restoredCache.path, 'utf8')) as {
      entries: unknown[];
    };
    expect(cacheFile.entries).toEqual([]);

    const thirdCache = new ProviderSnapshotCache({ dataDir });
    await thirdCache.load();
    const third = createRegistry(makeState(), { cache: thirdCache });
    third.upsertConfig(
      makeConfig('cfg-1', { settings: { endpoint: 'https://changed.example.test' } }),
    );
    expect(third.getCatalog('cfg-1').models).toEqual([]);
  });

  test('ignores corrupt, incomplete and oversized cache files without failing startup', async () => {
    const dataDir = await tempDir();
    const llmDir = join(dataDir, 'llm');
    await mkdir(llmDir, { recursive: true, mode: 0o700 });
    const cachePath = join(llmDir, 'provider-cache.json');
    const errors: { error: unknown; context: string }[] = [];
    const reporter: ErrorReporter = (error, context) => errors.push({ error, context });

    await writeFile(cachePath, '{"version":1,', { mode: 0o600 });
    const corrupt = new ProviderSnapshotCache({ dataDir, errorReporter: reporter });
    await corrupt.load();
    expect(corrupt.size).toBe(0);
    expect(errors.some((entry) => entry.context === 'provider-cache:parse')).toBe(true);
    const registry = createRegistry(makeState(), { cache: corrupt });
    registry.upsertConfig(makeConfig());
    const snapshot = await registry.getSnapshot('cfg-1', { probe: false });
    expect(snapshot.status.state).toBe('unreachable');
    expect(snapshot.catalog).toMatchObject({ stale: false, models: [] });

    await writeFile(
      cachePath,
      JSON.stringify({
        version: 1,
        entries: [{ configId: 'cfg-1', fingerprint: 'x', status: { state: 'ready' } }],
      }),
      { mode: 0o600 },
    );
    const incomplete = new ProviderSnapshotCache({ dataDir, errorReporter: reporter });
    await incomplete.load();
    expect(incomplete.size).toBe(0);

    const oversizedText = JSON.stringify({ version: 1, entries: [], padding: 'x'.repeat(600) });
    await writeFile(cachePath, oversizedText, { mode: 0o600 });
    const oversizedErrors: { error: unknown; context: string }[] = [];
    const oversized = new ProviderSnapshotCache({
      dataDir,
      maxBytes: 256,
      errorReporter: (error, context) => oversizedErrors.push({ error, context }),
    });
    await oversized.load();
    expect(oversized.size).toBe(0);
    expect(oversizedErrors.some((entry) => entry.context === 'provider-cache:parse')).toBe(true);
  });

  test('bounds entry count and model metadata while writing atomically', async () => {
    const dataDir = await tempDir();
    const cache = new ProviderSnapshotCache({ dataDir, maxEntries: 2 });
    await cache.load();
    for (let index = 0; index < 3; index += 1) {
      cache.put({
        configId: `cfg-${index}`,
        fingerprint: `fingerprint-${index}`,
        status: { state: 'ready' },
        capabilities: CAPABILITIES,
        catalog: {
          models: [{ id: `model-${index}`, label: `Model ${index}`, supportsTools: true }],
          fetchedAt: '2026-12-25T10:00:00.000Z',
          stale: false,
        },
        checkedAt: '2026-12-25T10:00:00.000Z',
      });
    }
    await cache.flush();
    expect(cache.size).toBe(2);
    const raw = JSON.parse(await readFile(cache.path, 'utf8')) as {
      entries: Array<{ configId: string }>;
    };
    expect(raw.entries.map((entry) => entry.configId)).toEqual(['cfg-1', 'cfg-2']);

    const boundedDir = await tempDir();
    const bounded = new ProviderSnapshotCache({ dataDir: boundedDir, maxBytes: 256 });
    await bounded.load();
    bounded.put({
      configId: 'cfg-big',
      fingerprint: 'fingerprint',
      status: { state: 'ready', diagnostic: 'x'.repeat(400) },
      capabilities: CAPABILITIES,
      catalog: {
        models: Array.from({ length: 20 }, (_, index) => ({
          id: `model-${index}`,
          label: `Model ${index}`,
          supportsTools: true,
        })),
      },
      checkedAt: '2026-12-25T10:00:00.000Z',
    });
    await bounded.flush();
    const boundedBytes = (await readFile(bounded.path, 'utf8')).length;
    expect(boundedBytes).toBeLessThanOrEqual(256);
    expect(JSON.parse(await readFile(bounded.path, 'utf8'))).toEqual({
      version: 1,
      entries: [],
    });
  });

  test('round-trips reasoningStream and isolatedMcpTools and rejects malformed persisted values', async () => {
    const entryBase = {
      fingerprint: 'fingerprint',
      status: { state: 'ready' as const },
      capabilities: CAPABILITIES,
      catalog: { models: [] },
      checkedAt: '2026-12-25T10:00:00.000Z',
    };
    const dataDir = await tempDir();
    const cache = new ProviderSnapshotCache({ dataDir });
    await cache.load();
    cache.put({
      ...entryBase,
      configId: 'cfg-reasoning',
      capabilities: { ...CAPABILITIES, reasoningStream: true },
    });
    cache.put({
      ...entryBase,
      configId: 'cfg-absent',
    });
    cache.put({
      ...entryBase,
      configId: 'cfg-isolated',
      capabilities: { ...CAPABILITIES, isolatedMcpTools: true },
    });
    cache.put({
      ...entryBase,
      configId: 'cfg-isolated-false',
      capabilities: { ...CAPABILITIES, isolatedMcpTools: false },
    });
    await cache.flush();

    const restored = new ProviderSnapshotCache({ dataDir });
    await restored.load();
    expect(restored.get('cfg-reasoning', 'fingerprint')?.capabilities.reasoningStream).toBe(true);
    expect(restored.get('cfg-absent', 'fingerprint')?.capabilities).not.toHaveProperty(
      'reasoningStream',
    );
    expect(restored.get('cfg-absent', 'fingerprint')?.capabilities).not.toHaveProperty(
      'isolatedMcpTools',
    );
    expect(restored.get('cfg-isolated', 'fingerprint')?.capabilities.isolatedMcpTools).toBe(true);
    expect(restored.get('cfg-isolated-false', 'fingerprint')?.capabilities.isolatedMcpTools).toBe(
      false,
    );

    await writeFile(
      restored.path,
      JSON.stringify({
        version: 1,
        entries: [
          {
            ...entryBase,
            configId: 'cfg-bad',
            capabilities: { ...CAPABILITIES, reasoningStream: 'yes' },
          },
          {
            ...entryBase,
            configId: 'cfg-bad-isolated',
            capabilities: { ...CAPABILITIES, isolatedMcpTools: 'yes' },
          },
        ],
      }),
      { mode: 0o600 },
    );
    const loadErrors: Array<{ error: unknown; context: string }> = [];
    const malformed = new ProviderSnapshotCache({
      dataDir,
      errorReporter: (error, context) => loadErrors.push({ error, context }),
    });
    await malformed.load();
    expect(malformed.size).toBe(0);
    expect(loadErrors.some((entry) => entry.context === 'provider-cache:parse')).toBe(true);

    const putErrors: Array<{ error: unknown; context: string }> = [];
    const strict = new ProviderSnapshotCache({
      dataDir: await tempDir(),
      errorReporter: (error, context) => putErrors.push({ error, context }),
    });
    await strict.load();
    strict.put({
      ...entryBase,
      configId: 'cfg-bad',
      capabilities: { ...CAPABILITIES, reasoningStream: 'yes' } as never,
    });
    expect(strict.size).toBe(0);
    expect(putErrors.some((entry) => entry.context === 'provider-cache:entry')).toBe(true);
  });

  test('invalidates mismatched persisted entries for configured providers on startup', async () => {
    const dataDir = await tempDir();
    const cache = new ProviderSnapshotCache({ dataDir });
    await cache.load();
    const registry = createRegistry(makeState(), { cache });
    registry.upsertConfig(makeConfig());
    await registry.refreshCatalog('cfg-1');
    await registry.flushCache();

    const restoredCache = new ProviderSnapshotCache({ dataDir });
    await restoredCache.load();
    expect(restoredCache.size).toBe(1);
    const restored = createRegistry(makeState(), { cache: restoredCache });
    restored.upsertConfig(
      makeConfig('cfg-1', { settings: { endpoint: 'https://changed.example.test' } }),
    );
    expect(restored.getCatalog('cfg-1').models).toEqual([]);
    await restored.flushCache();
    expect(restoredCache.list()).toEqual([]);
    const cleared = JSON.parse(await readFile(restoredCache.path, 'utf8')) as {
      entries: unknown[];
    };
    expect(cleared.entries).toEqual([]);
  });

  test('persists base capabilities independently of tool policy across restart', async () => {
    const dataDir = await tempDir();
    const cache = new ProviderSnapshotCache({ dataDir });
    await cache.load();
    const registry = createRegistry(makeState(), { cache });
    const toolsDisabled = makeConfig('cfg-1', { tools: { enabled: false, disabledTools: [] } });
    registry.upsertConfig(toolsDisabled);
    await registry.refreshCatalog('cfg-1');
    expect((await registry.getSnapshot('cfg-1', { probe: false })).capabilities.toolCalling).toBe(
      false,
    );
    await registry.flushCache();
    const raw = JSON.parse(await readFile(cache.path, 'utf8')) as {
      entries: Array<{ capabilities: { toolCalling: boolean } }>;
    };
    expect(raw.entries[0]?.capabilities.toolCalling).toBe(true);

    const restoredCache = new ProviderSnapshotCache({ dataDir });
    await restoredCache.load();
    const restored = createRegistry(makeState(), { cache: restoredCache });
    restored.upsertConfig(makeConfig('cfg-1'));
    const snapshot = await restored.getSnapshot('cfg-1', { probe: false });
    expect(snapshot.capabilities.toolCalling).toBe(true);
    expect(snapshot.catalog.models.map((model) => model.id)).toContain('model-a');
  });

  test('persists disabled status while keeping the last known catalog stale', async () => {
    const dataDir = await tempDir();
    const cache = new ProviderSnapshotCache({ dataDir });
    await cache.load();
    const registry = createRegistry(makeState(), { cache });
    const config = makeConfig();
    registry.upsertConfig(config);
    await registry.refreshCatalog('cfg-1');
    await registry.getStatus('cfg-1');
    await registry.flushCache();
    registry.upsertConfig(makeConfig('cfg-1', { enabled: false }));
    const disabledSnapshot = await registry.getSnapshot('cfg-1');
    expect(disabledSnapshot.status).toEqual({ state: 'disabled' });
    await registry.flushCache();
    const disabledRefreshed = await registry.getSnapshot('cfg-1', { refreshCatalog: true });
    expect(disabledRefreshed.status).toEqual({ state: 'disabled' });
    expect(disabledRefreshed.catalog.stale).toBe(true);
    const raw = JSON.parse(await readFile(cache.path, 'utf8')) as {
      entries: Array<{
        status: { state: string };
        catalog: { models: Array<{ id: string }> };
      }>;
    };
    expect(raw.entries[0]?.status.state).toBe('disabled');
    expect(raw.entries[0]?.catalog.models.map((model) => model.id)).toEqual(['model-a']);

    const restoredCache = new ProviderSnapshotCache({ dataDir });
    await restoredCache.load();
    const restored = createRegistry(makeState(), { cache: restoredCache });
    restored.upsertConfig(makeConfig('cfg-1', { enabled: false }));
    const restoredSnapshot = await restored.getSnapshot('cfg-1', { probe: false });
    expect(restoredSnapshot.status).toEqual({ state: 'disabled' });
    expect(restoredSnapshot.catalog).toMatchObject({
      stale: true,
      models: [{ id: 'model-a' }],
    });
  });

  test('redacts persisted diagnostics when restoring cache entries', async () => {
    const dataDir = await tempDir();
    const cache = new ProviderSnapshotCache({ dataDir });
    await cache.load();
    const registry = createRegistry(makeState(), {
      cache,
      redact: (text) => text.replace('sk-cache-secret', '[REDACTED]'),
    });
    const config = makeConfig();
    registry.upsertConfig(config);
    await registry.refreshCatalog('cfg-1');
    await registry.getStatus('cfg-1');
    await registry.flushCache();

    const cachePath = join(dataDir, 'llm', 'provider-cache.json');
    const parsed = JSON.parse(await readFile(cachePath, 'utf8')) as {
      entries: Array<Record<string, unknown>>;
    };
    const entry = parsed.entries[0];
    if (!entry) throw new Error('expected a persisted cache entry');
    entry.status = {
      state: 'ready',
      diagnostic: 'status at /home/voiduser/private/provider.json sk-cache-secret',
    };
    entry.catalogDiagnostic = 'catalog at /opt/private/cache.json sk-cache-secret';
    await writeFile(cachePath, `${JSON.stringify(parsed)}\n`, { mode: 0o600 });

    const restoredCache = new ProviderSnapshotCache({ dataDir });
    await restoredCache.load();
    const restored = createRegistry(makeState(), {
      cache: restoredCache,
      redact: (text) => text.replace('sk-cache-secret', '[REDACTED]'),
    });
    restored.upsertConfig(config);
    const snapshot = await restored.getSnapshot('cfg-1', { probe: false });
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain('sk-cache-secret');
    expect(serialized).not.toContain('/home/voiduser');
    expect(serialized).not.toContain('/opt/private');
    expect(snapshot.status.diagnostic).toContain('[REDACTED]');
    expect(snapshot.diagnostic).toContain('[REDACTED]');
  });
});
