// Built-in provider type registrations (HTTP model APIs and headless CLI/ACP harnesses).

import type {
  CatalogModel,
  ProviderCapabilities,
  ProviderCatalog,
  ProviderConfig,
  ProviderConfigField,
  ProviderConfigValue,
  ProviderStatusInfo,
} from '@ophinion/protocol/llm';
import {
  ProviderRegistry,
  type ProviderRegistryOptions,
  type ProviderTypeRegistration,
} from '../registry.js';
import type { ErrorReporter } from '../secrets.js';
import type { HarnessAdapter, HarnessProbeDeps, HarnessProbeResult } from './harness-process.js';
import { createClaudeCodeAdapter } from './claude-code.js';
import { createCodexAdapter } from './codex.js';
import { createOmpAdapter } from './omp.js';
import { createPiAdapter } from './pi.js';
import { createAcpAdapter } from './acp.js';
import { createAnthropicAdapter } from './anthropic.js';
import { createOllamaAdapter } from './ollama.js';
import { createOpenAiCompatibleAdapter } from './openai-compatible.js';
import {
  providerError,
  type FetchLike,
  type ProviderAdapter as RuntimeProviderAdapter,
  type ProviderRuntimeDeps,
} from './types.js';

export interface BuiltinProviderDeps {
  fetch?: FetchLike;
  clock?: () => number;
  resolveSecret?: (
    configId: string,
    field: string,
  ) => string | undefined | Promise<string | undefined>;
  reportError?: ErrorReporter;
  /** Injected process seam for fake harness probes in tests. */
  harnessProbeDeps?: HarnessProbeDeps;
}

const textField = (
  key: string,
  label: string,
  placeholder?: string,
): Extract<ProviderConfigField, { kind: 'text' }> => ({
  kind: 'text',
  key,
  label,
  ...(placeholder !== undefined ? { placeholder } : {}),
});

const commandField = (
  key: string,
  label: string,
  placeholder?: string,
): Extract<ProviderConfigField, { kind: 'command' }> => ({
  kind: 'command',
  key,
  label,
  ...(placeholder !== undefined ? { placeholder } : {}),
});

const secretField = (key: string, label: string): ProviderConfigField => ({
  kind: 'secret',
  key,
  label,
});

const numberField = (
  key: string,
  label: string,
  min: number,
  max: number,
  defaultValue: number,
): ProviderConfigField => ({
  kind: 'number',
  key,
  label,
  min,
  max,
  defaultValue,
});

const toggleField = (key: string, label: string, defaultValue = false): ProviderConfigField => ({
  kind: 'toggle',
  key,
  label,
  defaultValue,
});

const selectField = (
  key: string,
  label: string,
  options: readonly { value: string; label: string }[],
  defaultValue: string,
): ProviderConfigField => ({
  kind: 'select',
  key,
  label,
  options: options.map((option) => ({ ...option })),
  defaultValue,
});

function readSetting(config: ProviderConfig, key: string): ProviderConfigValue | undefined {
  return Object.hasOwn(config.settings, key) ? config.settings[key] : undefined;
}

