import { join } from 'node:path';
import {
  LLM_ID_MAX_LENGTH,
  LLM_KEY_MAX_LENGTH,
  LLM_LABEL_MAX_LENGTH,
  LLM_MCP_ARGS_MAX_COUNT,
  LLM_MCP_ENV_KEYS_MAX_COUNT,
  LLM_MCP_TOOLS_MAX_COUNT,
  LLM_PURPOSE_MAX_LENGTH,
  LLM_ROUTE_FALLBACK_MAX_COUNT,
  LLM_ROUTE_FALLBACK_MAX_DEPTH,
  LLM_ROUTING_MAX_PURPOSES,
  LLM_SECRET_VALUE_MAX_LENGTH,
  LLM_SETTINGS_STRING_MAX_LENGTH,
  LLM_TASK_MAX_COST_USD,
  LLM_TOOL_NAME_MAX_LENGTH,
  LLM_TIMESTAMP_MAX_LENGTH,
  TOOL_GROUPS,
  type McpServerConfig,
  type ProviderConfig,
  type RoutingConfig,
  type ToolGroup,
  type ToolGroupsSettings,
  type WebConfigSnapshot,
  type WebConfigUpdate,
  type WebSearchBackend,
} from '@ophinion/protocol/llm/descriptor';
import { MAX_PROVIDER_CONFIGS, parseProviderConfigValue } from './registry.js';
import {
  atomicWriteText,
  compareStrings,
  createNodeFileSystem,
  isNotFoundError,
  mcpSecretKey,
  WEB_SEARCH_SECRET_KEY,
  type ErrorReporter,
  type FileSystemPort,
} from './secrets.js';

const CONFIG_FILE_VERSION = 2;
const PREVIOUS_CONFIG_FILE_VERSION = 1;
const MAX_MCP_SERVERS = 64;
const MAX_SECRET_PRESENCE_KEYS = 512;
const MAX_URL_LENGTH = LLM_SETTINGS_STRING_MAX_LENGTH;
const MAX_ROUTE_NODES = 64;
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const ENV_KEY_PATTERN = /^[A-Za-z_]\w*$/;
const MCP_SERVER_KEYS = new Set([
  'id',
  'label',
  'enabled',
  'filter',
  'transport',
  'command',
  'args',
  'cwd',
  'envKeys',
  'url',
  'headerNames',
]);

export type ConfigStoreErrorCode =
  | 'invalid_request'
  | 'not_found'
  | 'too_large'
  | 'read_failed'
  | 'write_failed'
  | 'invalid_file'
  | 'secrets_unavailable'
  | 'secret_failed';

export class ConfigStoreError extends Error {
  readonly code: ConfigStoreErrorCode;

  constructor(code: ConfigStoreErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ConfigStoreError';
    this.code = code;
  }
}

export interface StoredWebConfig {
  allowPrivateNetwork: boolean;
  search: WebSearchBackend | null;
}

export interface LlmConfigDocument {
  version: typeof CONFIG_FILE_VERSION;
  tools: ToolGroupsSettings;
  providers: ProviderConfig[];
  mcpServers: McpServerConfig[];
  web: StoredWebConfig;
  routing: RoutingConfig | null;
  updatedAt?: string;
}

export interface SecretStoreLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  clear(key: string): Promise<void>;
}

export interface ConfigStoreOptions {
  dataDir: string;
  fs?: FileSystemPort;
  secrets?: SecretStoreLike;
  errorReporter?: ErrorReporter;
  now?: () => Date;
  maxProviders?: number;
  maxMcpServers?: number;
  directoryName?: string;
  fileName?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonBlank(value: string): boolean {
  return value.trim().length > 0;
}

function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function defaultToolGroups(): ToolGroupsSettings {
  return {
    enabled: false,
    groups: { web: false, core: false, plugin: false, mcp: false },
  };
}

function defaultWebConfig(): StoredWebConfig {
  return { allowPrivateNetwork: false, search: null };
}

function defaultDocument(now: string): LlmConfigDocument {
  return {
    version: CONFIG_FILE_VERSION,
    tools: defaultToolGroups(),
    providers: [],
    mcpServers: [],
    web: defaultWebConfig(),
    routing: null,
    updatedAt: now,
  };
}

function cloneToolGroups(settings: ToolGroupsSettings): ToolGroupsSettings {
  return {
    enabled: settings.enabled,
    groups: {
      web: settings.groups.web,
      core: settings.groups.core,
      plugin: settings.groups.plugin,
      mcp: settings.groups.mcp,
    },
  };
}

function cloneWebConfig(web: StoredWebConfig): StoredWebConfig {
  return {
    allowPrivateNetwork: web.allowPrivateNetwork,
    search: web.search ? { ...web.search } : null,
  };
}

function cloneMcpServer(server: McpServerConfig): McpServerConfig {
  return structuredClone(server);
}

function cloneProvider(config: ProviderConfig): ProviderConfig {
  return structuredClone(config);
}

function cloneRouting(routing: RoutingConfig): RoutingConfig {
  return structuredClone(routing);
}

function mcpSecretKeys(server: McpServerConfig): string[] {
  return server.transport === 'stdio' ? server.envKeys : server.headerNames;
}

function validateUrl(
  value: unknown,
  field: string,
  options: { allowAnyPath: boolean },
): string | null {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_URL_LENGTH ||
    !isNonBlank(value)
  ) {
    return `${field} must be a non-empty URL`;
  }
  if (hasControlCharacters(value)) return `${field} contains control characters`;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return `${field} is not a valid URL`;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return `${field} must use http or https`;
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return `${field} must not contain credentials`;
  }
  if (!options.allowAnyPath && parsed.pathname.length > 0 && parsed.pathname !== '/') {
    return `${field} must not include a path`;
  }
  return null;
}

