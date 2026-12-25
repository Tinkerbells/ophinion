// Thin client bindings for LLM settings slices and settings commands. No provider, web or MCP
// access happens here. Wire contract mirrors daemon `settings.ts`:
//   request  type `llm.settings.request`  `{ requestId, action, args }`
//   response type `llm.settings.response` `{ requestId, action, result, error }`

import type {
  CallerGrant,
  LlmErrorEnvelope,
  LlmRecoveryStatus,
  LlmSyncArgs,
  McpServerMutation,
  McpServerSnapshot,
  PermissionRequest,
  PermissionResolution,
  PermissionResponse,
  PermissionSyncMeta,
  ProviderConfig,
  ProviderConfigSnapshot,
  RoutingConfig,
  TaskRecord,
  TaskStatus,
  ToolGrants,
  ToolGroup,
  ToolGroupState,
  ToolGroupsMeta,
  ToolGroupsSettings,
  ToolSourceSnapshot,
  WebConfigSnapshot,
  WebConfigUpdate,
} from '@ophinion/protocol/llm';
import { isLlmErrorCode, llmSyncResources } from '@ophinion/protocol/llm';
import type { CollectionState, SyncedStoreRegistry, SyncHost, SyncStore } from '../sync/index.js';

export interface LlmSyncStores {
  readonly providers: SyncStore<CollectionState<ProviderConfigSnapshot, null>>;
  readonly toolSources: SyncStore<CollectionState<ToolSourceSnapshot, null>>;
  readonly toolGroups: SyncStore<CollectionState<ToolGroupState, ToolGroupsMeta>>;
  readonly permissions: SyncStore<CollectionState<PermissionRequest, PermissionSyncMeta>>;
  readonly routing: SyncStore<CollectionState<RoutingConfig, null>>;
  readonly recovery: SyncStore<CollectionState<LlmRecoveryStatus, null>>;
}

/** Opens the LLM settings slices on one synced store registry. */
export function openLlmSyncStores(
  registry: SyncedStoreRegistry,
  args: LlmSyncArgs = {},
): LlmSyncStores {
  return {
    providers: registry.store(llmSyncResources.providers, args),
    toolSources: registry.store(llmSyncResources.toolSources, args),
    toolGroups: registry.store(llmSyncResources.toolGroups, args),
    permissions: registry.store(llmSyncResources.permissions, args),
    routing: registry.store(llmSyncResources.routing, args),
    recovery: registry.store(llmSyncResources.recovery, args),
  };
}

export const LLM_SETTINGS_REQUEST_TYPE = 'llm.settings.request';
export const LLM_SETTINGS_RESPONSE_TYPE = 'llm.settings.response';

export const LLM_SETTINGS_ACTIONS = [
  'setProviderConfig',
  'removeProviderConfig',
  'setSecret',
  'clearSecret',
  'testProvider',
  'refreshCatalog',
  'setMcpServer',
  'testMcpServer',
  'refreshMcpCatalog',
  'setToolsEnabled',
  'setToolGroup',
  'setRouting',
  'setGrant',
  'setConsent',
  'setWebConfig',
  'respondToPermission',
  'getTask',
  'cancelTask',
] as const;
export type LlmSettingsAction = (typeof LLM_SETTINGS_ACTIONS)[number];

export type LlmSettingsSecretTarget = 'provider' | 'mcp';
export type LlmSettingsConsentName = 'web' | 'network' | 'host' | 'privateNetwork';

export type LlmSettingsSetGrantArgs =
  | { target: 'caller'; callerId: string; grants: CallerGrant[] }
  | { target: 'route'; routeKey: string; grants: ToolGrants }
  | { target: 'task'; taskId: string; grants: ToolGrants };

export interface LlmSettingsResults {
  setProviderConfig: { snapshot: ProviderConfigSnapshot };
  removeProviderConfig: { configId: string; removed: true };
  setSecret: {
    target: LlmSettingsSecretTarget;
    id: string;
    key: string;
    present: boolean;
    presence: Record<string, boolean>;
  };
  clearSecret: {
    target: LlmSettingsSecretTarget;
    id: string;
    key: string;
    present: false;
    presence: Record<string, boolean>;
  };
  testProvider: { snapshot: ProviderConfigSnapshot };
  refreshCatalog: { snapshot: ProviderConfigSnapshot };
  setMcpServer: { serverId: string; removed: boolean; snapshot: McpServerSnapshot | null };
  testMcpServer: { snapshot: McpServerSnapshot };
  refreshMcpCatalog: { snapshot: McpServerSnapshot };
  setToolsEnabled: { settings: ToolGroupsSettings };
  setToolGroup: { settings: ToolGroupsSettings };
  setRouting: { routing: RoutingConfig | null };
  setGrant:
    | { target: 'caller'; callerId: string; grants: CallerGrant[] }
    | { target: 'route'; routeKey: string; grants: ToolGrants }
    | { target: 'task'; taskId: string; grants: ToolGrants };
  setConsent: {
    consents: { web: boolean; network: boolean; host: boolean; privateNetwork: boolean };
  };
  setWebConfig: { snapshot: WebConfigSnapshot };
  respondToPermission: { resolution: PermissionResolution };
  getTask: { task: TaskRecord };
  cancelTask: { taskId: string; status: TaskStatus; cancelled: boolean };
}

