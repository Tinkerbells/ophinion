import { describe, expect, test } from 'vitest';
import type {
  ProviderCapabilities,
  ProviderCatalog,
  ProviderConfig,
  ProviderConfigField,
  ProviderStatusInfo,
} from '@ophinion/protocol/llm/descriptor';
import {
  deriveProviderCapabilities,
  deserializeProviderConfig,
  isToolAllowedByProviderPolicy,
  narrowProviderToolPolicy,
  ProviderRegistry,
  ProviderRegistryError,
  serializeProviderConfig,
  validateProviderConfigFields,
  type ConfigValidationResult,
  type ProviderAdapter,
  type ProviderAdapterDeps,
  type ProviderTypeRegistration,
} from './registry.js';

const FIELDS: ProviderConfigField[] = [
  { key: 'endpoint', label: 'Endpoint', kind: 'text', required: true },
  { key: 'apiKey', label: 'API Key', kind: 'secret', required: true },
  {
    key: 'region',
    label: 'Region',
    kind: 'select',
    options: [
      { value: 'us', label: 'United States' },
      { value: 'eu', label: 'Europe' },
    ],
    defaultValue: 'us',
  },
  { key: 'timeoutMs', label: 'Timeout', kind: 'number', min: 100, max: 60_000 },
  { key: 'stream', label: 'Stream', kind: 'toggle', defaultValue: false },
  { key: 'command', label: 'Command', kind: 'command' },
  { key: 'model', label: 'Model', kind: 'text' },
  {
    key: 'extra',
    label: 'Extra',
    kind: 'text',
    required: true,
    visibleWhen: { field: 'stream', equals: true },
  },
];

const BASE_CAPABILITIES: ProviderCapabilities = {
  structuredOutput: true,
  streaming: true,
  vision: true,
  toolCalling: true,
  harnessTools: true,
  coreMcpTools: true,
  webTools: true,
  toolCategories: ['web', 'other'],
  permissionTiers: ['no_tools', 'workspace', 'host'],
  usageReporting: true,
  costReporting: true,
  modelDiscovery: true,
};

interface AdapterCalls {
  factories: number;
  status: number;
  catalog: number;
}

interface FakeAdapterState {
  capabilities?: ProviderCapabilities;
  status?: ProviderStatusInfo;
  statusError?: Error;
  catalog?: ProviderCatalog;
  catalogError?: Error;
  calls: AdapterCalls;
  lastDeps?: ProviderAdapterDeps;
  lastConfig?: ProviderConfig;
}

function createState(overrides: Partial<FakeAdapterState> = {}): FakeAdapterState {
  return { calls: { factories: 0, status: 0, catalog: 0 }, ...overrides };
}

function createRegistration(
  state: FakeAdapterState,
  options?: {
    type?: string;
    fields?: ProviderConfigField[];
    validateConfig?: (config: ProviderConfig) => ConfigValidationResult;
  },
): ProviderTypeRegistration {
  return {
    type: options?.type ?? 'test-provider',
    label: 'Test Provider',
    configFields: options?.fields ?? FIELDS,
    ...(options?.validateConfig ? { validateConfig: options.validateConfig } : {}),
    createAdapter: (config, deps) => {
      state.calls.factories += 1;
      state.lastDeps = deps;
      state.lastConfig = config;
      const adapter: ProviderAdapter = {
        capabilities: () => state.capabilities ?? BASE_CAPABILITIES,
        status: async () => {
          state.calls.status += 1;
          if (state.statusError) throw state.statusError;
          return state.status ?? { state: 'ready' };
        },
        listCatalog: async () => {
          state.calls.catalog += 1;
          if (state.catalogError) throw state.catalogError;
          return state.catalog ?? { models: [] };
        },
      };
      return adapter;
    },
  };
}

function makeConfig(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: 'cfg-1',
    type: 'test-provider',
    label: 'Test Config',
    enabled: true,
    settings: { endpoint: 'https://api.example.test', region: 'us', timeoutMs: 5_000 },
    tools: { enabled: true, disabledTools: [] },
    ...overrides,
  };
}