function validateUniqueNames(
  raw: unknown,
  field: string,
  maxCount: number,
  options: { pattern?: RegExp; maxLength: number },
): string | null {
  if (!Array.isArray(raw)) return `${field} must be an array`;
  if (raw.length > maxCount) return `${field} may contain at most ${maxCount} entries`;
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > options.maxLength) {
      return `${field} contains a malformed entry`;
    }
    if (options.pattern && !options.pattern.test(entry)) {
      return `${field} contains an invalid entry`;
    }
    if (seen.has(entry)) return `${field} contains a duplicate entry`;
    seen.add(entry);
  }
  return null;
}

function validateToolNameList(raw: unknown, field: string): string | null {
  if (!Array.isArray(raw)) return `${field} must be an array`;
  if (raw.length > LLM_MCP_TOOLS_MAX_COUNT) {
    return `${field} may contain at most ${LLM_MCP_TOOLS_MAX_COUNT} entries`;
  }
  const seen = new Set<string>();
  for (const entry of raw) {
    if (
      typeof entry !== 'string' ||
      entry.length === 0 ||
      entry.length > LLM_TOOL_NAME_MAX_LENGTH
    ) {
      return `${field} contains a malformed tool name`;
    }
    if (seen.has(entry)) return `${field} contains a duplicate tool name`;
    seen.add(entry);
  }
  return null;
}

type StdioServerConfig = Extract<McpServerConfig, { transport: 'stdio' }>;
type HttpServerConfig = Extract<McpServerConfig, { transport: 'http' }>;

function validateMcpFilter(filter: unknown): string | null {
  if (!isPlainRecord(filter)) return 'MCP server filter must be an object';
  for (const key of Object.keys(filter)) {
    if (key !== 'allow' && key !== 'deny') return `MCP server filter field ${key} is unsupported`;
  }
  if (filter.allow !== undefined) {
    const problem = validateToolNameList(filter.allow, 'filter.allow');
    if (problem) return problem;
  }
  if (filter.deny !== undefined) {
    return validateToolNameList(filter.deny, 'filter.deny');
  }
  return null;
}

function validateMcpCommonFields(server: McpServerConfig): string | null {
  if (
    typeof server.id !== 'string' ||
    server.id.length === 0 ||
    server.id.length > LLM_ID_MAX_LENGTH ||
    !isNonBlank(server.id)
  ) {
    return 'MCP server id must be a non-empty identifier';
  }
  if (
    server.id === 'web' ||
    server.id === 'core' ||
    server.id.startsWith('plugin:') ||
    server.id.startsWith('mcp:')
  ) {
    return 'MCP server id is reserved for a built-in tool source';
  }
  if (
    typeof server.label !== 'string' ||
    server.label.length === 0 ||
    server.label.length > LLM_LABEL_MAX_LENGTH ||
    !isNonBlank(server.label)
  ) {
    return 'MCP server label must be a non-empty label';
  }
  if (typeof server.enabled !== 'boolean') return 'MCP server enabled must be a boolean';
  if (server.filter === undefined) return null;
  return validateMcpFilter(server.filter);
}

function validateMcpStdioServer(server: StdioServerConfig): string | null {
  if (
    typeof server.command !== 'string' ||
    server.command.length === 0 ||
    server.command.length > MAX_URL_LENGTH ||
    !isNonBlank(server.command) ||
    hasControlCharacters(server.command)
  ) {
    return 'MCP stdio command must be a valid command';
  }
  if (!Array.isArray(server.args) || server.args.length > LLM_MCP_ARGS_MAX_COUNT) {
    return `MCP stdio args must be an array of at most ${LLM_MCP_ARGS_MAX_COUNT} entries`;
  }
  for (const arg of server.args) {
    if (typeof arg !== 'string' || arg.length > MAX_URL_LENGTH || arg.includes('\u0000')) {
      return 'MCP stdio args contain an invalid entry';
    }
  }
  if (
    server.cwd !== undefined &&
    (typeof server.cwd !== 'string' ||
      server.cwd.length > MAX_URL_LENGTH ||
      hasControlCharacters(server.cwd))
  ) {
    return 'MCP stdio cwd is invalid';
  }
  return validateUniqueNames(server.envKeys, 'envKeys', LLM_MCP_ENV_KEYS_MAX_COUNT, {
    pattern: ENV_KEY_PATTERN,
    maxLength: LLM_KEY_MAX_LENGTH,
  });
}

function validateMcpHttpServer(server: HttpServerConfig): string | null {
  const urlProblem = validateUrl(server.url, 'url', { allowAnyPath: true });
  if (urlProblem) return urlProblem;
  return validateUniqueNames(server.headerNames, 'headerNames', LLM_MCP_ENV_KEYS_MAX_COUNT, {
    pattern: HEADER_NAME_PATTERN,
    maxLength: LLM_KEY_MAX_LENGTH,
  });
}