/** Structured gateway error returned by `llm.settings.response`; transport failures stay SyncRpcError. */
export class LlmSettingsError extends Error {
  readonly envelope: LlmErrorEnvelope;

  constructor(envelope: LlmErrorEnvelope) {
    super(envelope.message);
    this.name = 'LlmSettingsError';
    this.envelope = envelope;
  }
}

export interface LlmSettingsClientOptions {
  requestIdFactory?: () => string;
  timeoutMs?: number;
}

let requestCounter = 0;

function defaultRequestId(): string {
  requestCounter += 1;
  return `llm-settings-${requestCounter}`;
}

function readErrorEnvelope(value: unknown): LlmErrorEnvelope | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  if (!('code' in value) || !('message' in value) || !('retryable' in value)) return null;
  if (!isLlmErrorCode(value.code) || typeof value.message !== 'string') return null;
  if (typeof value.retryable !== 'boolean') return null;
  const envelope: LlmErrorEnvelope = {
    code: value.code,
    message: value.message,
    retryable: value.retryable,
  };
  if ('domainCode' in value && typeof value.domainCode === 'string') {
    envelope.domainCode = value.domainCode;
  }
  if ('details' in value && typeof value.details === 'object' && value.details !== null) {
    const details: Record<string, string | number | boolean | null> = {};
    for (const [key, entry] of Object.entries(value.details)) {
      if (
        typeof entry === 'string' ||
        typeof entry === 'number' ||
        typeof entry === 'boolean' ||
        entry === null
      ) {
        details[key] = entry;
      }
    }
    envelope.details = details;
  }
  return envelope;
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new LlmSettingsError({
      code: 'invalid_request',
      message: `${label} must be a non-empty string`,
      retryable: false,
    });
  }
  return value;
}

function validatePermissionResponse(response: PermissionResponse): PermissionResponse {
  if (typeof response !== 'object' || response === null) {
    throw new LlmSettingsError({
      code: 'invalid_request',
      message: 'Permission response must be an object',
      retryable: false,
    });
  }
  const requestId = requireNonEmptyString(response.requestId, 'requestId');
  if (response.decision !== 'allow' && response.decision !== 'deny') {
    throw new LlmSettingsError({
      code: 'invalid_request',
      message: 'decision must be allow or deny',
      retryable: false,
    });
  }
  if (response.message !== undefined && typeof response.message !== 'string') {
    throw new LlmSettingsError({
      code: 'invalid_request',
      message: 'message must be a string',
      retryable: false,
    });
  }
  if (
    response.scope !== undefined &&
    response.scope !== 'once' &&
    response.scope !== 'task' &&
    response.scope !== 'route'
  ) {
    throw new LlmSettingsError({
      code: 'invalid_request',
      message: 'scope is invalid',
      retryable: false,
    });
  }
  return {
    requestId,
    decision: response.decision,
    ...(response.message !== undefined ? { message: response.message } : {}),
    ...(response.scope !== undefined ? { scope: response.scope } : {}),
  };
}

/** Typed settings command client over an injected SyncHost. */
export class LlmSettingsClient {
  private readonly host: SyncHost;
  private readonly requestIdFactory: () => string;
  private readonly timeoutMs: number | undefined;

  constructor(host: SyncHost, options: LlmSettingsClientOptions = {}) {
    this.host = host;
    this.requestIdFactory = options.requestIdFactory ?? defaultRequestId;
    this.timeoutMs = options.timeoutMs;
  }

