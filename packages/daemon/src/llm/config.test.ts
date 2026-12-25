import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import type {
  McpServerConfig,
  ProviderConfig,
  RoutingConfig,
  ToolGroup,
  WebConfigUpdate,
} from '@ophinion/protocol/llm/descriptor';
import { ConfigStore, ConfigStoreError, validateMcpServerConfig } from './config.js';
import {
  createNodeFileSystem,
  mcpSecretKey,
  SecretStore,
  WEB_SEARCH_SECRET_KEY,
  type ErrorReporter,
  type FileSystemPort,
} from './secrets.js';

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'ophinion-config-'));
  dirs.push(directory);
  return directory;
}

function collectReporter(): {
  errors: { error: unknown; context: string }[];
  reporter: ErrorReporter;
} {
  const errors: { error: unknown; context: string }[] = [];
  return {
    errors,
    reporter: (error, context) => {
      errors.push({ error, context });
    },
  };
}

function fixedClock(iso = '2026-01-02T03:04:05.000Z'): () => Date {
  return () => new Date(iso);
}

function providerConfig(id: string, overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id,
    type: 'ollama',
    label: `Provider ${id}`,
    enabled: true,
    settings: { endpoint: 'http://localhost:11434' },
    tools: { enabled: true, disabledTools: [] },
    ...overrides,
  };
}

function stdioServer(overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    id: 'srv-1',
    label: 'Local MCP',
    enabled: true,
    transport: 'stdio',
    command: 'node',
    args: ['server.js'],
    envKeys: ['API_KEY', 'TOKEN'],
    ...overrides,
  } as McpServerConfig;
}

function httpServer(overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    id: 'srv-http',
    label: 'HTTP MCP',
    enabled: true,
    transport: 'http',
    url: 'https://mcp.example.test/rpc',
    headerNames: ['Authorization'],
    ...overrides,
  } as McpServerConfig;
}

async function createStores(options?: { reporter?: ErrorReporter; now?: () => Date }) {
  const dataDir = await tempDir();
  const secrets = new SecretStore({ dataDir, errorReporter: options?.reporter });
  await secrets.reload();
  const config = new ConfigStore({
    dataDir,
    secrets,
    errorReporter: options?.reporter,
    now: options?.now ?? fixedClock(),
  });
  return { dataDir, config, secrets };
}

afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('ConfigStore tool settings', () => {
  test('defaults to all tools and groups disabled and persists fixed-shape groups', async () => {
    const { config, dataDir } = await createStores();
    expect(await config.getToolGroups()).toEqual({
      enabled: false,
      groups: { web: false, core: false, plugin: false, mcp: false },
    });
    expect(await config.getEnabledToolGroups()).toEqual([]);

    await config.setToolsEnabled(true);
    await config.setToolGroup('web', true);
    await config.setToolGroup('plugin', true);
    expect(await config.getEnabledToolGroups()).toEqual(['web', 'plugin']);
    await config.setToolsEnabled(false);
    expect(await config.getEnabledToolGroups()).toEqual([]);
    await config.setToolsEnabled(true);
    expect(await config.getEnabledToolGroups()).toEqual(['web', 'plugin']);

    await expect(config.setToolGroup('bogus' as ToolGroup, true)).rejects.toMatchObject({
      code: 'invalid_request',
    });
    await expect(config.setToolsEnabled('yes' as unknown as boolean)).rejects.toMatchObject({
      code: 'invalid_request',
    });

    const reloaded = new ConfigStore({ dataDir, now: fixedClock('2026-02-02T00:00:00.000Z') });
    expect(await reloaded.getToolGroups()).toEqual({
      enabled: true,
      groups: { web: true, core: false, plugin: true, mcp: false },
    });
    const document = JSON.parse(await readFile(config.path, 'utf8')) as {
      tools: { enabled: boolean; groups: Record<string, boolean> };
    };
    expect(document.tools).toEqual({
      enabled: true,
      groups: { web: true, core: false, plugin: true, mcp: false },
    });
  });
});