/** Validates an MCP server configuration; returns the first field-specific problem or null. */
export function validateMcpServerConfig(server: McpServerConfig): string | null {
  if (!isPlainRecord(server)) return 'MCP server configuration must be an object';
  for (const key of Object.keys(server)) {
    if (!MCP_SERVER_KEYS.has(key)) return `MCP server field ${key} is not supported`;
  }
  const commonProblem = validateMcpCommonFields(server);
  if (commonProblem) return commonProblem;
  if (server.transport === 'stdio') return validateMcpStdioServer(server);
  if (server.transport === 'http') return validateMcpHttpServer(server);
  return 'MCP server transport must be stdio or http';
}

function validateWebSearchBackend(raw: unknown, field: string): string | null {
  if (!isPlainRecord(raw)) return `${field} must be an object`;
  for (const key of Object.keys(raw)) {
    if (!['endpoint', 'method', 'resultsPath', 'apiKeyHeader'].includes(key)) {
      return `${field}.${key} is not supported`;
    }
  }
  const endpointProblem = validateUrl(raw.endpoint, `${field}.endpoint`, { allowAnyPath: true });
  if (endpointProblem) return endpointProblem;
  if (raw.method !== undefined && raw.method !== 'GET' && raw.method !== 'POST') {
    return `${field}.method must be GET or POST`;
  }
  if (raw.resultsPath !== undefined) {
    if (
      typeof raw.resultsPath !== 'string' ||
      raw.resultsPath.length > LLM_SETTINGS_STRING_MAX_LENGTH ||
      hasControlCharacters(raw.resultsPath)
    ) {
      return `${field}.resultsPath is invalid`;
    }
  }
  if (raw.apiKeyHeader !== undefined) {
    if (
      typeof raw.apiKeyHeader !== 'string' ||
      raw.apiKeyHeader.length === 0 ||
      raw.apiKeyHeader.length > LLM_KEY_MAX_LENGTH ||
      !HEADER_NAME_PATTERN.test(raw.apiKeyHeader)
    ) {
      return `${field}.apiKeyHeader is invalid`;
    }
  }
  return null;
}

function validateWebConfig(web: unknown): string | null {
  if (!isPlainRecord(web)) return 'web configuration must be an object';
  for (const key of Object.keys(web)) {
    if (key !== 'allowPrivateNetwork' && key !== 'search') {
      return `web.${key} is not supported`;
    }
  }
  if (typeof web.allowPrivateNetwork !== 'boolean') {
    return 'web.allowPrivateNetwork must be a boolean';
  }
  if (web.search !== null) {
    const problem = validateWebSearchBackend(web.search, 'web.search');
    if (problem) return problem;
  }
  return null;
}

function validateRouteBase(route: Record<string, unknown>): string | null {
  if (
    typeof route.configId !== 'string' ||
    route.configId.length === 0 ||
    route.configId.length > LLM_ID_MAX_LENGTH ||
    !isNonBlank(route.configId)
  ) {
    return 'route configId must be a non-empty identifier';
  }
  if (
    route.model !== undefined &&
    (typeof route.model !== 'string' || route.model.length === 0 || route.model.length > 200)
  ) {
    return 'route model must be a bounded model id';
  }
  if (route.toolPolicy !== undefined && !isPlainRecord(route.toolPolicy)) {
    return 'route toolPolicy must be an object';
  }
  return null;
}

function validateRouteFallbacks(
  fallback: unknown,
  depth: number,
  counter: { count: number },
): string | null {
  if (!Array.isArray(fallback)) return 'route fallback must be an array';
  if (fallback.length > LLM_ROUTE_FALLBACK_MAX_COUNT) {
    return `route fallback may contain at most ${LLM_ROUTE_FALLBACK_MAX_COUNT} entries`;
  }
  for (const entry of fallback) {
    const problem = validateRouteShape(entry, depth + 1, counter);
    if (problem) return problem;
  }
  return null;
}

function validateRouteShape(
  route: unknown,
  depth: number,
  counter: { count: number },
): string | null {
  counter.count += 1;
  if (counter.count > MAX_ROUTE_NODES) return 'route fallback graph is too large';
  if (depth > LLM_ROUTE_FALLBACK_MAX_DEPTH) return 'route fallback depth exceeds the limit';
  if (!isPlainRecord(route)) return 'route must be an object';
  for (const key of Object.keys(route)) {
    if (!['configId', 'model', 'toolPolicy', 'fallback'].includes(key)) {
      return `route field ${key} is not supported`;
    }
  }
  const baseProblem = validateRouteBase(route);
  if (baseProblem) return baseProblem;
  if (route.fallback === undefined) return null;
  return validateRouteFallbacks(route.fallback, depth, counter);
}

function validateRoutePurposes(purposes: unknown, counter: { count: number }): string | null {
  if (!isPlainRecord(purposes)) return 'routing.purposes must be an object';
  const entries = Object.entries(purposes);
  if (entries.length > LLM_ROUTING_MAX_PURPOSES) {
    return `routing.purposes may contain at most ${LLM_ROUTING_MAX_PURPOSES} entries`;
  }
  for (const [purpose, route] of entries) {
    if (purpose.length === 0 || purpose.length > LLM_PURPOSE_MAX_LENGTH || !isNonBlank(purpose)) {
      return 'routing purpose name is invalid';
    }
    const problem = validateRouteShape(route, 0, counter);
    if (problem) return `purposes.${purpose}: ${problem}`;
  }
  return null;
}