  async request<A extends LlmSettingsAction>(
    action: A,
    args: unknown,
  ): Promise<LlmSettingsResults[A]> {
    const requestId = this.requestIdFactory();
    const message = { type: LLM_SETTINGS_REQUEST_TYPE, requestId, action, args };
    const raw = await this.host.request(message, LLM_SETTINGS_RESPONSE_TYPE, {
      requestId,
      ...(this.timeoutMs !== undefined ? { timeout: this.timeoutMs } : {}),
    });
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new LlmSettingsError({
        code: 'internal',
        message: 'Settings response is malformed',
        retryable: false,
      });
    }
    if ('requestId' in raw && typeof raw.requestId === 'string' && raw.requestId !== requestId) {
      throw new LlmSettingsError({
        code: 'internal',
        message: 'Settings response requestId does not match',
        retryable: false,
      });
    }
    if ('action' in raw && typeof raw.action === 'string' && raw.action !== action) {
      throw new LlmSettingsError({
        code: 'internal',
        message: 'Settings response action does not match',
        retryable: false,
      });
    }
    if ('error' in raw && raw.error !== null && raw.error !== undefined) {
      const envelope = readErrorEnvelope(raw.error);
      throw new LlmSettingsError(
        envelope ?? {
          code: 'internal',
          message: 'Settings response error is malformed',
          retryable: false,
        },
      );
    }
    if (!('result' in raw)) {
      throw new LlmSettingsError({
        code: 'internal',
        message: 'Settings response is missing a result',
        retryable: false,
      });
    }
    const result = raw.result as LlmSettingsResults[A];
    return result;
  }

  setProviderConfig(config: ProviderConfig): Promise<LlmSettingsResults['setProviderConfig']> {
    return this.request('setProviderConfig', { config });
  }

  removeProviderConfig(configId: string): Promise<LlmSettingsResults['removeProviderConfig']> {
    return this.request('removeProviderConfig', { configId });
  }

  setSecret(
    target: LlmSettingsSecretTarget,
    id: string,
    key: string,
    value: string,
  ): Promise<LlmSettingsResults['setSecret']> {
    return this.request('setSecret', { target, id, key, value });
  }

  clearSecret(
    target: LlmSettingsSecretTarget,
    id: string,
    key: string,
  ): Promise<LlmSettingsResults['clearSecret']> {
    return this.request('clearSecret', { target, id, key });
  }

  testProvider(configId: string): Promise<LlmSettingsResults['testProvider']> {
    return this.request('testProvider', { configId });
  }

  refreshCatalog(configId: string): Promise<LlmSettingsResults['refreshCatalog']> {
    return this.request('refreshCatalog', { configId });
  }

  setMcpServer(mutation: McpServerMutation): Promise<LlmSettingsResults['setMcpServer']> {
    return this.request('setMcpServer', { mutation });
  }

  testMcpServer(serverId: string): Promise<LlmSettingsResults['testMcpServer']> {
    return this.request('testMcpServer', { serverId });
  }

  refreshMcpCatalog(serverId: string): Promise<LlmSettingsResults['refreshMcpCatalog']> {
    return this.request('refreshMcpCatalog', { serverId });
  }

  setToolsEnabled(enabled: boolean): Promise<LlmSettingsResults['setToolsEnabled']> {
    return this.request('setToolsEnabled', { enabled });
  }

  setToolGroup(group: ToolGroup, enabled: boolean): Promise<LlmSettingsResults['setToolGroup']> {
    return this.request('setToolGroup', { group, enabled });
  }

  setRouting(routing: RoutingConfig | null): Promise<LlmSettingsResults['setRouting']> {
    return this.request('setRouting', { routing });
  }

  setGrant(args: LlmSettingsSetGrantArgs): Promise<LlmSettingsResults['setGrant']> {
    return this.request('setGrant', args);
  }

  setConsent(
    consent: LlmSettingsConsentName,
    enabled: boolean,
  ): Promise<LlmSettingsResults['setConsent']> {
    return this.request('setConsent', { consent, enabled });
  }

  setWebConfig(update: WebConfigUpdate): Promise<LlmSettingsResults['setWebConfig']> {
    return this.request('setWebConfig', { update });
  }

  async respondToPermission(
    response: PermissionResponse,
  ): Promise<LlmSettingsResults['respondToPermission']> {
    return this.request('respondToPermission', validatePermissionResponse(response));
  }

  getTask(taskId: string): Promise<LlmSettingsResults['getTask']> {
    return this.request('getTask', { taskId });
  }

  cancelTask(taskId: string): Promise<LlmSettingsResults['cancelTask']> {
    return this.request('cancelTask', { taskId });
  }
}

export function createLlmSettingsClient(
  host: SyncHost,
  options: LlmSettingsClientOptions = {},
): LlmSettingsClient {
  return new LlmSettingsClient(host, options);
}

export { SyncRpcError } from '../sync/index.js';
export { llmSyncResources } from '@ophinion/protocol/llm';
export type {
  CallerGrants,
  PermissionRequest,
  PermissionResponse,
  PermissionResolution,
  ProviderCapabilities,
  ProviderCatalog,
  ProviderConfig,
  ProviderConfigField,
  ProviderConfigSnapshot,
  ProviderStatus,
  Route,
  RoutingConfig,
  TaskRecord,
  TaskRequest,
  TaskStatus,
  TaskSubmitRequest,
  TaskSubmitResponse,
  ToolDefinition,
  ToolPolicy,
  ToolSourceSnapshot,
  WebConfigSnapshot,
} from '@ophinion/protocol/llm';
