import { describe, expect, test } from 'vitest';
import type {
  CatalogModel,
  McpServerSnapshot,
  ProviderCapabilities,
  ProviderConfigSnapshot,
  Route,
  RoutingConfig,
  TaskRequest,
  ToolGrants,
  ToolGroupsSettings,
  ToolPolicy,
  ToolRef,
  WebConfigSnapshot,
} from '@ophinion/protocol/llm';
import type { ConsentSettings } from './grants.js';
import {
  intersectToolPolicies,
  resolveTaskRoute,
  routeKeyForPurpose,
  RoutingService,
  validateRoutingConfig,
  type RoutingEnvironment,
} from './routing.js';

const baseCapabilities = (patch: Partial<ProviderCapabilities> = {}): ProviderCapabilities => ({
  structuredOutput: true,
  streaming: true,
  vision: true,
  toolCalling: true,
  harnessTools: false,
  coreMcpTools: false,
  webTools: true,
  toolCategories: ['web', 'files', 'mcp', 'other'],
  permissionTiers: [],
  usageReporting: true,
  costReporting: true,
  modelDiscovery: true,
  ...patch,
});

const baseModel = (patch: Partial<CatalogModel> = {}): CatalogModel => ({
  id: 'model-a',
  label: 'Model A',
  contextWindow: 100_000,
  maxOutputTokens: 4096,
  supportsTools: true,
  supportsStructuredOutput: true,
  supportsVision: true,
  ...patch,
});

function provider(
  id: string,
  patch: {
    type?: string;
    enabled?: boolean;
    status?: ProviderConfigSnapshot['status'];
    capabilities?: Partial<ProviderCapabilities>;
    models?: CatalogModel[];
    curation?: ProviderConfigSnapshot['models'];
    tools?: ProviderConfigSnapshot['tools'];
  } = {},
): ProviderConfigSnapshot {
  return {
    id,
    type: patch.type ?? 'openai-compatible',
    label: id,
    enabled: patch.enabled ?? true,
    settings: {},
    tools: patch.tools ?? { enabled: true, disabledTools: [] },
    ...(patch.curation !== undefined ? { models: patch.curation } : {}),
    status: patch.status ?? { state: 'ready' },
    capabilities: baseCapabilities(patch.capabilities),
    catalog: { models: patch.models ?? [baseModel()] },
    consents: { hostTools: false, network: false },
    secretPresence: {},
  };
}

function harnessProvider(
  id: string,
  patch: {
    capabilities?: Partial<ProviderCapabilities>;
    models?: CatalogModel[];
    tools?: ProviderConfigSnapshot['tools'];
  } = {},
): ProviderConfigSnapshot {
  return provider(id, {
    type: 'claude-code',
    capabilities: {
      toolCalling: false,
      harnessTools: true,
      coreMcpTools: true,
      permissionTiers: ['no_tools', 'workspace', 'host'],
      ...patch.capabilities,
    },
    models: patch.models ?? [baseModel({ id: 'model-a', supportsTools: false })],
    ...(patch.tools !== undefined ? { tools: patch.tools } : {}),
  });
}

function allGroups(patch: Partial<ToolGroupsSettings['groups']> = {}): ToolGroupsSettings {
  return {
    enabled: true,
    groups: {
      web: patch.web ?? true,
      core: patch.core ?? true,
      plugin: patch.plugin ?? true,
      mcp: patch.mcp ?? true,
    },
  };
}

function allowConsents(patch: Partial<ConsentSettings> = {}): ConsentSettings {
  return {
    web: patch.web ?? true,
    network: patch.network ?? true,
    host: patch.host ?? false,
    privateNetwork: patch.privateNetwork ?? false,
  };
}

function mcpServer(
  id: string,
  patch: {
    enabled?: boolean;
    status?: McpServerSnapshot['status'];
    tools?: string[];
    filter?: { allow?: string[]; deny?: string[] };
  } = {},
): McpServerSnapshot {
  return {
    id,
    label: id,
    enabled: patch.enabled ?? true,
    ...(patch.filter !== undefined ? { filter: patch.filter } : {}),
    status: patch.status ?? 'ready',
    catalogStale: false,
    tools: (patch.tools ?? ['search', 'read']).map((name) => ({
      name,
      description: name,
      inputSchema: {},
    })),
    secretPresence: {},
    transport: 'stdio',
    command: 'server',
    args: [],
    envKeys: [],
  };
}

interface EnvState {
  config?: RoutingConfig | undefined;
  providers: Map<string, ProviderConfigSnapshot>;
  mcpServers: Map<string, McpServerSnapshot>;
  coreToolNames?: string[] | undefined;
  pluginTools?: Map<string, string[]> | undefined;
  groups: ToolGroupsSettings;
  consents: ConsentSettings;
  routeGrants: Map<string, ToolGrants>;
  webConfig?: WebConfigSnapshot | undefined;
}

function makeState(overrides: Partial<EnvState> = {}): EnvState {
  const state: EnvState = {
    config: { defaultRoute: { configId: 'openai', model: 'model-a' }, purposes: {} },
    providers: new Map([['openai', provider('openai')]]),
    mcpServers: new Map(),
    groups: allGroups(),
    consents: allowConsents(),
    routeGrants: new Map(),
    ...overrides,
  };
  return state;
}

function makeEnv(state: EnvState): RoutingEnvironment {
  return {
    getRoutingConfig: () => state.config,
    getProvider: (configId) => state.providers.get(configId),
    getToolGroups: () => state.groups,
    getConsents: () => state.consents,
    getMcpServers: () => state.mcpServers,
    getCoreToolNames: () => state.coreToolNames,
    getPluginTools: () => state.pluginTools,
    getWebConfig: () => state.webConfig,
    getRouteGrants: (routeKey) => state.routeGrants.get(routeKey) ?? {},
    clock: () => 1_700_000_000_000,
  };
}

const task = (patch: Partial<TaskRequest> = {}): TaskRequest => ({
  purpose: 'chat',
  messages: [{ role: 'user', content: 'hello' }],
  budget: { maxWallMs: 10_000 },
  deadlineAt: '2026-12-25T00:00:00.000Z',
  ...patch,
});

const policy = (patch: Partial<ToolPolicy> = {}): ToolPolicy => ({
  preapproved: [],
  unmatched: 'deny',
  ...patch,
});

const toolRef = (name: string): ToolRef => ({ kind: 'tool', name });
const mcpRef = (server: string, tool: string): ToolRef => ({ kind: 'mcp', server, tool });