function validateSpendingCap(raw: unknown): string | null {
  if (raw === undefined) return null;
  if (!isPlainRecord(raw)) return 'routing.spendingCap must be an object';
  if (raw.period !== 'daily') return 'routing.spendingCap.period must be daily';
  const cap = raw.capUsd;
  if (typeof cap !== 'number' || !Number.isFinite(cap) || cap < 0 || cap > LLM_TASK_MAX_COST_USD) {
    return 'routing.spendingCap.capUsd is out of range';
  }
  return null;
}

function validateRoutingConfig(raw: unknown): string | null {
  if (!isPlainRecord(raw)) return 'routing configuration must be an object';
  for (const key of Object.keys(raw)) {
    if (!['defaultRoute', 'purposes', 'spendingCap', 'updatedAt'].includes(key)) {
      return `routing.${key} is not supported`;
    }
  }
  const counter = { count: 0 };
  const defaultProblem = validateRouteShape(raw.defaultRoute, 0, counter);
  if (defaultProblem) return `defaultRoute: ${defaultProblem}`;
  const purposesProblem = validateRoutePurposes(raw.purposes, counter);
  if (purposesProblem) return purposesProblem;
  const capProblem = validateSpendingCap(raw.spendingCap);
  if (capProblem) return capProblem;
  if (raw.updatedAt !== undefined) {
    if (
      typeof raw.updatedAt !== 'string' ||
      raw.updatedAt.length === 0 ||
      raw.updatedAt.length > LLM_TIMESTAMP_MAX_LENGTH
    ) {
      return 'routing.updatedAt is invalid';
    }
  }
  return null;
}

function validateToolGroupsSettings(raw: unknown): string | null {
  if (!isPlainRecord(raw)) return 'tools must be an object';
  for (const key of Object.keys(raw)) {
    if (key !== 'enabled' && key !== 'groups') return `tools.${key} is not supported`;
  }
  if (typeof raw.enabled !== 'boolean') return 'tools.enabled must be a boolean';
  if (!isPlainRecord(raw.groups)) return 'tools.groups must be an object';
  for (const key of Object.keys(raw.groups)) {
    if (!(TOOL_GROUPS as readonly string[]).includes(key)) {
      return `tools.groups.${key} is not a supported tool group`;
    }
  }
  for (const group of TOOL_GROUPS) {
    if (typeof raw.groups[group] !== 'boolean') {
      return `tools.groups.${group} must be a boolean`;
    }
  }
  return null;
}

const DOCUMENT_KEYS = new Set([
  'version',
  'tools',
  'providers',
  'mcpServers',
  'web',
  'routing',
  'updatedAt',
]);

function parseProviders(raw: unknown): ProviderConfig[] {
  if (!Array.isArray(raw)) {
    throw new ConfigStoreError('invalid_file', 'providers must be an array');
  }
  if (raw.length > MAX_PROVIDER_CONFIGS) {
    throw new ConfigStoreError('invalid_file', 'Configuration exceeds the provider limit');
  }
  const providers: ProviderConfig[] = [];
  const providerIds = new Set<string>();
  for (const rawProvider of raw) {
    let provider: ProviderConfig;
    try {
      provider = parseProviderConfigValue(rawProvider);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Provider configuration is invalid';
      throw new ConfigStoreError('invalid_file', message, { cause: error });
    }
    if (providerIds.has(provider.id)) {
      throw new ConfigStoreError('invalid_file', `Duplicate provider configuration ${provider.id}`);
    }
    providerIds.add(provider.id);
    providers.push(provider);
  }
  return providers;
}

function parseMcpServers(raw: unknown): McpServerConfig[] {
  if (!Array.isArray(raw)) {
    throw new ConfigStoreError('invalid_file', 'mcpServers must be an array');
  }
  if (raw.length > MAX_MCP_SERVERS) {
    throw new ConfigStoreError('invalid_file', 'Configuration exceeds the MCP server limit');
  }
  const servers: McpServerConfig[] = [];
  const serverIds = new Set<string>();
  for (const rawServer of raw) {
    const problem = validateMcpServerConfig(rawServer as McpServerConfig);
    if (problem) throw new ConfigStoreError('invalid_file', problem);
    const server = cloneMcpServer(rawServer as McpServerConfig);
    if (serverIds.has(server.id)) {
      throw new ConfigStoreError('invalid_file', `Duplicate MCP server configuration ${server.id}`);
    }
    serverIds.add(server.id);
    servers.push(server);
  }
  return servers;
}

function parseWebDocument(raw: unknown): StoredWebConfig {
  const problem = validateWebConfig(raw);
  if (problem) throw new ConfigStoreError('invalid_file', problem);
  return cloneWebConfig(raw as unknown as StoredWebConfig);
}

function parseRoutingDocument(raw: unknown): RoutingConfig | null {
  if (raw === null) return null;
  const problem = validateRoutingConfig(raw);
  if (problem) throw new ConfigStoreError('invalid_file', problem);
  return cloneRouting(raw as unknown as RoutingConfig);
}