function setup(
  state: FakeAdapterState = createState(),
  options?: {
    maxRegistrations?: number;
    maxConfigs?: number;
    secretFields?: string[];
    redact?: (text: string) => string;
    consents?: (config: ProviderConfig) => { hostTools: boolean; network: boolean };
  },
) {
  const errors: { error: unknown; context: string }[] = [];
  const present = new Set(options?.secretFields ?? ['cfg-1:apiKey', 'cfg-2:apiKey']);
  const registry = new ProviderRegistry({
    maxRegistrations: options?.maxRegistrations,
    maxConfigs: options?.maxConfigs,
    now: () => new Date('2026-05-06T07:08:09.000Z'),
    reportError: (error, context) => {
      errors.push({ error, context });
    },
    secretPresence: (configId, field) => present.has(`${configId}:${field}`),
    redact: options?.redact,
    consents: options?.consents,
  });
  registry.register(createRegistration(state));
  return { registry, errors, present };
}

describe('ProviderRegistry registration', () => {
  test('exposes read-only metadata matching validation and rejects malformed field definitions', () => {
    const state = createState();
    const registry = new ProviderRegistry();
    const fields = [
      { ...FIELDS[0], internal: 'must-not-leak' },
      FIELDS[1],
      FIELDS[2],
      FIELDS[3],
      FIELDS[4],
      FIELDS[5],
      FIELDS[6],
      FIELDS[7],
    ] as ProviderConfigField[];
    registry.register(createRegistration(state, { fields }));
    const metadata = registry.listTypeMetadata();
    expect(metadata).toHaveLength(1);
    expect(metadata[0]).toEqual({
      type: 'test-provider',
      label: 'Test Provider',
      configFields: FIELDS,
    });
    expect(metadata[0]?.configFields).toEqual(registry.getType('test-provider')?.configFields);
    expect(JSON.stringify(metadata)).not.toContain('must-not-leak');
    expect(JSON.stringify(metadata)).not.toContain('createAdapter');
    const selectField = metadata[0]?.configFields.find((field) => field.kind === 'select');
    expect(selectField).toEqual(
      expect.objectContaining({
        key: 'region',
        defaultValue: 'us',
        options: [
          { value: 'us', label: 'United States' },
          { value: 'eu', label: 'Europe' },
        ],
      }),
    );
    const invalidSelect = registry.validateConfig(
      makeConfig({ settings: { endpoint: 'x', region: 'mars' } }),
    );
    expect(invalidSelect.issues).toContainEqual(
      expect.objectContaining({ field: 'settings.region', code: 'invalid_option' }),
    );
    const requiredIssueRegistry = new ProviderRegistry();
    expect(() =>
      requiredIssueRegistry.register({
        ...createRegistration(createState(), { type: 'bad-required' }),
        configFields: [
          { ...FIELDS[0], required: 'yes' as unknown as boolean } as ProviderConfigField,
        ],
      }),
    ).toThrowError(expect.objectContaining({ code: 'invalid_request' }));
    expect(() =>
      requiredIssueRegistry.register({
        ...createRegistration(createState(), { type: 'bad-visibility' }),
        configFields: [
          {
            ...FIELDS[0],
            visibleWhen: { field: 'stream', equals: 'x'.repeat(4097) },
          } as ProviderConfigField,
        ],
      }),
    ).toThrowError(expect.objectContaining({ code: 'invalid_request' }));
    expect(() =>
      requiredIssueRegistry.register({
        ...createRegistration(createState(), { type: 'blank-visibility' }),
        configFields: [
          {
            ...FIELDS[0],
            visibleWhen: { field: '   ', equals: true },
          } as ProviderConfigField,
        ],
      }),
    ).toThrowError(expect.objectContaining({ code: 'invalid_request' }));
    expect(() =>
      requiredIssueRegistry.register({
        ...createRegistration(createState(), { type: 'empty-option' }),
        configFields: [
          {
            ...FIELDS[2],
            options: [{ value: '', label: 'Empty' }],
          } as ProviderConfigField,
        ],
      }),
    ).toThrowError(expect.objectContaining({ code: 'invalid_request' }));
  });

  test('registers a test provider, rejects duplicate types and bounds registrations', () => {
    const state = createState();
    const { registry } = setup(state);
    expect(registry.hasType('test-provider')).toBe(true);
    expect(registry.getType('test-provider')?.label).toBe('Test Provider');
    expect(registry.listTypes()).toHaveLength(1);

    expect(() => registry.register(createRegistration(state))).toThrowError(
      expect.objectContaining({ code: 'conflict' }),
    );

    const bounded = new ProviderRegistry({ maxRegistrations: 1 });
    bounded.register(createRegistration(state, { type: 'one' }));
    expect(() => bounded.register(createRegistration(state, { type: 'two' }))).toThrowError(
      expect.objectContaining({ code: 'too_large' }),
    );
  });

  test('rejects malformed provider type definitions', () => {
    const state = createState();
    const registry = new ProviderRegistry();
    const cases: ProviderTypeRegistration[] = [
      createRegistration(state, { type: 'Not Valid' }),
      { ...createRegistration(state), label: '' },
      {
        ...createRegistration(state),
        configFields: [
          { key: 'a', label: 'A', kind: 'text' },
          { key: 'a', label: 'A2', kind: 'text' },
        ],
      },
      {
        ...createRegistration(state),
        configFields: [{ key: 'a', label: 'A', kind: 'select', options: [] }],
      },
      {
        ...createRegistration(state),
        configFields: [{ key: 'a', label: 'A', kind: 'number', min: 10, max: 1 }],
      },
      {
        ...createRegistration(state),
        configFields: [{ key: 'a', label: 'A', kind: 'number', step: 0 }],
      },
      {
        ...createRegistration(state),
        configFields: [
          {
            key: 'a',
            label: 'A',
            kind: 'select',
            options: [{ value: 'x', label: 'X' }],
            defaultValue: 'y',
          },
        ],
      },
      {
        ...createRegistration(state),
        createAdapter: undefined as unknown as ProviderTypeRegistration['createAdapter'],
      },
    ];
    for (const registration of cases) {
      expect(() => registry.register(registration)).toThrowError(ProviderRegistryError);
    }
  });
});