describe('routing config validation', () => {
  test('accepts a valid default + purpose + fallback config and reports route keys', () => {
    const state = makeState();
    const config: RoutingConfig = {
      defaultRoute: { configId: 'openai', model: 'model-a', fallback: [{ configId: 'backup' }] },
      purposes: { grading: { configId: 'openai', model: 'model-a' } },
      spendingCap: { period: 'daily', capUsd: 10 },
      updatedAt: '2026-12-25T00:00:00.000Z',
    };
    const env = makeEnv(state);
    expect(validateRoutingConfig(config, env)).toMatchObject({ ok: false });
    state.providers.set(
      'backup',
      provider('backup', { models: [baseModel({ id: 'backup-model' })] }),
    );
    expect(validateRoutingConfig(config, env)).toEqual({ ok: true });
    expect(routeKeyForPurpose(config, 'grading')).toBe('grading');
    expect(routeKeyForPurpose(config, 'missing')).toBe('default');
    expect(routeKeyForPurpose(config)).toBe('default');
  });

  test('rejects missing/disabled providers, unknown models and catalog-less routes without model', () => {
    const state = makeState();
    const env = makeEnv(state);
    const missing = validateRoutingConfig(
      { defaultRoute: { configId: 'missing' }, purposes: {} },
      env,
    );
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.errors[0]).toMatchObject({
        path: 'defaultRoute.configId',
        code: 'provider_not_configured',
      });
    }

    state.providers.set('disabled', provider('disabled', { enabled: false }));
    const disabled = validateRoutingConfig(
      { defaultRoute: { configId: 'disabled' }, purposes: {} },
      env,
    );
    expect(disabled.ok).toBe(false);
    if (!disabled.ok) expect(disabled.errors[0]?.code).toBe('provider_not_configured');

    const unknownModel = validateRoutingConfig(
      { defaultRoute: { configId: 'openai', model: 'missing-model' }, purposes: {} },
      env,
    );
    expect(unknownModel.ok).toBe(false);
    if (!unknownModel.ok) {
      expect(unknownModel.errors[0]).toMatchObject({
        path: 'defaultRoute.model',
        code: 'no_compatible_provider',
      });
    }

    state.providers.set('empty', provider('empty', { models: [] }));
    const noModel = validateRoutingConfig(
      { defaultRoute: { configId: 'empty' }, purposes: {} },
      env,
    );
    expect(noModel.ok).toBe(false);
    if (!noModel.ok) {
      expect(noModel.errors[0]).toMatchObject({
        path: 'defaultRoute.model',
        code: 'invalid_request',
      });
    }
    expect(
      validateRoutingConfig({ defaultRoute: { configId: 'empty', model: 'm' }, purposes: {} }, env),
    ).toEqual({ ok: true });
  });

  test('rejects malformed policies, purpose count, spending caps and fallback bound violations', () => {
    const state = makeState();
    const env = makeEnv(state);
    const malformed = validateRoutingConfig(
      {
        defaultRoute: {
          configId: 'openai',
          toolPolicy: { preapproved: [], unmatched: 'sometimes' } as unknown as ToolPolicy,
        },
        purposes: {},
      },
      env,
    );
    expect(malformed.ok).toBe(false);

    const tooManyPurposes: Record<string, Route> = {};
    for (let index = 0; index < 65; index += 1) {
      tooManyPurposes[`p${index}`] = { configId: 'openai', model: 'model-a' };
    }
    const purposesResult = validateRoutingConfig(
      { defaultRoute: { configId: 'openai', model: 'model-a' }, purposes: tooManyPurposes },
      env,
    );
    expect(purposesResult.ok).toBe(false);
    if (!purposesResult.ok) {
      expect(purposesResult.errors.some((issue) => issue.path === 'purposes')).toBe(true);
    }

    for (const capUsd of [-1, Number.NaN, 100_001]) {
      const capResult = validateRoutingConfig(
        {
          defaultRoute: { configId: 'openai', model: 'model-a' },
          purposes: {},
          spendingCap: { period: 'daily', capUsd },
        },
        env,
      );
      expect(capResult.ok).toBe(false);
    }

    let tooWide: Route = { configId: 'openai', model: 'model-a' };
    for (let index = 0; index < 9; index += 1) {
      tooWide = { configId: 'openai', model: 'model-a', fallback: [tooWide] };
    }
    const widthResult = validateRoutingConfig({ defaultRoute: tooWide, purposes: {} }, env);
    expect(widthResult.ok).toBe(false);

    let tooDeep: Route = { configId: 'openai', model: 'model-a' };
    for (let index = 0; index < 3; index += 1) {
      tooDeep = { configId: 'openai', model: 'model-a', fallback: [tooDeep] };
    }
    const depthResult = validateRoutingConfig({ defaultRoute: tooDeep, purposes: {} }, env);
    expect(depthResult.ok).toBe(false);

    const cycle: Route = { configId: 'openai', model: 'model-a' };
    cycle.fallback = [cycle];
    const cycleResult = validateRoutingConfig({ defaultRoute: cycle, purposes: {} }, env);
    expect(cycleResult.ok).toBe(false);

    const fallbackWidening = validateRoutingConfig(
      {
        defaultRoute: {
          configId: 'openai',
          model: 'model-a',
          toolPolicy: policy({ preapproved: [] }),
          fallback: [
            {
              configId: 'openai',
              model: 'model-a',
              toolPolicy: policy({ preapproved: [toolRef('web_search')] }),
            },
          ],
        },
        purposes: {},
      },
      env,
    );
    expect(fallbackWidening.ok).toBe(false);
  });

  test('validates tool sources, groups, grants, consents, private-network consent and preapprovals', () => {
    const webPolicy = policy({
      web: true,
      preapproved: [toolRef('web_search')],
    });
    const config: RoutingConfig = {
      defaultRoute: { configId: 'openai', model: 'model-a', toolPolicy: webPolicy },
      purposes: {},
    };
    const state = makeState({
      config,
      groups: allGroups({ web: false }),
      routeGrants: new Map([['default', { web: true }]]),
    });
    expect(validateRoutingConfig(config, makeEnv(state)).ok).toBe(false);

    state.groups = allGroups();
    state.consents = allowConsents({ web: false });
    expect(validateRoutingConfig(config, makeEnv(state)).ok).toBe(false);

    state.consents = allowConsents();
    state.routeGrants = new Map();
    expect(validateRoutingConfig(config, makeEnv(state)).ok).toBe(false);

    state.routeGrants = new Map([['default', { web: true }]]);
    expect(validateRoutingConfig(config, makeEnv(state))).toEqual({ ok: true });

    state.webConfig = {
      allowPrivateNetwork: true,
      search: null,
      secretPresent: false,
    };
    state.consents = allowConsents({ privateNetwork: false });
    const privateNetwork = validateRoutingConfig(config, makeEnv(state));
    expect(privateNetwork.ok).toBe(false);
    if (!privateNetwork.ok) {
      expect(privateNetwork.errors.some((issue) => issue.code === 'unauthorized')).toBe(true);
    }
    state.consents = allowConsents({ privateNetwork: true });
    expect(validateRoutingConfig(config, makeEnv(state))).toEqual({ ok: true });

    state.groups = { ...allGroups(), enabled: false };
    expect(validateRoutingConfig(config, makeEnv(state)).ok).toBe(false);

    state.groups = allGroups();
    state.routeGrants = new Map([['default', { web: true }]]);
    const unknownPreapproved: RoutingConfig = {
      defaultRoute: {
        configId: 'openai',
        model: 'model-a',
        toolPolicy: policy({ coreTools: ['known'], preapproved: [toolRef('unknown')] }),
      },
      purposes: {},
    };
    state.routeGrants = new Map([['default', { coreTools: ['known'] }]]);
    state.coreToolNames = ['known'];
    expect(validateRoutingConfig(unknownPreapproved, makeEnv(state)).ok).toBe(false);
  });

  test('validates MCP, core, plugin and harness policy sources', () => {
    const state = makeState({
      mcpServers: new Map([['browser', mcpServer('browser')]]),
      coreToolNames: ['core-a', 'core-b'],
      pluginTools: new Map([['p1', ['tool-a', 'tool-b']]]),
    });
    const env = makeEnv(state);
    const mcpConfig: RoutingConfig = {
      defaultRoute: {
        configId: 'openai',
        model: 'model-a',
        toolPolicy: policy({ mcpServers: ['browser'], preapproved: [mcpRef('browser', 'search')] }),
      },
      purposes: {},
    };
    state.routeGrants = new Map([['default', { mcpServers: { browser: { enabled: true } } }]]);
    expect(validateRoutingConfig(mcpConfig, env)).toEqual({ ok: true });

    state.routeGrants = new Map();
    expect(validateRoutingConfig(mcpConfig, env).ok).toBe(false);

    state.routeGrants = new Map([
      ['default', { mcpServers: { browser: { enabled: true, allowedTools: ['read'] } } }],
    ]);
    const disallowedPreapproval: RoutingConfig = {
      defaultRoute: {
        configId: 'openai',
        model: 'model-a',
        toolPolicy: policy({
          mcpServers: ['browser'],
          mcpTools: [{ server: 'browser', tool: 'search' }],
        }),
      },
      purposes: {},
    };
    expect(validateRoutingConfig(disallowedPreapproval, env).ok).toBe(false);

    state.mcpServers.set('browser', mcpServer('browser', { enabled: false }));
    state.routeGrants = new Map([['default', { mcpServers: { browser: { enabled: true } } }]]);
    const disabledServer = validateRoutingConfig(
      {
        defaultRoute: {
          configId: 'openai',
          model: 'model-a',
          toolPolicy: policy({ mcpServers: ['browser'] }),
        },
        purposes: {},
      },
      env,
    );
    expect(disabledServer.ok).toBe(false);
    if (!disabledServer.ok) expect(disabledServer.errors[0]?.code).toBe('no_compatible_provider');

    state.coreToolNames = ['core-a'];
    state.routeGrants = new Map([['default', { coreTools: ['core-a', 'core-b'] }]]);
    const unknownCore = validateRoutingConfig(
      {
        defaultRoute: {
          configId: 'openai',
          model: 'model-a',
          toolPolicy: policy({ coreTools: ['core-b'] }),
        },
        purposes: {},
      },
      env,
    );
    expect(unknownCore.ok).toBe(false);

    state.routeGrants = new Map([['default', { pluginTools: { p1: { enabled: true } } }]]);
    const unknownPlugin = validateRoutingConfig(
      {
        defaultRoute: {
          configId: 'openai',
          model: 'model-a',
          toolPolicy: policy({ pluginTools: ['missing'] }),
        },
        purposes: {},
      },
      env,
    );
    expect(unknownPlugin.ok).toBe(false);

    state.routeGrants = new Map([['default', { harnessTier: 'workspace' }]]);
    const workspacePolicy = policy({ harnessTier: 'workspace' });
    expect(
      validateRoutingConfig(
        {
          defaultRoute: { configId: 'openai', model: 'model-a', toolPolicy: workspacePolicy },
          purposes: {},
        },
        env,
      ).ok,
    ).toBe(false);
    state.providers.set('harness', harnessProvider('harness'));
    expect(
      validateRoutingConfig(
        {
          defaultRoute: { configId: 'harness', model: 'model-a', toolPolicy: workspacePolicy },
          purposes: {},
        },
        env,
      ),
    ).toEqual({ ok: true });
    const hostPolicy = policy({ harnessTier: 'host' });
    expect(
      validateRoutingConfig(
        {
          defaultRoute: { configId: 'harness', model: 'model-a', toolPolicy: hostPolicy },
          purposes: {},
        },
        env,
      ).ok,
    ).toBe(false);
    state.consents = allowConsents({ host: true });
    state.routeGrants = new Map([['default', { harnessTier: 'host', hostConsent: true }]]);
    expect(
      validateRoutingConfig(
        {
          defaultRoute: { configId: 'harness', model: 'model-a', toolPolicy: hostPolicy },
          purposes: {},
        },
        env,
      ),
    ).toEqual({ ok: true });
  });
});