function parseUpdatedAtDocument(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > LLM_TIMESTAMP_MAX_LENGTH) {
    throw new ConfigStoreError('invalid_file', 'updatedAt is invalid');
  }
  return raw;
}

function parseDocument(text: string): LlmConfigDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new ConfigStoreError('invalid_file', 'Configuration file is not valid JSON', {
      cause: error,
    });
  }
  if (!isPlainRecord(parsed)) {
    throw new ConfigStoreError('invalid_file', 'Configuration file must contain an object');
  }
  for (const key of Object.keys(parsed)) {
    if (!DOCUMENT_KEYS.has(key)) {
      throw new ConfigStoreError('invalid_file', `Configuration field ${key} is not supported`);
    }
  }
  if (parsed.version !== CONFIG_FILE_VERSION && parsed.version !== PREVIOUS_CONFIG_FILE_VERSION) {
    throw new ConfigStoreError('invalid_file', 'Configuration file version is not supported');
  }
  const toolsProblem = validateToolGroupsSettings(parsed.tools);
  if (toolsProblem) throw new ConfigStoreError('invalid_file', toolsProblem);
  const document: LlmConfigDocument = {
    version: CONFIG_FILE_VERSION,
    tools: cloneToolGroups(parsed.tools as unknown as ToolGroupsSettings),
    providers: parseProviders(parsed.providers),
    mcpServers: parseMcpServers(parsed.mcpServers),
    web: parseWebDocument(parsed.web),
    routing: parseRoutingDocument(parsed.routing),
  };
  const updatedAt = parseUpdatedAtDocument(parsed.updatedAt);
  if (updatedAt !== undefined) document.updatedAt = updatedAt;
  return document;
}

function sortById<T extends { id: string }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => compareStrings(a.id, b.id));
}

function validateWebUpdate(update: WebConfigUpdate): void {
  const rawUpdate: unknown = update;
  if (!isPlainRecord(rawUpdate)) {
    throw new ConfigStoreError('invalid_request', 'Web configuration update must be an object');
  }
  for (const key of Object.keys(rawUpdate)) {
    if (key !== 'allowPrivateNetwork' && key !== 'search' && key !== 'searchSecret') {
      throw new ConfigStoreError(
        'invalid_request',
        `Web configuration field ${key} is unsupported`,
      );
    }
  }
  if (update.allowPrivateNetwork !== undefined && typeof update.allowPrivateNetwork !== 'boolean') {
    throw new ConfigStoreError('invalid_request', 'allowPrivateNetwork must be a boolean');
  }
  if (update.search !== undefined && update.search !== null) {
    const problem = validateWebSearchBackend(update.search, 'search');
    if (problem) throw new ConfigStoreError('invalid_request', problem);
  }
  if (update.searchSecret === undefined || update.searchSecret === null) return;
  if (
    typeof update.searchSecret !== 'string' ||
    update.searchSecret.length > LLM_SECRET_VALUE_MAX_LENGTH
  ) {
    throw new ConfigStoreError('invalid_request', 'searchSecret is malformed or too long');
  }
}

function applyWebUpdate(current: StoredWebConfig, update: WebConfigUpdate): StoredWebConfig {
  const allowPrivateNetwork = update.allowPrivateNetwork ?? current.allowPrivateNetwork;
  if (update.search === undefined) {
    return {
      allowPrivateNetwork,
      search: current.search ? { ...current.search } : null,
    };
  }
  return {
    allowPrivateNetwork,
    search: update.search ? { ...update.search } : null,
  };
}

function serializeDocument(document: LlmConfigDocument): string {
  const canonical: Record<string, unknown> = {
    version: CONFIG_FILE_VERSION,
    tools: cloneToolGroups(document.tools),
    providers: sortById(document.providers).map(cloneProvider),
    mcpServers: sortById(document.mcpServers).map(cloneMcpServer),
    web: cloneWebConfig(document.web),
    routing: document.routing ? cloneRouting(document.routing) : null,
  };
  if (document.updatedAt !== undefined) canonical.updatedAt = document.updatedAt;
  return `${JSON.stringify(canonical, null, 2)}\n`;
}

/**
 * File-backed atomic store for non-secret LLM settings: provider configurations, tool group
 * settings, MCP server references, web tool settings and routing. Secret values live only in
 * the separate SecretStore.
 */
export class ConfigStore {
  private readonly fs: FileSystemPort;
  private readonly filePath: string;
  private readonly secrets: SecretStoreLike | null;
  private readonly reportError: ErrorReporter;
  private readonly now: () => Date;
  private readonly maxProviders: number;
  private readonly maxMcpServers: number;
  private document: LlmConfigDocument;
  private loaded = false;
  private queueTail: Promise<void> = Promise.resolve();