describe('ProviderConfig validation', () => {
  test('validates required fields, secret presence and declarative field kinds', () => {
    const { registry } = setup();
    expect(registry.validateConfig(makeConfig()).valid).toBe(true);

    const missingEndpoint = makeConfig({ settings: {} });
    const missingResult = registry.validateConfig(missingEndpoint);
    expect(missingResult.valid).toBe(false);
    expect(missingResult.issues).toEqual([
      expect.objectContaining({ field: 'settings.endpoint', code: 'required' }),
    ]);

    const withoutSecret = new ProviderRegistry({
      secretPresence: () => false,
    });
    withoutSecret.register(createRegistration(createState()));
    const secretIssue = withoutSecret.validateConfig(makeConfig());
    expect(secretIssue.issues).toContainEqual(
      expect.objectContaining({ field: 'settings.apiKey', code: 'required' }),
    );

    const disabledNoSecret = makeConfig({ enabled: false, settings: { endpoint: 'x' } });
    expect(withoutSecret.validateConfig(disabledNoSecret).valid).toBe(true);

    const badValues: { settings: Record<string, string | number | boolean>; code: string }[] = [
      { settings: { endpoint: 42 }, code: 'invalid_type' },
      { settings: { endpoint: 'x', region: 'mars' }, code: 'invalid_option' },
      { settings: { endpoint: 'x', timeoutMs: 50 }, code: 'out_of_range' },
      { settings: { endpoint: 'x', timeoutMs: 'fast' }, code: 'invalid_type' },
      { settings: { endpoint: 'x', stream: 'yes' }, code: 'invalid_type' },
      { settings: { endpoint: 'x'.repeat(4097) }, code: 'too_long' },
      { settings: { endpoint: 'x', unknown: true }, code: 'unknown_field' },
      { settings: { endpoint: 'x', apiKey: 'leaked' }, code: 'secret_in_settings' },
      { settings: { endpoint: 'x', command: '   ' }, code: 'malformed_command' },
      { settings: { endpoint: 'x', command: 'node\nrm' }, code: 'malformed_command' },
      { settings: { endpoint: 'x', stream: true }, code: 'required' },
    ];
    for (const bad of badValues) {
      const result = registry.validateConfig(makeConfig({ settings: bad.settings }));
      expect(result.valid).toBe(false);
      expect(result.issues.some((issue) => issue.code === bad.code)).toBe(true);
    }

    const visibleFieldMissing = registry.validateConfig(
      makeConfig({ settings: { endpoint: 'x', stream: true } }),
    );
    expect(visibleFieldMissing.issues).toContainEqual(
      expect.objectContaining({ field: 'settings.extra', code: 'required' }),
    );
    expect(
      registry.validateConfig(
        makeConfig({ settings: { endpoint: 'x', stream: true, extra: 'present' } }),
      ).valid,
    ).toBe(true);
  });

  test('validates shape, unregistered types and custom validators', () => {
    const { registry } = setup();
    const unregistered = registry.validateConfig(makeConfig({ type: 'unknown-provider' }));
    expect(unregistered.issues).toContainEqual(
      expect.objectContaining({ field: 'type', code: 'not_registered' }),
    );

    const shapeIssues = registry.validateConfig(
      makeConfig({
        id: '',
        type: 'Bad Type',
        label: '   ',
        tools: { enabled: true, disabledTools: ['dup', 'dup'] },
      }),
    );
    expect(shapeIssues.valid).toBe(false);
    expect(shapeIssues.issues.map((issue) => issue.field)).toEqual(
      expect.arrayContaining(['id', 'type', 'label', 'tools.disabledTools[1]']),
    );

    const extraField = makeConfig() as unknown as Record<string, unknown>;
    extraField.apiKey = 'secret';
    expect(registry.validateConfig(extraField as unknown as ProviderConfig).issues).toContainEqual(
      expect.objectContaining({ field: 'apiKey', code: 'unknown_field' }),
    );

    const customRegistry = new ProviderRegistry({
      secretPresence: () => true,
      reportError: () => undefined,
    });
    const state = createState();
    customRegistry.register(
      createRegistration(state, {
        validateConfig: (config) => {
          if (String(config.settings.endpoint).includes('bad')) {
            return {
              valid: false,
              issues: [{ field: 'endpoint', code: 'custom', message: 'Endpoint is not allowed' }],
            };
          }
          return { valid: true, issues: [] };
        },
      }),
    );
    expect(customRegistry.validateConfig(makeConfig()).valid).toBe(true);
    const customResult = customRegistry.validateConfig(
      makeConfig({ settings: { endpoint: 'https://bad.example.test' } }),
    );
    expect(customResult.issues).toContainEqual(
      expect.objectContaining({ field: 'endpoint', code: 'custom' }),
    );
  });

  test('validates fields directly via the exported validator', () => {
    const result = validateProviderConfigFields(
      makeConfig({ settings: { endpoint: 7 } }),
      [{ key: 'endpoint', label: 'Endpoint', kind: 'text', required: true }],
      { secretPresence: () => false },
    );
    expect(result.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: 'settings.endpoint' })]),
    );
  });
});