describe('ConfigStore provider persistence', () => {
  test('upserts, enables, removes, reloads and validates provider configs', async () => {
    const { config, dataDir } = await createStores();
    const first = await config.upsertProvider(providerConfig('cfg-1'));
    expect(first.updatedAt).toBe('2026-01-02T03:04:05.000Z');
    expect(await config.listProviders()).toHaveLength(1);

    await config.upsertProvider(providerConfig('cfg-2'));
    await config.removeProvider('cfg-1');
    await config.setProviderEnabled('cfg-2', false);
    expect(await config.getProvider('cfg-1')).toBeNull();
    expect((await config.getProvider('cfg-2'))?.enabled).toBe(false);

    const reloaded = new ConfigStore({ dataDir });
    expect(await reloaded.listProviders()).toEqual([
      expect.objectContaining({
        id: 'cfg-2',
        type: 'ollama',
        label: 'Provider cfg-2',
        enabled: false,
        settings: { endpoint: 'http://localhost:11434' },
      }),
    ]);

    await expect(config.removeProvider('missing')).rejects.toMatchObject({ code: 'not_found' });
    await expect(config.setProviderEnabled('missing', true)).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(
      config.upsertProvider(providerConfig('bad', { type: 'Not Valid' })),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(
      config.upsertProvider(
        providerConfig('bad-2', {
          settings: { endpoint: { nested: true } as unknown as string },
        }),
      ),
    ).rejects.toMatchObject({ code: 'invalid_request' });
  });

  test('migrates v1 documents and persists bounded model curation with validation', async () => {
    const { config, dataDir } = await createStores();
    await config.upsertProvider(providerConfig('cfg-1'));
    const document = JSON.parse(await readFile(config.path, 'utf8')) as Record<string, unknown>;
    document.version = 1;
    await writeFile(config.path, JSON.stringify(document), { mode: 0o600 });

    const reloaded = new ConfigStore({ dataDir });
    expect((await reloaded.listProviders())[0]).toMatchObject({ id: 'cfg-1' });
    const curated = await reloaded.upsertProvider(
      providerConfig('cfg-1', {
        settings: { endpoint: 'http://localhost:11434', model: 'default-model' },
        models: {
          manual: [
            {
              id: 'manual-model',
              label: 'Manual model',
              contextWindow: 8192,
              supportsTools: true,
            },
          ],
          hidden: ['discovered-model'],
        },
      }),
    );
    expect(curated.models).toEqual({
      manual: [
        {
          id: 'manual-model',
          label: 'Manual model',
          contextWindow: 8192,
          supportsTools: true,
        },
      ],
      hidden: ['discovered-model'],
    });
    const raw = JSON.parse(await readFile(config.path, 'utf8')) as {
      version: number;
      providers: Array<{ models?: unknown }>;
    };
    expect(raw.version).toBe(2);
    expect(raw.providers[0]?.models).toEqual(curated.models);

    const persisted = new ConfigStore({ dataDir });
    expect((await persisted.getProvider('cfg-1'))?.models).toEqual(curated.models);

    const invalidCuration = [
      { manual: [], hidden: ['default-model'] },
      { manual: [{ id: '   ' }], hidden: [] },
      { manual: [{ id: 'dup' }, { id: 'dup' }], hidden: [] },
      { manual: [], hidden: ['same', 'same'] },
      { manual: [{ id: 'bad', contextWindow: 0 }], hidden: [] },
      { manual: [{ id: 'bad', pricing: { inputPerMillion: -1 } }], hidden: [] },
      {
        manual: Array.from({ length: 101 }, (_, index) => ({ id: `model-${index}` })),
        hidden: [],
      },
    ];
    for (const models of invalidCuration) {
      await expect(
        persisted.upsertProvider(
          providerConfig('cfg-1', {
            settings: { endpoint: 'http://localhost:11434', model: 'default-model' },
            models: models as never,
          }),
        ),
      ).rejects.toMatchObject({ code: 'invalid_request' });
    }
    expect((await persisted.getProvider('cfg-1'))?.models).toEqual(curated.models);
  });

  test('enforces the provider configuration cap', async () => {
    const dataDir = await tempDir();
    const config = new ConfigStore({ dataDir, maxProviders: 1 });
    await config.upsertProvider(providerConfig('cfg-1'));
    await expect(config.upsertProvider(providerConfig('cfg-2'))).rejects.toMatchObject({
      code: 'too_large',
    });
    await config.upsertProvider(providerConfig('cfg-1', { label: 'Updated' }));
    expect((await config.getProvider('cfg-1'))?.label).toBe('Updated');
  });

  test('write failure reports, preserves in-memory state and leaves no temp files', async () => {
    const dataDir = await tempDir();
    const base = createNodeFileSystem();
    let failRename = false;
    const fs: FileSystemPort = {
      ...base,
      rename: async (oldPath, newPath) => {
        if (failRename) throw new Error('simulated config write failure');
        await base.rename(oldPath, newPath);
      },
    };
    const { errors, reporter } = collectReporter();
    const config = new ConfigStore({ dataDir, fs, errorReporter: reporter });
    await config.upsertProvider(providerConfig('cfg-1'));
    failRename = true;
    await expect(
      config.upsertProvider(providerConfig('cfg-1', { label: 'Broken' })),
    ).rejects.toMatchObject({ code: 'write_failed' });
    expect((await config.getProvider('cfg-1'))?.label).toBe('Provider cfg-1');
    expect(errors.some((entry) => entry.context === 'config:write')).toBe(true);
    const files = await readdir(join(dataDir, 'llm'));
    expect(files.some((name) => name.endsWith('.tmp'))).toBe(false);
    failRename = false;
    await config.upsertProvider(providerConfig('cfg-1', { label: 'Fixed' }));
    expect((await config.getProvider('cfg-1'))?.label).toBe('Fixed');
  });

  test('malformed files are reported and do not replace previously loaded state', async () => {
    const { config, dataDir } = await createStores();
    await config.upsertProvider(providerConfig('cfg-1'));
    await writeFile(config.path, '{"version":1,', { mode: 0o600 });
    const { errors, reporter } = collectReporter();
    const reloaded = new ConfigStore({ dataDir, errorReporter: reporter });
    await expect(reloaded.reload()).rejects.toMatchObject({ code: 'invalid_file' });
    expect(errors[0]?.context).toBe('config:parse');
    await expect(config.reload()).rejects.toBeInstanceOf(ConfigStoreError);
    expect((await config.getProvider('cfg-1'))?.id).toBe('cfg-1');
  });

  test('rejects secret-bearing extra fields and duplicate provider ids in the file', async () => {
    const { config, dataDir } = await createStores();
    await config.upsertProvider(providerConfig('cfg-1'));
    const document = JSON.parse(await readFile(config.path, 'utf8')) as Record<string, unknown>;
    document.secretValue = 'must-not-be-here';
    await writeFile(config.path, JSON.stringify(document), { mode: 0o600 });
    const { reporter, errors } = collectReporter();
    const withSecret = new ConfigStore({ dataDir, errorReporter: reporter });
    await expect(withSecret.reload()).rejects.toMatchObject({ code: 'invalid_file' });
    expect(errors[0]?.context).toBe('config:parse');

    delete document.secretValue;
    document.providers = [providerConfig('cfg-1'), providerConfig('cfg-1')];
    await writeFile(config.path, JSON.stringify(document), { mode: 0o600 });
    await expect(withSecret.reload()).rejects.toMatchObject({ code: 'invalid_file' });
  });
});

describe('ConfigStore MCP configuration', () => {
  test('persists stdio and HTTP servers and manages declared secret references', async () => {
    const { config, secrets, dataDir } = await createStores();
    await config.upsertMcpServer(stdioServer());
    await config.upsertMcpServer(httpServer());
    expect(await config.listMcpServers()).toHaveLength(2);

    await config.setMcpServerSecret('srv-1', 'API_KEY', 'super-mcp-secret');
    expect(await secrets.get(mcpSecretKey('srv-1', 'API_KEY'))).toBe('super-mcp-secret');
    expect(await config.getMcpSecretPresence('srv-1')).toEqual({
      API_KEY: true,
      TOKEN: false,
    });
    expect(await config.getSecretPresence([mcpSecretKey('srv-1', 'API_KEY'), 'other'])).toEqual({
      [mcpSecretKey('srv-1', 'API_KEY')]: true,
      other: false,
    });
    await expect(config.setMcpServerSecret('srv-1', 'UNDECLARED', 'value')).rejects.toMatchObject({
      code: 'invalid_request',
    });

    await config.clearMcpServerSecret('srv-1', 'API_KEY');
    expect(await config.getMcpSecretPresence('srv-1')).toEqual({
      API_KEY: false,
      TOKEN: false,
    });

    await config.setMcpServerEnabled('srv-1', false);
    expect((await config.getMcpServer('srv-1'))?.enabled).toBe(false);
    await expect(config.setMcpServerEnabled('missing', true)).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(config.removeMcpServer('missing')).rejects.toMatchObject({ code: 'not_found' });

    const reloaded = new ConfigStore({ dataDir });
    expect((await reloaded.getMcpServer('srv-http'))?.transport).toBe('http');
    expect((await reloaded.getMcpServer('srv-1'))?.enabled).toBe(false);
    const raw = await readFile(config.path, 'utf8');
    expect(raw).not.toContain('super-mcp-secret');

    await config.setMcpServerSecret('srv-1', 'TOKEN', 'remove-me');
    await config.removeMcpServer('srv-1');
    expect(await config.getMcpServer('srv-1')).toBeNull();
    expect(await secrets.get(mcpSecretKey('srv-1', 'TOKEN'))).toBeNull();
  });

  test('validates MCP server fields and bounds', async () => {
    const { config } = await createStores();
    expect(validateMcpServerConfig(stdioServer())).toBeNull();
    expect(validateMcpServerConfig(httpServer())).toBeNull();

    const invalidServers: McpServerConfig[] = [
      stdioServer({ command: '   ' }),
      stdioServer({ command: 'node\nrm' }),
      stdioServer({ envKeys: ['API_KEY', 'API_KEY'] }),
      httpServer({ headerNames: ['Authorization', 'Authorization'] }),
      httpServer({ url: 'ftp://mcp.example.test/rpc' }),
      httpServer({ url: 'https://user:pass@mcp.example.test/rpc' }),
      stdioServer({ args: 'nope' as unknown as string[] }),
      stdioServer({ transport: 'websocket' as unknown as 'stdio' }),
      { ...stdioServer(), unexpected: true } as unknown as McpServerConfig,
    ];
    for (const server of invalidServers) {
      expect(validateMcpServerConfig(server)).not.toBeNull();
      await expect(config.upsertMcpServer(server)).rejects.toMatchObject({
        code: 'invalid_request',
      });
    }
  });

  test('rejects MCP secrets without a secret store and enforces the server cap', async () => {
    const dataDir = await tempDir();
    const config = new ConfigStore({ dataDir, maxMcpServers: 1 });
    await config.upsertMcpServer(stdioServer());
    await expect(config.upsertMcpServer(httpServer())).rejects.toMatchObject({ code: 'too_large' });
    await expect(config.setMcpServerSecret('srv-1', 'API_KEY', 'x')).rejects.toMatchObject({
      code: 'secrets_unavailable',
    });
    await expect(config.getMcpSecretPresence('srv-1')).resolves.toEqual({
      API_KEY: false,
      TOKEN: false,
    });
  });

  test('rejects duplicate MCP server ids when loading the file', async () => {
    const { config, dataDir } = await createStores();
    await config.upsertMcpServer(stdioServer());
    const document = JSON.parse(await readFile(config.path, 'utf8')) as {
      mcpServers: McpServerConfig[];
    };
    document.mcpServers.push(stdioServer());
    await writeFile(config.path, JSON.stringify(document), { mode: 0o600 });
    const { reporter } = collectReporter();
    const reloaded = new ConfigStore({ dataDir, errorReporter: reporter });
    await expect(reloaded.reload()).rejects.toMatchObject({ code: 'invalid_file' });
  });
});

describe('ConfigStore web configuration', () => {
  test('persists non-secret web settings and stores the search secret separately', async () => {
    const { config, secrets, dataDir } = await createStores();
    expect(await config.getWebConfigSnapshot()).toEqual({
      allowPrivateNetwork: false,
      search: null,
      secretPresent: false,
    });

    const snapshot = await config.updateWebConfig({
      allowPrivateNetwork: true,
      search: {
        endpoint: 'https://search.example.test/query',
        method: 'POST',
        resultsPath: 'results',
        apiKeyHeader: 'X-API-Key',
      },
      searchSecret: 'web-search-secret-value',
    });
    expect(snapshot).toEqual({
      allowPrivateNetwork: true,
      secretPresent: true,
      search: {
        endpoint: 'https://search.example.test/query',
        method: 'POST',
        resultsPath: 'results',
        apiKeyHeader: 'X-API-Key',
      },
    });
    expect(await secrets.get(WEB_SEARCH_SECRET_KEY)).toBe('web-search-secret-value');
    const rawConfig = await readFile(config.path, 'utf8');
    expect(rawConfig).not.toContain('web-search-secret-value');
    expect(rawConfig).not.toContain('searchSecret');

    const reloadedConfig = new ConfigStore({ dataDir });
    const reloadedSecrets = new SecretStore({ dataDir });
    await reloadedSecrets.reload();
    expect(await reloadedConfig.getWebConfig()).toEqual({
      allowPrivateNetwork: true,
      search: {
        endpoint: 'https://search.example.test/query',
        method: 'POST',
        resultsPath: 'results',
        apiKeyHeader: 'X-API-Key',
      },
    });
    expect(await reloadedSecrets.get(WEB_SEARCH_SECRET_KEY)).toBe('web-search-secret-value');

    const cleared = await config.updateWebConfig({ search: null, searchSecret: null });
    expect(cleared).toEqual({ allowPrivateNetwork: true, search: null, secretPresent: false });
    expect(await secrets.get(WEB_SEARCH_SECRET_KEY)).toBeNull();
  });

  test('validates web updates and requires a secret store only when a secret is written', async () => {
    const dataDir = await tempDir();
    const config = new ConfigStore({ dataDir });
    await expect(config.updateWebConfig({ searchSecret: 'value' })).rejects.toMatchObject({
      code: 'secrets_unavailable',
    });
    await expect(
      config.updateWebConfig({
        search: { endpoint: 'ftp://search.example.test' },
      }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(
      config.updateWebConfig({
        search: { endpoint: 'https://user:pass@search.example.test/query' },
      }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(
      config.updateWebConfig({ unknown: true } as unknown as WebConfigUpdate),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    expect(await config.getWebConfig()).toEqual({ allowPrivateNetwork: false, search: null });

    const { config: withSecrets } = await createStores();
    await expect(
      withSecrets.updateWebConfig({ searchSecret: 'x'.repeat(8193) }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
  });

  test('presence views are value-free and bounded', async () => {
    const { secrets, config } = await createStores();
    await secrets.set('alpha', '1');
    expect(await config.getSecretPresence(['alpha', 'beta'])).toEqual({ alpha: true, beta: false });
    const keys = Array.from({ length: 513 }, (_, index) => `key-${index}`);
    await expect(config.getSecretPresence(keys)).rejects.toMatchObject({ code: 'too_large' });
  });
});

describe('ConfigStore routing', () => {
  test('persists and reloads routing with a fresh updatedAt', async () => {
    const { config, dataDir } = await createStores({
      now: fixedClock('2026-03-04T05:06:07.000Z'),
    });
    const routing: RoutingConfig = {
      defaultRoute: {
        configId: 'cfg-1',
        model: 'model-a',
        toolPolicy: { preapproved: [], unmatched: 'deny' },
      },
      purposes: {
        grading: {
          configId: 'cfg-2',
          fallback: [{ configId: 'cfg-1', model: 'model-a' }],
        },
      },
      spendingCap: { period: 'daily', capUsd: 5 },
    };
    const saved = await config.setRouting(routing);
    expect(saved?.updatedAt).toBe('2026-03-04T05:06:07.000Z');

    const reloaded = new ConfigStore({ dataDir });
    expect(await reloaded.getRouting()).toEqual(saved);

    expect(await config.setRouting(null)).toBeNull();
    expect(await reloaded.getRouting()).not.toBeNull();
    await reloaded.reload();
    expect(await reloaded.getRouting()).toBeNull();
  });

  test('validates routing bounds and route shapes', async () => {
    const { config } = await createStores();
    const fallbackChain = (depth: number): RoutingConfig['defaultRoute'] => ({
      configId: `cfg-${depth}`,
      fallback: depth > 0 ? [fallbackChain(depth - 1)] : undefined,
    });
    const invalidRoutings: RoutingConfig[] = [
      {
        defaultRoute: { configId: 'cfg-1' },
        purposes: {},
        spendingCap: { period: 'daily', capUsd: -1 },
      },
      {
        defaultRoute: { configId: '   ' },
        purposes: {},
      },
      {
        defaultRoute: {
          configId: 'cfg-1',
          fallback: Array.from({ length: 9 }, (_, index) => ({
            configId: `fallback-${index}`,
          })),
        },
        purposes: {},
      },
      {
        defaultRoute: fallbackChain(4),
        purposes: {},
      },
      {
        defaultRoute: {
          configId: 'cfg-1',
          extra: true,
        } as unknown as RoutingConfig['defaultRoute'],
        purposes: {},
      },
    ];
    for (const routing of invalidRoutings) {
      await expect(config.setRouting(routing)).rejects.toMatchObject({ code: 'invalid_request' });
    }
    expect(await config.getRouting()).toBeNull();
  });
});