  constructor(options: ConfigStoreOptions) {
    if (options.dataDir.trim().length === 0) {
      throw new ConfigStoreError('invalid_request', 'Config store data directory is required');
    }
    const maxProviders = options.maxProviders ?? MAX_PROVIDER_CONFIGS;
    const maxMcpServers = options.maxMcpServers ?? MAX_MCP_SERVERS;
    if (!Number.isSafeInteger(maxProviders) || maxProviders <= 0) {
      throw new RangeError('maxProviders must be a positive integer');
    }
    if (!Number.isSafeInteger(maxMcpServers) || maxMcpServers <= 0) {
      throw new RangeError('maxMcpServers must be a positive integer');
    }
    this.fs = options.fs ?? createNodeFileSystem();
    this.secrets = options.secrets ?? null;
    this.reportError = options.errorReporter ?? (() => undefined);
    this.now = options.now ?? (() => new Date());
    this.maxProviders = maxProviders;
    this.maxMcpServers = maxMcpServers;
    this.filePath = join(
      options.dataDir,
      options.directoryName ?? 'llm',
      options.fileName ?? 'config.json',
    );
    this.document = defaultDocument(this.now().toISOString());
  }

  get path(): string {
    return this.filePath;
  }

  get isLoaded(): boolean {
    return this.loaded;
  }

  async reload(): Promise<void> {
    await this.enqueue(async () => {
      await this.loadFromDisk();
    });
  }

  async listProviders(): Promise<ProviderConfig[]> {
    await this.ensureLoaded();
    return this.document.providers.map(cloneProvider);
  }

  async getProvider(configId: string): Promise<ProviderConfig | null> {
    await this.ensureLoaded();
    const config = this.document.providers.find((entry) => entry.id === configId);
    return config ? cloneProvider(config) : null;
  }

  async upsertProvider(config: ProviderConfig): Promise<ProviderConfig> {
    let parsed: ProviderConfig;
    try {
      parsed = parseProviderConfigValue(config);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Provider configuration is invalid';
      throw new ConfigStoreError('invalid_request', message, { cause: error });
    }
    await this.ensureLoaded();
    return this.enqueue(async () => {
      const existingIndex = this.document.providers.findIndex((entry) => entry.id === parsed.id);
      if (existingIndex < 0 && this.document.providers.length >= this.maxProviders) {
        throw new ConfigStoreError('too_large', 'Provider configuration limit reached');
      }
      const nextProvider = cloneProvider(parsed);
      nextProvider.updatedAt = nextProvider.updatedAt ?? this.now().toISOString();
      const providers = [...this.document.providers];
      if (existingIndex >= 0) providers[existingIndex] = nextProvider;
      else providers.push(nextProvider);
      const next: LlmConfigDocument = { ...this.document, providers };
      await this.persist(next);
      this.document = next;
      return cloneProvider(nextProvider);
    });
  }

  async removeProvider(configId: string): Promise<void> {
    await this.ensureLoaded();
    await this.enqueue(async () => {
      const index = this.document.providers.findIndex((entry) => entry.id === configId);
      if (index < 0) throw new ConfigStoreError('not_found', `Provider ${configId} was not found`);
      const providers = this.document.providers.filter((entry) => entry.id !== configId);
      const next: LlmConfigDocument = { ...this.document, providers };
      await this.persist(next);
      this.document = next;
    });
  }

  async setProviderEnabled(configId: string, enabled: boolean): Promise<ProviderConfig> {
    if (typeof enabled !== 'boolean') {
      throw new ConfigStoreError('invalid_request', 'enabled must be a boolean');
    }
    await this.ensureLoaded();
    return this.enqueue(async () => {
      const index = this.document.providers.findIndex((entry) => entry.id === configId);
      if (index < 0) throw new ConfigStoreError('not_found', `Provider ${configId} was not found`);
      const current = this.document.providers[index];
      if (!current) throw new ConfigStoreError('not_found', `Provider ${configId} was not found`);
      const updated: ProviderConfig = {
        ...cloneProvider(current),
        enabled,
        updatedAt: this.now().toISOString(),
      };
      const providers = [...this.document.providers];
      providers[index] = updated;
      const next: LlmConfigDocument = { ...this.document, providers };
      await this.persist(next);
      this.document = next;
      return cloneProvider(updated);
    });
  }

  async getToolGroups(): Promise<ToolGroupsSettings> {
    await this.ensureLoaded();
    return cloneToolGroups(this.document.tools);
  }

  async setToolsEnabled(enabled: boolean): Promise<ToolGroupsSettings> {
    if (typeof enabled !== 'boolean') {
      throw new ConfigStoreError('invalid_request', 'enabled must be a boolean');
    }
    await this.ensureLoaded();
    return this.enqueue(async () => {
      const tools: ToolGroupsSettings = {
        enabled,
        groups: { ...this.document.tools.groups },
      };
      const next: LlmConfigDocument = { ...this.document, tools };
      await this.persist(next);
      this.document = next;
      return cloneToolGroups(tools);
    });
  }

  async setToolGroup(group: ToolGroup, enabled: boolean): Promise<ToolGroupsSettings> {
    if (!(TOOL_GROUPS as readonly string[]).includes(group)) {
      throw new ConfigStoreError('invalid_request', `Unknown tool group ${String(group)}`);
    }
    if (typeof enabled !== 'boolean') {
      throw new ConfigStoreError('invalid_request', 'enabled must be a boolean');
    }
    await this.ensureLoaded();
    return this.enqueue(async () => {
      const tools: ToolGroupsSettings = {
        enabled: this.document.tools.enabled,
        groups: { ...this.document.tools.groups, [group]: enabled },
      };
      const next: LlmConfigDocument = { ...this.document, tools };
      await this.persist(next);
      this.document = next;
      return cloneToolGroups(tools);
    });
  }