describe('ProviderRegistry configurations', () => {
  test('supports multiple configs per type, enable/disable and removal', () => {
    const { registry } = setup();
    const saved = registry.upsertConfig(makeConfig());
    expect(saved.updatedAt).toBe('2026-05-06T07:08:09.000Z');
    registry.upsertConfig(makeConfig({ id: 'cfg-2', label: 'Second' }));
    expect(registry.listConfigsByType('test-provider')).toHaveLength(2);

    const disabled = registry.setConfigEnabled('cfg-1', false);
    expect(disabled.enabled).toBe(false);
    expect(registry.getConfig('cfg-2')?.enabled).toBe(true);

    registry.removeConfig('cfg-1');
    expect(registry.getConfig('cfg-1')).toBeNull();
    expect(() => registry.removeConfig('cfg-1')).toThrowError(
      expect.objectContaining({ code: 'not_found' }),
    );
    expect(() => registry.setConfigEnabled('missing', true)).toThrowError(
      expect.objectContaining({ code: 'not_found' }),
    );
    expect(() =>
      registry.setProviderToolPolicy('missing', { enabled: false, disabledTools: [] }),
    ).toThrowError(expect.objectContaining({ code: 'not_found' }));
  });

  test('rejects invalid configs, enforces config caps and required secrets when enabling', () => {
    const { registry } = setup();
    expect(() => registry.upsertConfig(makeConfig({ settings: {} }))).toThrowError(
      expect.objectContaining({ code: 'provider_config_invalid' }),
    );

    const bounded = new ProviderRegistry({
      maxConfigs: 1,
      secretPresence: () => true,
    });
    bounded.register(createRegistration(createState()));
    bounded.upsertConfig(makeConfig());
    expect(() => bounded.upsertConfig(makeConfig({ id: 'cfg-2' }))).toThrowError(
      expect.objectContaining({ code: 'too_large' }),
    );
    bounded.upsertConfig(makeConfig({ label: 'Updated' }));
    expect(bounded.getConfig('cfg-1')?.label).toBe('Updated');

    const noSecret = new ProviderRegistry({ secretPresence: () => false });
    noSecret.register(createRegistration(createState()));
    const draft = noSecret.upsertConfig(
      makeConfig({ enabled: false, settings: { endpoint: 'x' } }),
    );
    expect(draft.enabled).toBe(false);
    expect(() => noSecret.setConfigEnabled('cfg-1', true)).toThrowError(
      expect.objectContaining({ code: 'provider_config_invalid' }),
    );
  });

  test('applies provider tool policy narrowing without widening', () => {
    const { registry } = setup();
    registry.upsertConfig(makeConfig());
    expect(
      registry.narrowToolsForProvider('cfg-1', ['web_search', 'web_read', 'web_search']),
    ).toEqual(['web_search', 'web_read']);
    registry.setProviderToolPolicy('cfg-1', { enabled: true, disabledTools: ['web_read'] });
    expect(registry.narrowToolsForProvider('cfg-1', ['web_search', 'web_read'])).toEqual([
      'web_search',
    ]);
    registry.setProviderToolPolicy('cfg-1', { enabled: false, disabledTools: [] });
    expect(registry.narrowToolsForProvider('cfg-1', ['web_search'])).toEqual([]);
    expect(() =>
      registry.setProviderToolPolicy('cfg-1', {
        enabled: true,
        disabledTools: ['dup', 'dup'],
      }),
    ).toThrowError(expect.objectContaining({ code: 'invalid_request' }));

    const policy = { enabled: true, disabledTools: ['blocked'] };
    expect(isToolAllowedByProviderPolicy(policy, 'allowed')).toBe(true);
    expect(isToolAllowedByProviderPolicy(policy, 'blocked')).toBe(false);
    expect(narrowProviderToolPolicy(policy, ['blocked', 'allowed', 'allowed'])).toEqual([
      'allowed',
    ]);
    expect(
      narrowProviderToolPolicy(
        policy,
        Array.from({ length: 300 }, (_, index) => `tool-${index}`),
      ),
    ).toHaveLength(256);
  });

  test('serializes and deserializes configs deterministically without secret fields', () => {
    const config = makeConfig({
      settings: { stream: false, endpoint: 'https://api.example.test', region: 'us' },
      tools: { enabled: true, disabledTools: ['zeta', 'alpha'] },
    });
    const serialized = serializeProviderConfig(config);
    expect(serialized).toBe(
      JSON.stringify({
        id: 'cfg-1',
        type: 'test-provider',
        label: 'Test Config',
        enabled: true,
        settings: { endpoint: 'https://api.example.test', region: 'us', stream: false },
        tools: { enabled: true, disabledTools: ['alpha', 'zeta'] },
      }),
    );
    expect(deserializeProviderConfig(serialized)).toEqual({
      ...config,
      tools: { enabled: true, disabledTools: ['alpha', 'zeta'] },
    });
    expect(() => deserializeProviderConfig('{')).toThrowError(
      expect.objectContaining({ code: 'provider_config_invalid' }),
    );
    expect(() =>
      serializeProviderConfig({ ...config, secret: 'value' } as unknown as ProviderConfig),
    ).toThrowError(expect.objectContaining({ code: 'provider_config_invalid' }));

    const { registry } = setup();
    registry.upsertConfig(config);
    expect(registry.serializeConfig(config)).toBe(serialized);
  });
});