describe('route resolution, matching and fallbacks', () => {
  test('resolves default and purpose routes and captures an independent snapshot', () => {
    const state = makeState({
      providers: new Map([
        ['openai', provider('openai', { models: [baseModel({ id: 'model-a' })] })],
        [
          'anthropic',
          provider('anthropic', {
            type: 'anthropic',
            models: [baseModel({ id: 'claude' })],
          }),
        ],
      ]),
      config: {
        defaultRoute: { configId: 'openai', model: 'model-a' },
        purposes: { grading: { configId: 'anthropic', model: 'claude' } },
      },
    });
    const env = makeEnv(state);
    const defaultResult = resolveTaskRoute(task({ purpose: 'chat' }), {}, env);
    expect(defaultResult.ok).toBe(true);
    if (defaultResult.ok) {
      expect(defaultResult.routeKey).toBe('default');
      expect(defaultResult.snapshot).toMatchObject({
        configId: 'openai',
        providerType: 'openai-compatible',
        model: 'model-a',
        fallbacks: [],
        workspaceId: null,
      });
    }
    const gradingResult = resolveTaskRoute(
      task({ purpose: 'grading' }),
      { workspaceId: 'shared/alice/id' },
      env,
    );
    expect(gradingResult.ok).toBe(true);
    if (gradingResult.ok) {
      expect(gradingResult.routeKey).toBe('grading');
      expect(gradingResult.snapshot).toMatchObject({
        configId: 'anthropic',
        providerType: 'anthropic',
        model: 'claude',
        workspaceId: 'shared/alice/id',
      });
    }
  });

  test('resolves explicit task routes with inherited route policy and no configured fallbacks', () => {
    const state = makeState({
      providers: new Map([
        [
          'openai',
          provider('openai', {
            models: [baseModel({ id: 'model-a' }), baseModel({ id: 'org/model:latest' })],
          }),
        ],
        [
          'anthropic',
          provider('anthropic', { type: 'anthropic', models: [baseModel({ id: 'claude' })] }),
        ],
      ]),
      groups: allGroups(),
      consents: allowConsents(),
      routeGrants: new Map([['default', { coreTools: true }]]),
      config: {
        defaultRoute: {
          configId: 'openai',
          model: 'model-a',
          toolPolicy: policy({ coreTools: true }),
          fallback: [{ configId: 'anthropic', model: 'claude' }],
        },
        purposes: { grading: { configId: 'anthropic', model: 'claude' } },
      },
    });
    const env = makeEnv(state);
    const explicit = resolveTaskRoute(
      task({ route: { configId: 'openai', model: 'org/model:latest' } }),
      {},
      env,
    );
    expect(explicit.ok).toBe(true);
    if (explicit.ok) {
      expect(explicit.routeKey).toBe('default');
      expect(explicit.snapshot).toMatchObject({
        configId: 'openai',
        model: 'org/model:latest',
        fallbacks: [],
        toolPolicy: { coreTools: true },
      });
    }

    const purposeExplicit = resolveTaskRoute(
      task({ purpose: 'grading', route: { configId: 'openai', model: 'org/model:latest' } }),
      {},
      env,
    );
    expect(purposeExplicit.ok).toBe(true);
    if (purposeExplicit.ok) {
      expect(purposeExplicit.routeKey).toBe('grading');
      expect(purposeExplicit.snapshot).toMatchObject({
        configId: 'openai',
        model: 'org/model:latest',
        fallbacks: [],
        toolPolicy: { preapproved: [], unmatched: 'deny' },
      });
    }

    const fallback = resolveTaskRoute(task(), {}, env);
    expect(fallback.ok).toBe(true);
    if (fallback.ok) {
      expect(fallback.snapshot).toMatchObject({
        configId: 'openai',
        model: 'model-a',
        fallbacks: [{ configId: 'anthropic', providerType: 'anthropic', model: 'claude' }],
      });
    }
  });

  test('rejects missing, disabled, incompatible or ungranted explicit task routes', () => {
    const state = makeState({
      providers: new Map([
        ['openai', provider('openai')],
        ['other', provider('other', { models: [baseModel({ id: 'model-b' })] })],
        ['disabled', provider('disabled', { enabled: false })],
        ['empty', provider('empty', { models: [] })],
        ['limited', provider('limited', { capabilities: { vision: false } })],
        ['no-tools', provider('no-tools', { tools: { enabled: false, disabledTools: [] } })],
      ]),
      routeGrants: new Map([['default', { web: true }]]),
      config: {
        defaultRoute: {
          configId: 'openai',
          model: 'model-a',
          toolPolicy: policy({ web: true }),
        },
        purposes: {},
      },
    });
    const env = makeEnv(state);
    expect(
      resolveTaskRoute(task({ route: { configId: 'missing', model: 'model-a' } }), {}, env),
    ).toMatchObject({ ok: false, code: 'provider_not_configured' });
    expect(
      resolveTaskRoute(task({ route: { configId: 'disabled', model: 'model-a' } }), {}, env),
    ).toMatchObject({ ok: false, code: 'provider_not_configured' });
    expect(
      resolveTaskRoute(task({ route: { configId: 'openai', model: 'model-b' } }), {}, env),
    ).toMatchObject({ ok: false, code: 'no_compatible_provider' });
    expect(
      resolveTaskRoute(task({ route: { configId: 'other', model: 'model-a' } }), {}, env),
    ).toMatchObject({ ok: false, code: 'no_compatible_provider' });
    expect(
      resolveTaskRoute(
        task({
          route: { configId: 'limited', model: 'model-a' },
          requiredCapabilities: { vision: true },
        }),
        {},
        env,
      ),
    ).toMatchObject({ ok: false, code: 'no_compatible_provider' });
    expect(
      resolveTaskRoute(task({ route: { configId: 'no-tools', model: 'model-a' } }), {}, env),
    ).toMatchObject({ ok: false, code: 'no_compatible_provider' });
    expect(
      resolveTaskRoute(
        task({ route: { configId: 'openai', model: 'model-a' }, tools: { web: true } }),
        { callerGrants: ['llm.generate'] },
        env,
      ),
    ).toMatchObject({ ok: false, code: 'unauthorized' });
    expect(
      resolveTaskRoute(
        task({ route: { configId: 'openai', model: 'model-a' }, tools: { web: true } }),
        { callerGrants: ['llm.generate', 'llm.tools'] },
        env,
      ).ok,
    ).toBe(true);
    const allowance = resolveTaskRoute(
      task({ route: { configId: 'empty', model: 'custom/model' } }),
      { callerGrants: ['llm.generate', 'llm.tools'] },
      env,
    );
    expect(allowance.ok).toBe(true);
    if (allowance.ok) expect(allowance.snapshot.model).toBe('custom/model');

    const hiddenConfig: RoutingConfig = {
      defaultRoute: { configId: 'hidden-provider', model: 'hidden-model' },
      purposes: {},
    };
    const hiddenState = makeState({
      providers: new Map([
        [
          'hidden-provider',
          provider('hidden-provider', {
            models: [],
            curation: { manual: [], hidden: ['hidden-model'] },
          }),
        ],
      ]),
      config: hiddenConfig,
    });
    expect(
      resolveTaskRoute(
        task({ route: { configId: 'hidden-provider', model: 'hidden-model' } }),
        {},
        makeEnv(hiddenState),
      ),
    ).toMatchObject({ ok: false, code: 'no_compatible_provider' });
    expect(validateRoutingConfig(hiddenConfig, makeEnv(hiddenState)).ok).toBe(false);
  });

  test('failures map to provider_not_configured, no_compatible_provider and unauthorized', () => {
    expect(resolveTaskRoute(task(), {}, makeEnv(makeState({ config: undefined })))).toMatchObject({
      ok: false,
      code: 'provider_not_configured',
    });
    const missing = makeState();
    missing.config = { defaultRoute: { configId: 'missing' }, purposes: {} };
    expect(resolveTaskRoute(task(), {}, makeEnv(missing))).toMatchObject({
      ok: false,
      code: 'provider_not_configured',
    });

    const disabled = makeState();
    disabled.providers.set('openai', provider('openai', { enabled: false }));
    expect(resolveTaskRoute(task(), {}, makeEnv(disabled))).toMatchObject({
      ok: false,
      code: 'provider_not_configured',
    });

    const incompatible = makeState();
    incompatible.providers.set(
      'openai',
      provider('openai', { capabilities: { structuredOutput: false } }),
    );
    const failed = resolveTaskRoute(
      task({ requiredCapabilities: { structuredOutput: true } }),
      {},
      makeEnv(incompatible),
    );
    expect(failed).toMatchObject({ ok: false, code: 'no_compatible_provider' });
    if (!failed.ok) expect(failed.error.retryable).toBe(false);

    expect(
      resolveTaskRoute(
        task({ requiredCapabilities: { vision: true } }),
        { callerGrants: [] },
        makeEnv(makeState()),
      ),
    ).toMatchObject({ ok: false, code: 'unauthorized' });
  });

  test('capability matching covers structured output, vision, context, categories, cost and tool calling', () => {
    const state = makeState({
      providers: new Map([
        ['openai', provider('openai')],
        [
          'limited',
          provider('limited', {
            capabilities: {
              structuredOutput: false,
              vision: false,
              costReporting: false,
              toolCalling: false,
              toolCategories: ['other'],
            },
            models: [
              baseModel({
                supportsStructuredOutput: false,
                supportsVision: false,
                supportsTools: false,
              }),
            ],
          }),
        ],
      ]),
    });
    const env = makeEnv(state);
    for (const requiredCapabilities of [{ structuredOutput: false }, { vision: false }]) {
      expect(resolveTaskRoute(task({ requiredCapabilities }), {}, env).ok).toBe(true);
    }
    expect(
      resolveTaskRoute(task({ requiredCapabilities: { structuredOutput: true } }), {}, env).ok,
    ).toBe(true);
    expect(resolveTaskRoute(task({ requiredCapabilities: { vision: true } }), {}, env).ok).toBe(
      true,
    );
    expect(
      resolveTaskRoute(task({ requiredCapabilities: { minContextTokens: 200_000 } }), {}, env),
    ).toMatchObject({ ok: false, code: 'no_compatible_provider' });
    expect(
      resolveTaskRoute(task({ requiredCapabilities: { minContextTokens: 50_000 } }), {}, env).ok,
    ).toBe(true);
    expect(
      resolveTaskRoute(task({ requiredCapabilities: { toolCategories: ['files'] } }), {}, env).ok,
    ).toBe(true);
    expect(
      resolveTaskRoute(task({ requiredCapabilities: { toolCategories: ['shell'] } }), {}, env),
    ).toMatchObject({ ok: false, code: 'no_compatible_provider' });
    expect(
      resolveTaskRoute(task({ requiredCapabilities: { costReporting: true } }), {}, env).ok,
    ).toBe(true);
    expect(resolveTaskRoute(task({ requiredCapabilities: { webTools: true } }), {}, env).ok).toBe(
      true,
    );
    expect(
      resolveTaskRoute(task({ requiredCapabilities: { coreMcpTools: true } }), {}, env),
    ).toMatchObject({ ok: false, code: 'no_compatible_provider' });
    expect(
      resolveTaskRoute(task({ requiredCapabilities: { harnessTools: true } }), {}, env),
    ).toMatchObject({ ok: false, code: 'no_compatible_provider' });

    state.config = { defaultRoute: { configId: 'limited' }, purposes: {} };
    expect(resolveTaskRoute(task(), {}, env).ok).toBe(true);
    expect(
      resolveTaskRoute(task({ requiredCapabilities: { structuredOutput: true } }), {}, env),
    ).toMatchObject({ ok: false, code: 'no_compatible_provider' });
    expect(
      resolveTaskRoute(task({ requiredCapabilities: { vision: true } }), {}, env),
    ).toMatchObject({ ok: false, code: 'no_compatible_provider' });
    expect(
      resolveTaskRoute(task({ requiredCapabilities: { costReporting: true } }), {}, env),
    ).toMatchObject({ ok: false, code: 'no_compatible_provider' });
    expect(
      resolveTaskRoute(task({ requiredCapabilities: { toolCalling: true } }), {}, env),
    ).toMatchObject({ ok: false, code: 'no_compatible_provider' });
  });

  test('selects the first compatible model when the route model is omitted', () => {
    const state = makeState({
      providers: new Map([
        [
          'openai',
          provider('openai', {
            models: [
              baseModel({ id: 'no-vision', supportsVision: false }),
              baseModel({ id: 'vision', supportsVision: true }),
            ],
          }),
        ],
      ]),
      config: { defaultRoute: { configId: 'openai' }, purposes: {} },
    });
    const result = resolveTaskRoute(
      task({ requiredCapabilities: { vision: true } }),
      {},
      makeEnv(state),
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.snapshot.model).toBe('vision');
    const plain = resolveTaskRoute(task(), {}, makeEnv(state));
    expect(plain.ok).toBe(true);
    if (plain.ok) expect(plain.snapshot.model).toBe('no-vision');

    const unknown = resolveTaskRoute(
      task(),
      {},
      makeEnv(
        makeState({
          config: { defaultRoute: { configId: 'openai', model: 'nope' }, purposes: {} },
        }),
      ),
    );
    expect(unknown).toMatchObject({ ok: false, code: 'no_compatible_provider' });
  });

  test('fallbacks are ordered, deduplicated and skipped for incompatible primaries before selection', () => {
    const state = makeState({
      providers: new Map([
        [
          'primary',
          provider('primary', {
            capabilities: { structuredOutput: false },
            models: [baseModel({ id: 'p-model' })],
          }),
        ],
        [
          'backup',
          provider('backup', {
            type: 'anthropic',
            models: [baseModel({ id: 'b-model' })],
          }),
        ],
        [
          'third',
          provider('third', {
            type: 'ollama',
            models: [baseModel({ id: 'c-model' })],
          }),
        ],
      ]),
      config: {
        defaultRoute: {
          configId: 'primary',
          model: 'p-model',
          fallback: [
            { configId: 'backup', model: 'b-model' },
            { configId: 'backup', model: 'b-model' },
            { configId: 'third', model: 'c-model' },
          ],
        },
        purposes: {},
      },
    });
    const env = makeEnv(state);
    const result = resolveTaskRoute(
      task({ requiredCapabilities: { structuredOutput: true } }),
      {},
      env,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.snapshot.configId).toBe('backup');
      expect(result.snapshot.fallbacks).toEqual([
        { configId: 'third', providerType: 'ollama', model: 'c-model' },
      ]);
    }

    const allCompatible = resolveTaskRoute(task(), {}, env);
    expect(allCompatible.ok).toBe(true);
    if (allCompatible.ok) {
      expect(allCompatible.snapshot).toMatchObject({
        configId: 'primary',
        providerType: 'openai-compatible',
        model: 'p-model',
        fallbacks: [
          { configId: 'backup', providerType: 'anthropic', model: 'b-model' },
          { configId: 'third', providerType: 'ollama', model: 'c-model' },
        ],
      });
    }

    const noneCompatible = resolveTaskRoute(
      task({ requiredCapabilities: { minContextTokens: 999_999 } }),
      {},
      env,
    );
    expect(noneCompatible).toMatchObject({ ok: false, code: 'no_compatible_provider' });
  });

  test('config and provider changes affect only new tasks; captured snapshots stay immutable', () => {
    const state = makeState({
      providers: new Map([
        ['a', provider('a', { models: [baseModel({ id: 'm-a' })] })],
        ['b', provider('b', { type: 'anthropic', models: [baseModel({ id: 'm-b' })] })],
      ]),
      config: {
        defaultRoute: {
          configId: 'a',
          model: 'm-a',
          toolPolicy: policy({ web: true, preapproved: [toolRef('web_search')] }),
          fallback: [{ configId: 'b', model: 'm-b' }],
        },
        purposes: {},
      },
      routeGrants: new Map([['default', { web: true }]]),
    });
    const env = makeEnv(state);
    const first = resolveTaskRoute(task(), {}, env);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const firstSnapshot = JSON.parse(JSON.stringify(first.snapshot)) as typeof first.snapshot;
    expect(first.snapshot.fallbacks).toHaveLength(1);

    (state.config?.defaultRoute.toolPolicy?.preapproved ?? []).push(toolRef('web_read'));
    state.config = { defaultRoute: { configId: 'b', model: 'm-b' }, purposes: {} };
    state.providers.set('a', provider('a', { enabled: false }));
    state.routeGrants = new Map();

    expect(first.snapshot).toEqual(firstSnapshot);
    expect(first.snapshot.toolPolicy.preapproved).toEqual([toolRef('web_search')]);

    const second = resolveTaskRoute(task(), {}, env);
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.snapshot).toMatchObject({
        configId: 'b',
        providerType: 'anthropic',
        model: 'm-b',
        fallbacks: [],
      });
    }
  });
});