  async getEnabledToolGroups(): Promise<ToolGroup[]> {
    await this.ensureLoaded();
    if (!this.document.tools.enabled) return [];
    return TOOL_GROUPS.filter((group) => this.document.tools.groups[group]);
  }

  async getRouting(): Promise<RoutingConfig | null> {
    await this.ensureLoaded();
    return this.document.routing ? cloneRouting(this.document.routing) : null;
  }

  async setRouting(routing: RoutingConfig | null): Promise<RoutingConfig | null> {
    if (routing !== null) {
      const problem = validateRoutingConfig(routing);
      if (problem) throw new ConfigStoreError('invalid_request', problem);
    }
    await this.ensureLoaded();
    return this.enqueue(async () => {
      const nextRouting = routing
        ? {
            ...cloneRouting(routing),
            updatedAt: this.now().toISOString(),
          }
        : null;
      const next: LlmConfigDocument = { ...this.document, routing: nextRouting };
      await this.persist(next);
      this.document = next;
      return nextRouting ? cloneRouting(nextRouting) : null;
    });
  }

  async listMcpServers(): Promise<McpServerConfig[]> {
    await this.ensureLoaded();
    return this.document.mcpServers.map(cloneMcpServer);
  }

  async getMcpServer(serverId: string): Promise<McpServerConfig | null> {
    await this.ensureLoaded();
    const server = this.document.mcpServers.find((entry) => entry.id === serverId);
    return server ? cloneMcpServer(server) : null;
  }

  async upsertMcpServer(server: McpServerConfig): Promise<McpServerConfig> {
    const problem = validateMcpServerConfig(server);
    if (problem) throw new ConfigStoreError('invalid_request', problem);
    await this.ensureLoaded();
    return this.enqueue(async () => {
      const existingIndex = this.document.mcpServers.findIndex((entry) => entry.id === server.id);
      if (existingIndex < 0 && this.document.mcpServers.length >= this.maxMcpServers) {
        throw new ConfigStoreError('too_large', 'MCP server configuration limit reached');
      }
      const nextServer = cloneMcpServer(server);
      const mcpServers = [...this.document.mcpServers];
      if (existingIndex >= 0) mcpServers[existingIndex] = nextServer;
      else mcpServers.push(nextServer);
      const next: LlmConfigDocument = { ...this.document, mcpServers };
      await this.persist(next);
      this.document = next;
      return cloneMcpServer(nextServer);
    });
  }

  async removeMcpServer(serverId: string): Promise<void> {
    await this.ensureLoaded();
    const removed = await this.enqueue(async () => {
      const server = this.document.mcpServers.find((entry) => entry.id === serverId);
      if (!server) throw new ConfigStoreError('not_found', `MCP server ${serverId} was not found`);
      const mcpServers = this.document.mcpServers.filter((entry) => entry.id !== serverId);
      const next: LlmConfigDocument = { ...this.document, mcpServers };
      await this.persist(next);
      this.document = next;
      return server;
    });
    if (this.secrets) {
      for (const key of mcpSecretKeys(removed)) {
        try {
          await this.secrets.clear(mcpSecretKey(removed.id, key));
        } catch (error) {
          this.reportError(error, `config:mcp:${removed.id}:clear-secret`);
        }
      }
    }
  }

  async setMcpServerEnabled(serverId: string, enabled: boolean): Promise<McpServerConfig> {
    if (typeof enabled !== 'boolean') {
      throw new ConfigStoreError('invalid_request', 'enabled must be a boolean');
    }
    await this.ensureLoaded();
    return this.enqueue(async () => {
      const index = this.document.mcpServers.findIndex((entry) => entry.id === serverId);
      if (index < 0)
        throw new ConfigStoreError('not_found', `MCP server ${serverId} was not found`);
      const current = this.document.mcpServers[index];
      if (!current) throw new ConfigStoreError('not_found', `MCP server ${serverId} was not found`);
      const updated = cloneMcpServer(current);
      updated.enabled = enabled;
      const mcpServers = [...this.document.mcpServers];
      mcpServers[index] = updated;
      const next: LlmConfigDocument = { ...this.document, mcpServers };
      await this.persist(next);
      this.document = next;
      return cloneMcpServer(updated);
    });
  }

  async setMcpServerSecret(serverId: string, key: string, value: string): Promise<void> {
    const server = await this.getMcpServer(serverId);
    if (!server) throw new ConfigStoreError('not_found', `MCP server ${serverId} was not found`);
    if (!mcpSecretKeys(server).includes(key)) {
      throw new ConfigStoreError(
        'invalid_request',
        `Secret key ${key} is not declared by MCP server ${serverId}`,
      );
    }
    if (typeof value !== 'string' || value.length > LLM_SECRET_VALUE_MAX_LENGTH) {
      throw new ConfigStoreError('invalid_request', 'Secret value is malformed or too long');
    }
    if (!this.secrets) {
      throw new ConfigStoreError('secrets_unavailable', 'Secret store is not configured');
    }
    try {
      await this.secrets.set(mcpSecretKey(serverId, key), value);
    } catch (error) {
      this.reportError(error, `config:mcp:${serverId}:set-secret`);
      throw new ConfigStoreError('secret_failed', 'Failed to store MCP server secret', {
        cause: error,
      });
    }
  }