describe('Provider capability derivation', () => {
  test('derives capabilities from catalog models and provider tool policy', () => {
    const base: ProviderCapabilities = {
      ...BASE_CAPABILITIES,
      toolCategories: ['other', 'web', 'web', 'bogus'] as ProviderCapabilities['toolCategories'],
      permissionTiers: ['host', 'no_tools', 'host'] as ProviderCapabilities['permissionTiers'],
    };
    const derived = deriveProviderCapabilities(base);
    expect(derived.toolCategories).toEqual(['web', 'other']);
    expect(derived.permissionTiers).toEqual(['no_tools', 'host']);
    expect(derived.toolCalling).toBe(true);

    const catalog: ProviderCatalog = {
      models: [
        {
          id: 'model-a',
          label: 'Model A',
          supportsTools: false,
          supportsStructuredOutput: false,
          supportsVision: false,
        },
      ],
    };
    const catalogDerived = deriveProviderCapabilities(base, undefined, catalog);
    expect(catalogDerived.toolCalling).toBe(false);
    expect(catalogDerived.structuredOutput).toBe(false);
    expect(catalogDerived.vision).toBe(false);

    const disabledTools = deriveProviderCapabilities(
      base,
      makeConfig({ tools: { enabled: false, disabledTools: [] } }),
    );
    expect(disabledTools.toolCalling).toBe(false);
    expect(disabledTools.harnessTools).toBe(false);
    expect(disabledTools.coreMcpTools).toBe(false);
    expect(disabledTools.webTools).toBe(false);
    expect(disabledTools.toolCategories).toEqual([]);
    expect(disabledTools.structuredOutput).toBe(true);

    const reasoning = deriveProviderCapabilities({
      ...base,
      streaming: true,
      reasoningStream: true,
    });
    expect(reasoning.reasoningStream).toBe(true);
    expect(
      deriveProviderCapabilities({ ...base, streaming: true, reasoningStream: false }),
    ).not.toHaveProperty('reasoningStream');
    expect(
      deriveProviderCapabilities({ ...base, streaming: false, reasoningStream: true }),
    ).not.toHaveProperty('reasoningStream');
  });

  test('ordinary MCP capability does not imply isolated tools and provider denial masks a probe', () => {
    expect(deriveProviderCapabilities(BASE_CAPABILITIES).isolatedMcpTools).toBeUndefined();
    const verified = { ...BASE_CAPABILITIES, isolatedMcpTools: true };
    expect(deriveProviderCapabilities(verified).isolatedMcpTools).toBe(true);
    expect(
      deriveProviderCapabilities(
        verified,
        makeConfig({ tools: { enabled: false, disabledTools: [] } }),
      ).isolatedMcpTools,
    ).toBeUndefined();
  });

  test('registry capabilities use adapter output, cached catalog and config policy', async () => {
    const state = createState();
    const { registry } = setup(state);
    registry.upsertConfig(makeConfig());
    expect(registry.getCapabilities('cfg-1').toolCalling).toBe(true);

    state.catalog = {
      models: [{ id: 'no-tools', label: 'No Tools', supportsTools: false }],
    };
    await registry.refreshCatalog('cfg-1');
    expect(registry.getCapabilities('cfg-1').toolCalling).toBe(false);

    registry.setProviderToolPolicy('cfg-1', { enabled: false, disabledTools: [] });
    const narrowed = registry.getCapabilities('cfg-1');
    expect(narrowed.toolCalling).toBe(false);
    expect(narrowed.harnessTools).toBe(false);
    expect(narrowed.coreMcpTools).toBe(false);
    expect(narrowed.webTools).toBe(false);
  });
});