describe('tool grants, policies and permission boundaries in routing', () => {
  test('web and network require grants, group flags, consent and private-network consent', () => {
    const config: RoutingConfig = {
      defaultRoute: {
        configId: 'openai',
        model: 'model-a',
        toolPolicy: policy({ web: true, network: true }),
      },
      purposes: {},
    };
    const state = makeState({
      config,
      routeGrants: new Map([['default', { web: true, network: true }]]),
    });
    const env = makeEnv(state);
    expect(resolveTaskRoute(task(), {}, env).ok).toBe(true);
    expect(resolveTaskRoute(task({ tools: { web: true, network: true } }), {}, env).ok).toBe(true);

    state.groups = allGroups({ web: false });
    expect(resolveTaskRoute(task(), {}, env)).toMatchObject({ ok: false, code: 'unauthorized' });
    state.groups = allGroups();
    state.consents = allowConsents({ web: false });
    expect(resolveTaskRoute(task(), {}, env)).toMatchObject({ ok: false, code: 'unauthorized' });
    state.consents = allowConsents();
    state.routeGrants = new Map([['default', { network: true }]]);
    expect(resolveTaskRoute(task(), {}, env)).toMatchObject({ ok: false, code: 'unauthorized' });

    state.routeGrants = new Map([['default', { web: true, network: true }]]);
    state.webConfig = { allowPrivateNetwork: true, search: null, secretPresent: false };
    state.consents = allowConsents({ privateNetwork: false });
    expect(resolveTaskRoute(task(), {}, env)).toMatchObject({ ok: false, code: 'unauthorized' });
    state.consents = allowConsents({ privateNetwork: true });
    expect(resolveTaskRoute(task(), {}, env).ok).toBe(true);
  });

  test('MCP sources require policy, grant, enabled server, allowed tools and catalog membership', () => {
    const config: RoutingConfig = {
      defaultRoute: {
        configId: 'openai',
        model: 'model-a',
        toolPolicy: policy({
          mcpServers: ['browser'],
          mcpTools: [{ server: 'browser', tool: 'search' }],
          preapproved: [mcpRef('browser', 'search')],
        }),
      },
      purposes: {},
    };
    const state = makeState({
      config,
      mcpServers: new Map([['browser', mcpServer('browser')]]),
      routeGrants: new Map([
        ['default', { mcpServers: { browser: { enabled: true, allowedTools: ['search'] } } }],
      ]),
    });
    const env = makeEnv(state);
    const result = resolveTaskRoute(task({ tools: { mcpServers: ['browser'] } }), {}, env);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.grants.mcpServers).toEqual({
        browser: { enabled: true, allowedTools: ['search'] },
      });
    }

    state.routeGrants = new Map([
      ['default', { mcpServers: { browser: { enabled: true, deniedTools: ['search'] } } }],
    ]);
    expect(resolveTaskRoute(task(), {}, env)).toMatchObject({ ok: false, code: 'unauthorized' });

    state.routeGrants = new Map([['default', { mcpServers: { browser: { enabled: true } } }]]);
    state.mcpServers.set('browser', mcpServer('browser', { filter: { deny: ['search'] } }));
    expect(resolveTaskRoute(task(), {}, env)).toMatchObject({ ok: false, code: 'unauthorized' });

    state.mcpServers.set('browser', mcpServer('browser', { tools: ['read'] }));
    expect(resolveTaskRoute(task(), {}, env)).toMatchObject({
      ok: false,
      code: 'no_compatible_provider',
    });

    state.mcpServers.delete('browser');
    expect(resolveTaskRoute(task(), {}, env)).toMatchObject({
      ok: false,
      code: 'no_compatible_provider',
    });

    state.mcpServers.set('browser', mcpServer('browser', { enabled: false }));
    expect(resolveTaskRoute(task(), {}, env)).toMatchObject({
      ok: false,
      code: 'no_compatible_provider',
    });

    state.mcpServers.set('browser', mcpServer('browser'));
    state.groups = allGroups({ mcp: false });
    expect(resolveTaskRoute(task(), {}, env)).toMatchObject({ ok: false, code: 'unauthorized' });
    state.groups = allGroups();
    expect(resolveTaskRoute(task({ tools: { mcpServers: ['other'] } }), {}, env)).toMatchObject({
      ok: false,
      code: 'unauthorized',
    });
  });

  test('core and plugin policies enforce existence, grants and task requirements', () => {
    const config: RoutingConfig = {
      defaultRoute: {
        configId: 'openai',
        model: 'model-a',
        toolPolicy: policy({
          coreTools: ['core-a'],
          pluginTools: ['tool-a'],
          preapproved: [toolRef('core-a'), toolRef('tool-a')],
        }),
      },
      purposes: {},
    };
    const state = makeState({
      config,
      coreToolNames: ['core-a', 'core-b'],
      pluginTools: new Map([['p1', ['tool-a', 'tool-b']]]),
      routeGrants: new Map([
        [
          'default',
          {
            coreTools: ['core-a'],
            pluginTools: { p1: { enabled: true, allowedTools: ['tool-a'] } },
          },
        ],
      ]),
    });
    const env = makeEnv(state);
    expect(
      resolveTaskRoute(task({ tools: { coreTools: ['core-a'], pluginTools: ['tool-a'] } }), {}, env)
        .ok,
    ).toBe(true);

    expect(resolveTaskRoute(task({ tools: { coreTools: ['core-b'] } }), {}, env)).toMatchObject({
      ok: false,
      code: 'unauthorized',
    });
    expect(resolveTaskRoute(task({ tools: { pluginTools: ['tool-b'] } }), {}, env)).toMatchObject({
      ok: false,
      code: 'unauthorized',
    });

    state.coreToolNames = ['core-a'];
    state.routeGrants = new Map([['default', { coreTools: ['core-a', 'core-b'] }]]);
    const unknownCoreConfig: RoutingConfig = {
      defaultRoute: {
        configId: 'openai',
        model: 'model-a',
        toolPolicy: policy({ coreTools: ['core-b'] }),
      },
      purposes: {},
    };
    state.config = unknownCoreConfig;
    expect(resolveTaskRoute(task(), {}, env)).toMatchObject({
      ok: false,
      code: 'no_compatible_provider',
    });

    state.groups = allGroups({ core: false });
    state.config = {
      defaultRoute: {
        configId: 'openai',
        model: 'model-a',
        toolPolicy: policy({ coreTools: ['core-a'] }),
      },
      purposes: {},
    };
    expect(resolveTaskRoute(task(), {}, env)).toMatchObject({ ok: false, code: 'unauthorized' });
  });

  test('harness tiers require grants, host consent and provider advertisement; harness MCP path works', () => {
    const harness = harnessProvider('harness');
    const modelProvider = provider('openai');
    const state = makeState({
      providers: new Map([
        ['harness', harness],
        ['openai', modelProvider],
      ]),
      config: {
        defaultRoute: {
          configId: 'harness',
          model: 'model-a',
          toolPolicy: policy({ harnessTier: 'workspace', coreTools: ['core-a'] }),
        },
        purposes: {},
      },
      groups: allGroups(),
      consents: allowConsents({ host: false }),
      coreToolNames: ['core-a'],
      routeGrants: new Map([['default', { harnessTier: 'workspace', coreTools: ['core-a'] }]]),
    });
    const env = makeEnv(state);
    const result = resolveTaskRoute(
      task({ tools: { harnessTier: 'workspace', coreTools: ['core-a'] } }),
      {},
      env,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.snapshot.toolPolicy.harnessTier).toBe('workspace');
    }

    state.providers.set(
      'harness',
      harnessProvider('harness', { capabilities: { coreMcpTools: false } }),
    );
    state.config = {
      defaultRoute: {
        configId: 'harness',
        model: 'model-a',
        toolPolicy: policy({ harnessTier: 'workspace', coreTools: ['core-a'] }),
      },
      purposes: {},
    };
    expect(resolveTaskRoute(task(), {}, env)).toMatchObject({
      ok: false,
      code: 'no_compatible_provider',
    });

    state.providers.set('harness', harnessProvider('harness'));
    state.config = {
      defaultRoute: {
        configId: 'openai',
        model: 'model-a',
        toolPolicy: policy({ harnessTier: 'workspace' }),
      },
      purposes: {},
    };
    state.routeGrants = new Map([['default', { harnessTier: 'workspace' }]]);
    expect(resolveTaskRoute(task(), {}, env)).toMatchObject({
      ok: false,
      code: 'no_compatible_provider',
    });

    state.config = {
      defaultRoute: {
        configId: 'harness',
        model: 'model-a',
        toolPolicy: policy({ harnessTier: 'workspace' }),
      },
      purposes: {},
    };
    expect(resolveTaskRoute(task({ tools: { harnessTier: 'host' } }), {}, env)).toMatchObject({
      ok: false,
      code: 'unauthorized',
    });

    state.routeGrants = new Map([['default', { harnessTier: 'host', hostConsent: true }]]);
    state.config = {
      defaultRoute: {
        configId: 'harness',
        model: 'model-a',
        toolPolicy: policy({ harnessTier: 'host' }),
      },
      purposes: {},
    };
    expect(resolveTaskRoute(task(), {}, env)).toMatchObject({ ok: false, code: 'unauthorized' });
    state.consents = allowConsents({ host: true });
    expect(resolveTaskRoute(task({ tools: { harnessTier: 'host' } }), {}, env).ok).toBe(true);
  });

  test('intersects route and task tool policies; tasks can only narrow', () => {
    const routePolicy = policy({
      web: true,
      coreTools: ['a', 'b'],
      mcpServers: ['browser'],
      mcpTools: [{ server: 'browser', tool: 'search' }],
      harnessTier: 'workspace',
      preapproved: [toolRef('web_search')],
      unmatched: 'ask',
      denyMessage: 'route deny',
    });
    const taskPolicy = policy({
      web: true,
      coreTools: ['a'],
      preapproved: [toolRef('web_search')],
      unmatched: 'deny',
      denyMessage: 'task deny',
    });
    const effective = intersectToolPolicies(routePolicy, taskPolicy);
    expect(effective.ok).toBe(true);
    if (effective.ok) {
      expect(effective.policy).toEqual({
        web: true,
        coreTools: ['a'],
        mcpServers: ['browser'],
        mcpTools: [{ server: 'browser', tool: 'search' }],
        harnessTier: 'workspace',
        preapproved: [toolRef('web_search')],
        unmatched: 'deny',
        denyMessage: 'task deny',
      });
    }
    expect(
      intersectToolPolicies(policy({ unmatched: 'deny' }), policy({ unmatched: 'ask' })),
    ).toMatchObject({ ok: false, code: 'unauthorized' });
    expect(
      intersectToolPolicies(
        policy({ preapproved: [toolRef('a')] }),
        policy({ preapproved: [toolRef('b')] }),
      ),
    ).toMatchObject({ ok: false, code: 'unauthorized' });
    expect(intersectToolPolicies(policy({ web: false }), policy({ web: true }))).toMatchObject({
      ok: false,
      code: 'unauthorized',
    });
    expect(
      intersectToolPolicies(policy({ coreTools: ['a'] }), policy({ coreTools: ['a', 'b'] })),
    ).toMatchObject({ ok: false, code: 'unauthorized' });
    expect(
      intersectToolPolicies(policy({ harnessTier: 'workspace' }), policy({ harnessTier: 'host' })),
    ).toMatchObject({ ok: false, code: 'unauthorized' });

    const routeResolvePolicy = policy({
      web: true,
      coreTools: ['a', 'b'],
      preapproved: [toolRef('web_search')],
      unmatched: 'ask',
      denyMessage: 'route deny',
    });
    const taskResolvePolicy = policy({
      web: true,
      coreTools: ['a'],
      preapproved: [toolRef('web_search')],
      unmatched: 'deny',
      denyMessage: 'task deny',
    });
    const state = makeState({
      groups: allGroups(),
      consents: allowConsents(),
      routeGrants: new Map([['default', { web: true, coreTools: ['a', 'b'] }]]),
      config: {
        defaultRoute: {
          configId: 'openai',
          model: 'model-a',
          toolPolicy: routeResolvePolicy,
        },
        purposes: {},
      },
    });
    const env = makeEnv(state);
    const resolved = resolveTaskRoute(task({ toolPolicy: taskResolvePolicy }), {}, env);
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.snapshot.toolPolicy).toEqual({
        web: true,
        coreTools: ['a'],
        preapproved: [toolRef('web_search')],
        unmatched: 'deny',
        denyMessage: 'task deny',
      });
    }
    const exceeding = resolveTaskRoute(
      task({ toolPolicy: policy({ web: true, coreTools: ['c'] }) }),
      {},
      env,
    );
    expect(exceeding).toMatchObject({ ok: false, code: 'unauthorized' });
    const narrowedWeb = resolveTaskRoute(
      task({ toolPolicy: policy({ preapproved: [toolRef('web_search')], web: false }) }),
      {},
      env,
    );
    expect(narrowedWeb.ok).toBe(true);
    if (narrowedWeb.ok) expect(narrowedWeb.snapshot.toolPolicy.web).toBeUndefined();

    state.config = {
      defaultRoute: {
        configId: 'openai',
        model: 'model-a',
        toolPolicy: policy({
          web: true,
          preapproved: [toolRef('web_search')],
          unmatched: 'deny',
        }),
      },
      purposes: {},
    };
    expect(
      resolveTaskRoute(
        task({
          toolPolicy: policy({
            preapproved: [toolRef('web_search')],
            unmatched: 'ask',
          }),
        }),
        {},
        env,
      ),
    ).toMatchObject({ ok: false, code: 'unauthorized' });
  });

  test('provider tool policy narrows grants and disabled tools fail required tasks', () => {
    const state = makeState({
      providers: new Map([
        [
          'openai',
          provider('openai', {
            tools: { enabled: true, disabledTools: ['web_search', 'core-a'] },
          }),
        ],
      ]),
      groups: allGroups(),
      consents: allowConsents(),
      coreToolNames: ['core-a', 'core-b'],
      routeGrants: new Map([['default', { web: true, coreTools: ['core-a', 'core-b'] }]]),
      config: {
        defaultRoute: {
          configId: 'openai',
          model: 'model-a',
          toolPolicy: policy({
            web: true,
            coreTools: ['core-a', 'core-b'],
            preapproved: [toolRef('web_search'), toolRef('web_read'), toolRef('core-b')],
          }),
        },
        purposes: {},
      },
    });
    const env = makeEnv(state);
    const narrowed = resolveTaskRoute(task(), {}, env);
    expect(narrowed.ok).toBe(true);
    if (narrowed.ok) {
      expect(narrowed.snapshot.toolPolicy.preapproved).toEqual([
        toolRef('web_read'),
        toolRef('core-b'),
      ]);
      expect(narrowed.snapshot.toolPolicy.coreTools).toEqual(['core-b']);
    }
    expect(resolveTaskRoute(task({ tools: { coreTools: ['core-a'] } }), {}, env)).toMatchObject({
      ok: false,
      code: 'no_compatible_provider',
    });

    state.providers.set(
      'openai',
      provider('openai', { tools: { enabled: false, disabledTools: [] } }),
    );
    expect(resolveTaskRoute(task(), {}, env)).toMatchObject({
      ok: false,
      code: 'no_compatible_provider',
    });

    state.providers.set(
      'openai',
      provider('openai', { tools: { enabled: true, disabledTools: ['web_search', 'web_read'] } }),
    );
    state.config = {
      defaultRoute: {
        configId: 'openai',
        model: 'model-a',
        toolPolicy: policy({ web: true }),
      },
      purposes: {},
    };
    expect(resolveTaskRoute(task(), {}, env)).toMatchObject({
      ok: false,
      code: 'no_compatible_provider',
    });
  });

  test('caller grants are enforced for routing and tool tasks', () => {
    const state = makeState({
      routeGrants: new Map([['default', { web: true }]]),
      config: {
        defaultRoute: {
          configId: 'openai',
          model: 'model-a',
          toolPolicy: policy({ web: true }),
        },
        purposes: {},
      },
    });
    const env = makeEnv(state);
    expect(resolveTaskRoute(task(), { callerGrants: [] }, env)).toMatchObject({
      ok: false,
      code: 'unauthorized',
    });
    expect(resolveTaskRoute(task(), { callerGrants: ['llm.generate'] }, env)).toMatchObject({
      ok: false,
      code: 'unauthorized',
    });
    expect(resolveTaskRoute(task(), { callerGrants: ['llm.generate', 'llm.tools'] }, env).ok).toBe(
      true,
    );

    state.config = { defaultRoute: { configId: 'openai', model: 'model-a' }, purposes: {} };
    state.routeGrants = new Map();
    expect(resolveTaskRoute(task(), { callerGrants: ['llm.generate'] }, env).ok).toBe(true);
    expect(
      resolveTaskRoute(task({ tools: { web: true } }), { callerGrants: ['llm.generate'] }, env),
    ).toMatchObject({ ok: false, code: 'unauthorized' });
  });

  test('RoutingService delegates validation and resolution against live dependencies', () => {
    const state = makeState();
    const service = new RoutingService(makeEnv(state));
    expect(service.validateRoutingConfig(state.config as RoutingConfig)).toEqual({ ok: true });
    const resolved = service.resolve(task());
    expect(resolved.ok).toBe(true);
    state.config = undefined;
    expect(service.resolve(task())).toMatchObject({ ok: false, code: 'provider_not_configured' });
  });
});