  async clearMcpServerSecret(serverId: string, key: string): Promise<void> {
    const server = await this.getMcpServer(serverId);
    if (!server) throw new ConfigStoreError('not_found', `MCP server ${serverId} was not found`);
    if (!mcpSecretKeys(server).includes(key)) {
      throw new ConfigStoreError(
        'invalid_request',
        `Secret key ${key} is not declared by MCP server ${serverId}`,
      );
    }
    if (!this.secrets) {
      throw new ConfigStoreError('secrets_unavailable', 'Secret store is not configured');
    }
    try {
      await this.secrets.clear(mcpSecretKey(serverId, key));
    } catch (error) {
      this.reportError(error, `config:mcp:${serverId}:clear-secret`);
      throw new ConfigStoreError('secret_failed', 'Failed to clear MCP server secret', {
        cause: error,
      });
    }
  }

  async getMcpSecretPresence(serverId: string): Promise<Record<string, boolean>> {
    const server = await this.getMcpServer(serverId);
    if (!server) throw new ConfigStoreError('not_found', `MCP server ${serverId} was not found`);
    const keys = mcpSecretKeys(server);
    const presence: Record<string, boolean> = {};
    for (const key of keys) {
      presence[key] = this.secrets
        ? (await this.secrets.get(mcpSecretKey(serverId, key))) !== null
        : false;
    }
    return presence;
  }

  async getSecretPresence(keys: readonly string[]): Promise<Record<string, boolean>> {
    if (keys.length > MAX_SECRET_PRESENCE_KEYS) {
      throw new ConfigStoreError('too_large', 'Secret presence request exceeds the key limit');
    }
    const presence: Record<string, boolean> = {};
    for (const key of keys) {
      presence[key] = this.secrets ? (await this.secrets.get(key)) !== null : false;
    }
    return presence;
  }

  async getWebConfig(): Promise<StoredWebConfig> {
    await this.ensureLoaded();
    return cloneWebConfig(this.document.web);
  }

  async getWebConfigSnapshot(): Promise<WebConfigSnapshot> {
    await this.ensureLoaded();
    const secretPresent = this.secrets
      ? (await this.secrets.get(WEB_SEARCH_SECRET_KEY)) !== null
      : false;
    return {
      allowPrivateNetwork: this.document.web.allowPrivateNetwork,
      search: this.document.web.search ? { ...this.document.web.search } : null,
      secretPresent,
    };
  }

  async updateWebConfig(update: WebConfigUpdate): Promise<WebConfigSnapshot> {
    validateWebUpdate(update);
    if (update.searchSecret !== undefined && update.searchSecret !== null && !this.secrets) {
      throw new ConfigStoreError('secrets_unavailable', 'Secret store is not configured');
    }
    await this.ensureLoaded();
    await this.enqueue(async () => {
      const nextWeb = applyWebUpdate(this.document.web, update);
      const next: LlmConfigDocument = { ...this.document, web: nextWeb };
      await this.persist(next);
      this.document = next;
    });
    if (update.searchSecret !== undefined) {
      await this.persistWebSearchSecret(update.searchSecret);
    }
    return this.getWebConfigSnapshot();
  }

  private async persistWebSearchSecret(value: string | null): Promise<void> {
    if (!this.secrets) return;
    try {
      if (value === null) {
        await this.secrets.clear(WEB_SEARCH_SECRET_KEY);
      } else {
        await this.secrets.set(WEB_SEARCH_SECRET_KEY, value);
      }
    } catch (error) {
      this.reportError(error, 'config:web:search-secret');
      throw new ConfigStoreError('secret_failed', 'Failed to update the web search secret', {
        cause: error,
      });
    }
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    await this.enqueue(async () => {
      if (this.loaded) return;
      await this.loadFromDisk();
    });
  }

  private async loadFromDisk(): Promise<void> {
    let text: string;
    try {
      text = await this.fs.readFile(this.filePath, 'utf8');
    } catch (error) {
      if (isNotFoundError(error)) {
        this.document = defaultDocument(this.now().toISOString());
        this.loaded = true;
        return;
      }
      this.reportError(error, 'config:read');
      throw new ConfigStoreError('read_failed', 'Failed to read the configuration file', {
        cause: error,
      });
    }
    try {
      this.document = parseDocument(text);
      this.loaded = true;
    } catch (error) {
      this.reportError(error, 'config:parse');
      if (error instanceof ConfigStoreError) throw error;
      throw new ConfigStoreError('invalid_file', 'Configuration file is invalid', { cause: error });
    }
  }

  private async persist(document: LlmConfigDocument): Promise<void> {
    const nextDocument: LlmConfigDocument = {
      ...document,
      updatedAt: this.now().toISOString(),
    };
    try {
      await atomicWriteText(this.fs, this.filePath, serializeDocument(nextDocument), {
        mode: 0o600,
        errorReporter: this.reportError,
      });
    } catch (error) {
      this.reportError(error, 'config:write');
      throw new ConfigStoreError('write_failed', 'Failed to persist configuration', {
        cause: error,
      });
    }
    document.updatedAt = nextDocument.updatedAt;
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queueTail.then(operation);
    this.queueTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