describe('Provider status and catalog hooks', () => {
  test('reports disabled status without calling the adapter and exposes ready status', async () => {
    const state = createState({ status: { state: 'ready', diagnostic: 'ok' } });
    const { registry } = setup(state);
    registry.upsertConfig(makeConfig({ id: 'cfg-1', enabled: false }));
    expect(await registry.getStatus('cfg-1')).toEqual({ state: 'disabled' });
    expect(state.calls.factories).toBe(0);
    expect(state.calls.status).toBe(0);

    registry.upsertConfig(makeConfig({ id: 'cfg-1', enabled: true }));
    expect(await registry.getStatus('cfg-1')).toEqual({ state: 'ready', diagnostic: 'ok' });
    expect(state.calls.factories).toBe(1);
    expect(state.calls.status).toBe(1);
    expect(state.lastDeps?.now()).toEqual(new Date('2026-05-06T07:08:09.000Z'));
    expect(typeof state.lastDeps?.reportError).toBe('function');
  });

  test('maps adapter status failures and invalid status values to bounded unreachable diagnostics', async () => {
    const state = createState({ statusError: new Error('connection refused: sk-secret') });
    const { registry, errors } = setup(state, {
      redact: (text) => text.replaceAll('sk-secret', '[REDACTED]'),
    });
    registry.upsertConfig(makeConfig());
    const status = await registry.getStatus('cfg-1');
    expect(status).toEqual({
      state: 'unreachable',
      diagnostic: 'connection refused: [REDACTED]',
    });
    expect(errors[0]?.context).toBe('provider:cfg-1:status');

    state.statusError = undefined;
    state.status = { state: 'bogus' as ProviderStatusInfo['state'] };
    const invalid = await registry.getStatus('cfg-1');
    expect(invalid.state).toBe('unreachable');
    expect(errors.some((entry) => entry.context === 'provider:status:invalid')).toBe(true);

    state.status = { state: 'ready', diagnostic: 'x'.repeat(2000) };
    const truncated = await registry.getStatus('cfg-1');
    expect(truncated.diagnostic).toHaveLength(512);
  });

  test('caches adapter instances per config and recreates them after config changes', async () => {
    const state = createState();
    const { registry } = setup(state);
    registry.upsertConfig(makeConfig());
    await registry.getStatus('cfg-1');
    await registry.getStatus('cfg-1');
    expect(state.calls.factories).toBe(1);
    expect(state.calls.status).toBe(2);

    registry.upsertConfig(makeConfig({ label: 'Renamed' }));
    await registry.getStatus('cfg-1');
    expect(state.calls.factories).toBe(2);

    if (state.lastConfig) state.lastConfig.label = 'Mutated externally';
    expect(registry.getConfig('cfg-1')?.label).toBe('Renamed');
  });

  test('refreshes catalogs, preserves stale catalogs on failure and bounds model counts', async () => {
    const state = createState({
      catalog: {
        models: [{ id: 'model-a', label: 'Model A', supportsTools: true }],
      },
    });
    const { registry, errors } = setup(state);
    registry.upsertConfig(makeConfig());

    const refreshed = await registry.refreshCatalog('cfg-1');
    expect(refreshed).toEqual({
      models: [{ id: 'model-a', label: 'Model A', supportsTools: true }],
      fetchedAt: '2026-05-06T07:08:09.000Z',
      stale: false,
    });
    expect(registry.getCatalog('cfg-1')).toEqual(refreshed);

    state.catalogError = new Error('catalog offline');
    const stale = await registry.refreshCatalog('cfg-1');
    expect(stale).toEqual({ ...refreshed, stale: true });
    expect(errors[0]?.context).toBe('provider:cfg-1:catalog');

    state.catalogError = undefined;
    state.catalog = {
      models: [{ id: 'bad', label: '', supportsTools: true }],
    };
    const malformed = await registry.refreshCatalog('cfg-1');
    expect(malformed.stale).toBe(true);
    expect(malformed.models).toHaveLength(1);

    state.catalogError = undefined;
    state.catalog = {
      models: Array.from({ length: 1005 }, (_, index) => ({
        id: `model-${index}`,
        label: `Model ${index}`,
        supportsTools: false,
      })),
    };
    const bounded = await registry.refreshCatalog('cfg-1');
    expect(bounded.stale).toBe(false);
    expect(bounded.models).toHaveLength(1000);

    const emptyRegistry = setup(createState({ catalogError: new Error('never fetched') }));
    emptyRegistry.registry.upsertConfig(makeConfig());
    expect(await emptyRegistry.registry.refreshCatalog('cfg-1')).toEqual({
      models: [],
      stale: true,
    });
  });

  test('merges discovered, manual and default models, excludes hidden ids and keeps the default available', async () => {
    const state = createState({
      catalog: {
        models: [
          { id: 'default-model', label: 'Default', supportsTools: true },
          { id: 'model-b', label: 'Model B', supportsTools: true },
          { id: 'model-hidden', label: 'Hidden', supportsTools: true },
          { id: 'model-a', label: 'Model A', supportsTools: false },
        ],
      },
    });
    const { registry } = setup(state);
    const curation = {
      manual: [
        {
          id: 'manual-1',
          label: 'Manual 1',
          contextWindow: 8192,
          supportsTools: false,
          pricing: { inputPerMillion: 1.5 },
        },
        { id: 'model-a', label: 'Duplicate Manual' },
      ],
      hidden: ['model-hidden'],
    };
    const config = makeConfig({
      settings: { endpoint: 'https://api.example.test', model: 'default-model' },
      models: curation,
    });
    registry.upsertConfig(config);
    const catalog = await registry.refreshCatalog('cfg-1');
    expect(catalog.models.map((model) => model.id)).toEqual([
      'default-model',
      'model-b',
      'model-a',
      'manual-1',
    ]);
    expect(catalog.models.find((model) => model.id === 'manual-1')).toEqual({
      id: 'manual-1',
      label: 'Manual 1',
      supportsTools: false,
      contextWindow: 8192,
      pricing: { inputPerMillion: 1.5 },
    });

    registry.upsertConfig({
      ...config,
      models: { manual: curation.manual, hidden: ['model-hidden', 'model-b'] },
    });
    expect(registry.getCatalog('cfg-1').models.map((model) => model.id)).toEqual([
      'default-model',
      'model-a',
      'manual-1',
    ]);
    expect(state.calls.catalog).toBe(1);
    registry.upsertConfig({
      ...config,
      models: { manual: curation.manual, hidden: ['model-hidden'] },
    });
    expect(registry.getCatalog('cfg-1').models.map((model) => model.id)).toContain('model-b');

    expect(() =>
      registry.upsertConfig({
        ...config,
        models: { manual: [], hidden: ['default-model'] },
      }),
    ).toThrowError(expect.objectContaining({ code: 'provider_config_invalid' }));
    expect(registry.getCatalog('cfg-1').models.map((model) => model.id)).toContain('model-b');
    for (const models of [
      { manual: [{ id: '   ' }], hidden: [] },
      { manual: [{ id: 'dup' }, { id: 'dup' }], hidden: [] },
      { manual: [{ id: 'bad', contextWindow: 0 }], hidden: [] },
      { manual: [{ id: 'bad', thinkingOptions: ['x'.repeat(200)] }], hidden: [] },
      { manual: [{ id: 'bad', unknown: true }], hidden: [] },
      { manual: [], hidden: [''] },
      { manual: [], hidden: ['model-hidden', 'model-hidden'] },
    ]) {
      expect(() =>
        registry.upsertConfig({ ...config, models: models as unknown as typeof curation }),
      ).toThrowError(expect.objectContaining({ code: 'provider_config_invalid' }));
    }
    expect(registry.getCatalog('cfg-1').models.map((model) => model.id)).toContain('model-b');
  });

  test('builds config snapshots with status, capabilities, catalog and secret presence', async () => {
    const state = createState({
      status: { state: 'ready', diagnostic: 'healthy' },
      catalog: { models: [{ id: 'model-a', label: 'Model A', supportsTools: true }] },
    });
    const { registry } = setup(state, {
      consents: () => ({ hostTools: true, network: false }),
    });
    registry.upsertConfig(makeConfig());
    const snapshot = await registry.getSnapshot('cfg-1', { refreshCatalog: true });
    expect(snapshot.id).toBe('cfg-1');
    expect(snapshot.status).toEqual({ state: 'ready', diagnostic: 'healthy' });
    expect(snapshot.diagnostic).toBe('healthy');
    expect(snapshot.secretPresence).toEqual({ apiKey: true });
    expect(snapshot.capabilities.toolCalling).toBe(true);
    expect(snapshot.catalog.models).toHaveLength(1);
    expect(snapshot.consents).toEqual({ hostTools: true, network: false });
  });
});