function readString(config: ProviderConfig, key: string): string | undefined {
  const value = readSetting(config, key);
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function readNumber(config: ProviderConfig, key: string): number | undefined {
  const value = readSetting(config, key);
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readBoolean(config: ProviderConfig, key: string): boolean {
  return readSetting(config, key) === true;
}

function defaultFetch(): FetchLike {
  return (url, init) =>
    fetch(url, {
      method: init.method,
      headers: init.headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
      ...(init.signal !== undefined ? { signal: init.signal } : {}),
    }) as unknown as ReturnType<FetchLike>;
}

function runtimeDeps(deps: BuiltinProviderDeps): ProviderRuntimeDeps {
  const clock = deps.clock ?? Date.now;
  return {
    fetch: deps.fetch ?? defaultFetch(),
    clock: { now: () => new Date(clock()) },
    ...(deps.resolveSecret
      ? {
          resolveSecret: async (target: ProviderConfig, field: string) => {
            const value = await deps.resolveSecret?.(target.id, field);
            return value && value.trim().length > 0 ? value : undefined;
          },
        }
      : {}),
  };
}

function httpRegistration(options: {
  type: string;
  label: string;
  fields: readonly ProviderConfigField[];
  createAdapter: (deps: ProviderRuntimeDeps) => RuntimeProviderAdapter;
  deps: BuiltinProviderDeps;
}): ProviderTypeRegistration {
  return {
    type: options.type,
    label: options.label,
    configFields: options.fields,
    createAdapter: () => {
      const adapter = options.createAdapter(runtimeDeps(options.deps));
      return {
        capabilities: (current) => adapter.capabilities(current),
        status: (current) => adapter.status(current),
        listCatalog: (current) => adapter.listCatalog(current),
      };
    },
  };
}

function httpFields(reasoningStreamDefault: boolean): readonly ProviderConfigField[] {
  return [
    { ...textField('baseUrl', 'Base URL', 'https://api.example.com/v1'), required: true },
    secretField('apiKey', 'API key'),
    textField('model', 'Default model'),
    numberField('timeoutMs', 'Request timeout (ms)', 1000, 300_000, 30_000),
    toggleField('supportsStreaming', 'Stream assistant replies', true),
    toggleField('supportsReasoningStream', 'Stream displayable reasoning', reasoningStreamDefault),
  ];
}

const HARNESS_FIELDS: readonly ProviderConfigField[] = [
  { ...commandField('command', 'Executable', 'omp'), required: true, defaultValue: 'omp' },
  textField('model', 'Default model'),
  numberField('timeoutMs', 'Task timeout (ms)', 1000, 3_600_000, 300_000),
  toggleField('hostConsent', 'Allow host permission tier'),
];

function harnessFields(modeDefault?: 'headless' | 'rpc'): readonly ProviderConfigField[] {
  if (modeDefault === undefined) return HARNESS_FIELDS;
  return [
    ...HARNESS_FIELDS,
    selectField(
      'mode',
      'Run mode',
      [
        { value: 'headless', label: 'Headless' },
        { value: 'rpc', label: 'RPC' },
      ],
      modeDefault,
    ),
  ];
}

function harnessConfig(config: ProviderConfig): {
  command?: string;
  model?: string;
  timeoutMs?: number;
  killGraceMs?: number;
  hostConsent?: boolean;
  settings: Record<string, ProviderConfigValue>;
} {
  const command = readString(config, 'command');
  const model = readString(config, 'model');
  const timeoutMs = readNumber(config, 'timeoutMs');
  const killGraceMs = readNumber(config, 'killGraceMs');
  return {
    settings: config.settings,
    hostConsent: readBoolean(config, 'hostConsent'),
    ...(command !== undefined ? { command } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(killGraceMs !== undefined ? { killGraceMs } : {}),
  };
}

interface ProbeCacheEntry {
  fingerprint: string;
  capabilities: ProviderCapabilities;
  status: ProviderStatusInfo;
  models?: CatalogModel[];
}

function cloneCatalogModel(model: CatalogModel): CatalogModel {
  return {
    id: model.id,
    label: model.label,
    supportsTools: model.supportsTools,
    ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
    ...(model.maxOutputTokens !== undefined ? { maxOutputTokens: model.maxOutputTokens } : {}),
    ...(model.supportsStructuredOutput !== undefined
      ? { supportsStructuredOutput: model.supportsStructuredOutput }
      : {}),
    ...(model.supportsVision !== undefined ? { supportsVision: model.supportsVision } : {}),
    ...(model.thinkingOptions !== undefined ? { thinkingOptions: [...model.thinkingOptions] } : {}),
    ...(model.pricing !== undefined ? { pricing: { ...model.pricing } } : {}),
  };
}

function defaultHarnessCatalog(
  current: ProviderConfig,
  capabilities: ProviderCapabilities,
): ProviderCatalog {
  const model = readString(current, 'model');
  if (!model) return { models: [] };
  return {
    models: [
      {
        id: model,
        label: model,
        supportsTools: capabilities.toolCalling || capabilities.harnessTools,
      },
    ],
  };
}

function harnessRegistration(options: {
  type: string;
  label: string;
  fields: readonly ProviderConfigField[];
  factory: (config: ProviderConfig) => HarnessAdapter;
  supportsModelDiscovery?: boolean;
  probeDeps?: HarnessProbeDeps;
}): ProviderTypeRegistration {
  const cache = new Map<string, ProbeCacheEntry>();
  const fingerprint = (config: ProviderConfig): string =>
    JSON.stringify({ type: config.type, settings: config.settings });
  const adapterFor = (config: ProviderConfig): HarnessAdapter => options.factory(config);
  const cached = (config: ProviderConfig): ProbeCacheEntry | undefined => {
    const entry = cache.get(config.id);
    return entry !== undefined && entry.fingerprint === fingerprint(config) ? entry : undefined;
  };
  const store = (config: ProviderConfig, result: HarnessProbeResult): void => {
    if (cache.size >= 256 && !cache.has(config.id)) {
      const first = cache.keys().next().value;
      if (first !== undefined) cache.delete(first);
    }
    cache.set(config.id, {
      fingerprint: fingerprint(config),
      capabilities: result.capabilities,
      status: result.status,
      ...(result.models !== undefined ? { models: result.models.map(cloneCatalogModel) } : {}),
    });
  };
  const runProbe = async (config: ProviderConfig): Promise<HarnessProbeResult> => {
    const result = await adapterFor(config).probe(options.probeDeps);
    store(config, result);
    return result;
  };
  return {
    type: options.type,
    label: options.label,
    configFields: options.fields,
    createAdapter: (config) => ({
      capabilities: () => cached(config)?.capabilities ?? adapterFor(config).capabilities(),
      probe: async (current) => {
        const result = await runProbe(current);
        return {
          status: result.status,
          capabilities: result.capabilities,
          ...(result.models !== undefined
            ? { catalog: { models: result.models.map(cloneCatalogModel) } }
            : {}),
        };
      },
      status: async (current) => (await runProbe(current)).status,
      listCatalog: async (current, listOptions): Promise<ProviderCatalog> => {
        if (!options.supportsModelDiscovery) {
          const capabilities = cached(current)?.capabilities ?? adapterFor(current).capabilities();
          return defaultHarnessCatalog(current, capabilities);
        }
        const entry = listOptions?.refresh ? undefined : cached(current);
        if (entry !== undefined) {
          if (entry.status.state !== 'ready') {
            throw providerError(
              'llm_unavailable',
              entry.status.diagnostic ?? 'Harness model discovery failed',
            );
          }
          if (entry.models !== undefined) {
            return { models: entry.models.map(cloneCatalogModel) };
          }
          return defaultHarnessCatalog(current, entry.capabilities);
        }
        const result = await runProbe(current);
        if (result.status.state !== 'ready') {
          throw providerError(
            'llm_unavailable',
            result.status.diagnostic ?? 'Harness model discovery failed',
          );
        }
        if (result.models !== undefined) {
          return { models: result.models.map(cloneCatalogModel) };
        }
        return defaultHarnessCatalog(current, result.capabilities);
      },
    }),
  };
}

function adapterForHarness(config: ProviderConfig): HarnessAdapter {
  const base = harnessConfig(config);
  switch (config.type) {
    case 'claude-code':
      return createClaudeCodeAdapter(base);
    case 'codex':
      return createCodexAdapter(base);
    case 'omp':
      return createOmpAdapter(base);
    case 'pi':
      return createPiAdapter(base);
    case 'acp':
      return createAcpAdapter(base);
    default:
      throw new Error(`No harness adapter for provider type ${config.type}`);
  }
}

/** Registers all built-in provider types on one registry (idempotent for equal types). */
export function registerBuiltinProviderTypes(
  registry: ProviderRegistry,
  deps: BuiltinProviderDeps = {},
): void {
  const registrations: ProviderTypeRegistration[] = [
    httpRegistration({
      type: 'openai-compatible',
      label: 'OpenAI-compatible API',
      fields: httpFields(false),
      createAdapter: (runtime) => createOpenAiCompatibleAdapter(runtime),
      deps,
    }),
    httpRegistration({
      type: 'anthropic',
      label: 'Anthropic API',
      fields: httpFields(true),
      createAdapter: (runtime) => createAnthropicAdapter(runtime),
      deps,
    }),
    httpRegistration({
      type: 'ollama',
      label: 'Ollama',
      fields: httpFields(true),
      createAdapter: (runtime) => createOllamaAdapter(runtime),
      deps,
    }),
    harnessRegistration({
      type: 'claude-code',
      label: 'Claude Code',
      fields: HARNESS_FIELDS,
      factory: adapterForHarness,
      ...(deps.harnessProbeDeps !== undefined ? { probeDeps: deps.harnessProbeDeps } : {}),
    }),
    harnessRegistration({
      type: 'codex',
      label: 'Codex',
      fields: HARNESS_FIELDS,
      factory: adapterForHarness,
      ...(deps.harnessProbeDeps !== undefined ? { probeDeps: deps.harnessProbeDeps } : {}),
    }),
    harnessRegistration({
      type: 'omp',
      label: 'Oh My Pi',
      fields: harnessFields('rpc'),
      factory: adapterForHarness,
      supportsModelDiscovery: true,
      ...(deps.harnessProbeDeps !== undefined ? { probeDeps: deps.harnessProbeDeps } : {}),
    }),
    harnessRegistration({
      type: 'pi',
      label: 'Pi',
      fields: harnessFields('headless'),
      factory: adapterForHarness,
      ...(deps.harnessProbeDeps !== undefined ? { probeDeps: deps.harnessProbeDeps } : {}),
    }),
    harnessRegistration({
      type: 'acp',
      label: 'Generic ACP',
      fields: HARNESS_FIELDS,
      factory: adapterForHarness,
      ...(deps.harnessProbeDeps !== undefined ? { probeDeps: deps.harnessProbeDeps } : {}),
    }),
  ];
  for (const registration of registrations) {
    if (registry.hasType(registration.type)) continue;
    registry.register(registration);
  }
}

export function createBuiltinProviderRegistry(
  options: ProviderRegistryOptions = {},
  deps: BuiltinProviderDeps = {},
): ProviderRegistry {
  const registry = new ProviderRegistry(options);
  registerBuiltinProviderTypes(registry, deps);
  return registry;
}
