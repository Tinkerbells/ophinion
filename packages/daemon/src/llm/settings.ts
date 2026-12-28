// Daemon LLM settings request handlers. Wire contract:
//   request type  `llm.settings.request`  payload `{ requestId, action, args }`
//   response type `llm.settings.response` payload `{ requestId, action, result, error }`
// Actions: setProviderConfig, setProviderModels, getProviderTypes, removeProviderConfig, setSecret,
// clearSecret, testProvider, refreshCatalog, setMcpServer, testMcpServer, refreshMcpCatalog,
// setToolsEnabled, setToolGroup, setRouting, setGrant, setConsent, setWebConfig,
// respondToPermission, submitTask, getTask, cancelTask, updateChatSession, forkChatSession,
// deleteChatSession, studyAction, exerciseAction, getActiveStudyStep, getTutorAccess,
// setTutorAccess, tutorProgramAction, submitProgramGeneration,
// getProgramGeneration, listProgramGenerations, cancelProgramGeneration,
// applyProgramGeneration, rejectProgramGeneration.
// Secrets are write-only; results, errors, logs and sync projections carry presence booleans only.

import {
  CALLER_GRANTS,
  ChatSessionDeleteSchema,
  ChatSessionForkSchema,
  ChatSessionUpdateSchema,
  ChatTurnTutorSchema,
  ExerciseActionSchema,
  ExerciseResultSchema,
  GetTutorAccessArgsSchema,
  SetTutorAccessArgsSchema,
  TutorProgramActionSchema,
  type GetTutorAccessArgs,
  type SetTutorAccessArgs,
  type TutorAccess,
  type TutorProgramAction,
  type TutorProgramReview,
  HARNESS_PERMISSION_TIERS,
  LLM_CALLER_ID_MAX_LENGTH,
  LLM_ERROR_MESSAGE_MAX_LENGTH,
  LLM_ID_MAX_LENGTH,
  LLM_KEY_MAX_LENGTH,
  LLM_MCP_SECRETS_MAX_KEYS,
  LLM_PERMISSION_MESSAGE_MAX_LENGTH,
  LLM_SECRET_VALUE_MAX_LENGTH,
  LLM_TOOL_LIST_MAX_COUNT,
  LLM_TOOL_NAME_MAX_LENGTH,
  TOOL_GROUPS,
  createLlmErrorEnvelope,
  isLlmErrorCode,
  type CallerGrant,
  type CatalogModel,
  type ChatSessionDelete,
  type ChatSessionDeleteResult,
  type ChatSessionFork,
  type ChatSessionSummary,
  type ChatSessionUpdate,
  type ExerciseAction,
  type ExerciseResult,
  type GetActiveStudyStepArgs,
  type JsonSchema,
  type LlmErrorCode,
  type LlmErrorEnvelope,
  type McpServerCatalog,
  type McpServerConfig,
  type McpServerMutation,
  type McpServerSnapshot,
  type PermissionResolution,
  type PermissionResponse,
  type ProviderCatalog,
  type ProviderConfig,
  type ProviderConfigSnapshot,
  type ProviderModelCuration,
  type ProviderTypesResult,
  type RoutingConfig,
  type TaskCancelRequest,
  type TaskRecord,
  type TaskStatus,
  type TaskSubmitRequest,
  type TaskSubmitResponse,
  type ToolDefinition,
  type ToolGrants,
  type ToolGroup,
  type ToolGroupsSettings,
  type StudyAction,
  type StudyResult,
  type ToolSourceSnapshot,
  type WebConfigSnapshot,
  type WebConfigUpdate,
} from '@ophinion/protocol/llm';
import {
  ProgramGenerationIdArgsSchema,
  ProgramGenerationListArgsSchema,
  ProgramGenerationRequestSchema,
  type ProgramGenerationListResult,
  type ProgramGenerationRecord,
  type ProgramGenerationRequest,
} from '@ophinion/protocol/program';
import type { ChatSessionCoordinator } from './chat-coordinator.js';
import { ChatStoreError } from './chat-store.js';
import { ConfigStore, ConfigStoreError, validateMcpServerConfig } from './config.js';
import { GatewayError, boundedDiagnostic, type SafeLogger } from './errors.js';
import {
  EXERCISE_GENERATION_CALLER_ID,
  EXERCISE_GENERATION_PURPOSE,
  GrantStore,
  GrantStoreError,
  type ConsentName,
  type ConsentSettings,
} from './grants.js';
import { McpOperationError, type McpServerEntry } from './mcp.js';
import { PermissionEngine } from './permissions.js';
import {
  MAX_PROVIDER_REGISTRATIONS,
  ProviderRegistry,
  ProviderRegistryError,
  parseProviderConfigValue,
  providerConfigFingerprint,
} from './registry.js';
import { validateRoutingConfig, type RoutingEnvironment } from './routing.js';
import { SecretStore, SecretStoreError, mcpSecretKey, providerSecretKey } from './secrets.js';
import type { LlmSyncProjections } from './sync-projection.js';
import type { TaskQueue } from './task-queue.js';
import type { TaskStore } from './task-store.js';

export const LLM_SETTINGS_REQUEST_TYPE = 'llm.settings.request';
export const LLM_SETTINGS_RESPONSE_TYPE = 'llm.settings.response';
/** Caller identity used by authenticated local runtime clients on the command surface. */
export const LOCAL_RUNTIME_CALLER_ID = 'local';

export const LLM_SETTINGS_ACTIONS = [
  'setProviderConfig',
  'setProviderModels',
  'getProviderTypes',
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
  'submitTask',
  'getTask',
  'cancelTask',
  'updateChatSession',
  'forkChatSession',
  'deleteChatSession',
  'studyAction',
  'exerciseAction',
  'getActiveStudyStep',
  'getTutorAccess',
  'setTutorAccess',
  'tutorProgramAction',
  'submitProgramGeneration',
  'getProgramGeneration',
  'listProgramGenerations',
  'cancelProgramGeneration',
  'applyProgramGeneration',
  'rejectProgramGeneration',
] as const;
export type LlmSettingsAction = (typeof LLM_SETTINGS_ACTIONS)[number];

const ADMIN_ONLY_SETTINGS_ACTIONS: Readonly<Record<LlmSettingsAction, boolean>> = {
  setProviderConfig: true,
  setProviderModels: true,
  getProviderTypes: false,
  removeProviderConfig: true,
  setSecret: true,
  clearSecret: true,
  testProvider: true,
  refreshCatalog: true,
  setMcpServer: true,
  testMcpServer: true,
  refreshMcpCatalog: true,
  setToolsEnabled: true,
  setToolGroup: true,
  setRouting: true,
  setGrant: true,
  setConsent: true,
  setWebConfig: true,
  respondToPermission: false,
  submitTask: true,
  getTask: false,
  cancelTask: false,
  updateChatSession: true,
  forkChatSession: true,
  deleteChatSession: true,
  studyAction: true,
  exerciseAction: true,
  getActiveStudyStep: true,
  getTutorAccess: true,
  setTutorAccess: true,
  tutorProgramAction: true,
  submitProgramGeneration: true,
  getProgramGeneration: true,
  listProgramGenerations: true,
  cancelProgramGeneration: true,
  applyProgramGeneration: true,
  rejectProgramGeneration: true,
};

export type LlmSettingsSecretTarget = 'provider' | 'mcp';

export type LlmSettingsSetGrantArgs =
  | { target: 'caller'; callerId: string; grants: CallerGrant[] }
  | { target: 'route'; routeKey: string; grants: ToolGrants }
  | { target: 'task'; taskId: string; grants: ToolGrants };

export interface LlmSettingsRequestBase<A extends LlmSettingsAction, Args> {
  requestId: string;
  action: A;
  args: Args;
}

export type LlmSettingsRequest =
  | LlmSettingsRequestBase<'setProviderConfig', { config: ProviderConfig }>
  | LlmSettingsRequestBase<'setProviderModels', { configId: string; models: ProviderModelCuration }>
  | LlmSettingsRequestBase<'getProviderTypes', { types?: string[] }>
  | LlmSettingsRequestBase<'removeProviderConfig', { configId: string }>
  | LlmSettingsRequestBase<
      'setSecret',
      { target: LlmSettingsSecretTarget; id: string; key: string; value: string }
    >
  | LlmSettingsRequestBase<
      'clearSecret',
      { target: LlmSettingsSecretTarget; id: string; key: string }
    >
  | LlmSettingsRequestBase<'testProvider', { configId: string }>
  | LlmSettingsRequestBase<'refreshCatalog', { configId: string }>
  | LlmSettingsRequestBase<'setMcpServer', { mutation: McpServerMutation }>
  | LlmSettingsRequestBase<'testMcpServer', { serverId: string }>
  | LlmSettingsRequestBase<'refreshMcpCatalog', { serverId: string }>
  | LlmSettingsRequestBase<'setToolsEnabled', { enabled: boolean }>
  | LlmSettingsRequestBase<'setToolGroup', { group: ToolGroup; enabled: boolean }>
  | LlmSettingsRequestBase<'setRouting', { routing: RoutingConfig | null }>
  | LlmSettingsRequestBase<'setGrant', LlmSettingsSetGrantArgs>
  | LlmSettingsRequestBase<'setConsent', { consent: ConsentName; enabled: boolean }>
  | LlmSettingsRequestBase<'setWebConfig', { update: WebConfigUpdate }>
  | LlmSettingsRequestBase<'respondToPermission', PermissionResponse>
  | LlmSettingsRequestBase<'submitTask', TaskSubmitRequest>
  | LlmSettingsRequestBase<'getTask', { taskId: string }>
  | LlmSettingsRequestBase<'cancelTask', TaskCancelRequest>
  | LlmSettingsRequestBase<'updateChatSession', ChatSessionUpdate>
  | LlmSettingsRequestBase<'forkChatSession', ChatSessionFork>
  | LlmSettingsRequestBase<'deleteChatSession', ChatSessionDelete>
  | LlmSettingsRequestBase<'studyAction', StudyAction>
  | LlmSettingsRequestBase<'exerciseAction', ExerciseAction>
  | LlmSettingsRequestBase<'getActiveStudyStep', GetActiveStudyStepArgs>
  | LlmSettingsRequestBase<'getTutorAccess', GetTutorAccessArgs>
  | LlmSettingsRequestBase<'setTutorAccess', SetTutorAccessArgs>
  | LlmSettingsRequestBase<'tutorProgramAction', TutorProgramAction>
  | LlmSettingsRequestBase<'submitProgramGeneration', ProgramGenerationRequest>
  | LlmSettingsRequestBase<'getProgramGeneration', { generationId: string }>
  | LlmSettingsRequestBase<'listProgramGenerations', { limit?: number }>
  | LlmSettingsRequestBase<'cancelProgramGeneration', { generationId: string }>
  | LlmSettingsRequestBase<'applyProgramGeneration', { generationId: string }>
  | LlmSettingsRequestBase<'rejectProgramGeneration', { generationId: string }>;

export interface LlmSettingsResults {
  setProviderConfig: { snapshot: ProviderConfigSnapshot };
  setProviderModels: { snapshot: ProviderConfigSnapshot };
  getProviderTypes: ProviderTypesResult;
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
  setConsent: { consents: ConsentSettings };
  setWebConfig: { snapshot: WebConfigSnapshot };
  respondToPermission: { resolution: PermissionResolution };
  submitTask: TaskSubmitResponse;
  getTask: { task: TaskRecord };
  cancelTask: { taskId: string; status: TaskStatus; cancelled: boolean };
  updateChatSession: ChatSessionSummary;
  forkChatSession: ChatSessionSummary;
  deleteChatSession: ChatSessionDeleteResult;
  studyAction: StudyResult;
  exerciseAction: ExerciseResult;
  getActiveStudyStep: StudyResult;
  getTutorAccess: TutorAccess;
  setTutorAccess: TutorAccess;
  tutorProgramAction: TutorProgramReview;
  submitProgramGeneration: ProgramGenerationRecord;
  getProgramGeneration: ProgramGenerationRecord;
  listProgramGenerations: ProgramGenerationListResult;
  cancelProgramGeneration: ProgramGenerationRecord;
  applyProgramGeneration: ProgramGenerationRecord;
  rejectProgramGeneration: ProgramGenerationRecord;
}

export interface LlmSettingsResponse {
  requestId: string;
  action?: LlmSettingsAction;
  result: unknown;
  error: LlmErrorEnvelope | null;
}

export interface LlmSettingsContext {
  callerId?: string;
  /** Explicit administrative seam; bypasses caller-ownership checks. */
  admin?: boolean;
}

export interface LlmSettingsMcpPort {
  upsertServer(entry: McpServerEntry): Promise<void>;
  removeServer(serverId: string): Promise<void>;
  getSnapshot(serverId: string): McpServerSnapshot | undefined;
  listSnapshots(): McpServerSnapshot[];
  refreshCatalog(serverId: string, options?: { signal?: AbortSignal }): Promise<McpServerCatalog>;
}

export interface LlmSettingsTaskPort {
  getTask(taskId: string): TaskRecord | undefined | Promise<TaskRecord | undefined>;
  cancelTask(taskId: string): Promise<boolean> | boolean;
  resolvePermission?(resolution: PermissionResolution): void | Promise<void>;
}

export interface LlmSettingsStudyPort {
  studyAction(action: unknown): Promise<StudyResult>;
  getActiveStudyStep(args: unknown): Promise<StudyResult>;
}

export interface LlmSettingsExercisePort {
  exerciseAction(args: ExerciseAction): Promise<ExerciseResult>;
}

export interface LlmSettingsProgramGenerationPort {
  submit(callerId: string, request: ProgramGenerationRequest): Promise<ProgramGenerationRecord>;
  get(callerId: string, generationId: string): Promise<ProgramGenerationRecord>;
  list(callerId: string, limit?: number): Promise<ProgramGenerationListResult>;
  cancel(callerId: string, generationId: string): Promise<ProgramGenerationRecord>;
  apply(callerId: string, generationId: string): Promise<ProgramGenerationRecord>;
  reject(callerId: string, generationId: string): Promise<ProgramGenerationRecord>;
}

export interface LlmSettingsDeps {
  configStore: ConfigStore;
  secrets: SecretStore;
  registry: ProviderRegistry;
  grants: GrantStore;
  permissions: PermissionEngine;
  mcp: LlmSettingsMcpPort;
  projections: LlmSyncProjections;
  chat?: Pick<ChatSessionCoordinator, 'update' | 'fork' | 'delete' | 'stop'>;
  study?: LlmSettingsStudyPort;
  exercise?: LlmSettingsExercisePort;
  tutor?: {
    get(modelId: string): TutorAccess;
    set(modelId: string, enabled: boolean, discoverWidgets?: boolean): Promise<TutorAccess>;
    removeProvider(configId: string): Promise<void>;
    action(callerId: string, args: TutorProgramAction): Promise<TutorProgramReview>;
  };
  tasks?: LlmSettingsTaskPort;
  taskQueue?: Pick<TaskQueue, 'getTask' | 'cancel' | 'resolvePermission'>;
  taskStore?: Pick<TaskStore, 'get' | 'resolvePermission'>;
  cancelTask?: (taskId: string) => Promise<boolean> | boolean;
  submitTask?: (
    callerId: string,
    request: TaskSubmitRequest,
  ) => Promise<TaskSubmitResponse> | TaskSubmitResponse;
  programGeneration?: LlmSettingsProgramGenerationPort;
  onPermissionResolved?: (resolution: PermissionResolution) => void | Promise<void>;
  listToolDefinitions?: () => readonly ToolDefinition[] | Promise<readonly ToolDefinition[]>;
  webTools?: {
    updateConfig(config: import('@ophinion/protocol/llm').WebConfigSnapshot): void;
  };
  reportError?: (error: unknown, context: string) => void;
  logger?: SafeLogger;
  /** Stable non-secret daemon identity exposed alongside provider type metadata. */
  daemonId?: string;
}

const INTERNAL_MESSAGE = 'The settings request could not be completed.';
const ACTION_SET = new Set<string>(LLM_SETTINGS_ACTIONS);
const CONSENT_NAMES = ['web', 'network', 'host', 'privateNetwork'] as const;
const SCOPE_SET = new Set(['once', 'task', 'route']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rejectUnknownKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      throw new GatewayError({
        code: 'invalid_request',
        message: `${label} field ${key} is not supported`,
      });
    }
  }
}

function readString(
  record: Record<string, unknown>,
  key: string,
  maxLength: number,
  label = key,
): string {
  const value = record[key];
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    throw new GatewayError({ code: 'invalid_request', message: `${label} is invalid` });
  }
  return value;
}

function readBoolean(record: Record<string, unknown>, key: string): boolean {
  const value = record[key];
  if (typeof value !== 'boolean') {
    throw new GatewayError({ code: 'invalid_request', message: `${key} must be a boolean` });
  }
  return value;
}

function readSecretValue(record: Record<string, unknown>, key = 'value'): string {
  const value = record[key];
  if (typeof value !== 'string' || value.length > LLM_SECRET_VALUE_MAX_LENGTH) {
    throw new GatewayError({ code: 'invalid_request', message: `${key} is malformed or too long` });
  }
  return value;
}

function parseRequest(request: unknown): {
  requestId: string;
  action: LlmSettingsAction;
  args: Record<string, unknown>;
} {
  if (!isRecord(request)) {
    throw new GatewayError({
      code: 'invalid_request',
      message: 'Settings request must be an object',
    });
  }
  rejectUnknownKeys(request, ['requestId', 'action', 'args', 'type'], 'request');
  if (request.type !== undefined && request.type !== LLM_SETTINGS_REQUEST_TYPE) {
    throw new GatewayError({
      code: 'invalid_request',
      message: 'Unsupported settings request type',
    });
  }
  const requestId = readString(request, 'requestId', LLM_ID_MAX_LENGTH, 'requestId');
  const action = readString(request, 'action', LLM_ID_MAX_LENGTH, 'action');
  if (!ACTION_SET.has(action)) {
    throw new GatewayError({
      code: 'invalid_request',
      message: `Unknown settings action ${action}`,
    });
  }
  if (!isRecord(request.args)) {
    throw new GatewayError({ code: 'invalid_request', message: 'args must be an object' });
  }
  return { requestId, action: action as LlmSettingsAction, args: request.args };
}

function cloneMcpServer(server: McpServerConfig): McpServerConfig {
  const filter = server.filter
    ? {
        ...(server.filter.allow !== undefined ? { allow: [...server.filter.allow] } : {}),
        ...(server.filter.deny !== undefined ? { deny: [...server.filter.deny] } : {}),
      }
    : undefined;
  const base = {
    id: server.id,
    label: server.label,
    enabled: server.enabled,
    ...(filter !== undefined ? { filter } : {}),
  };
  if (server.transport === 'stdio') {
    return {
      ...base,
      transport: 'stdio',
      command: server.command,
      args: [...server.args],
      ...(server.cwd !== undefined ? { cwd: server.cwd } : {}),
      envKeys: [...server.envKeys],
    };
  }
  return { ...base, transport: 'http', url: server.url, headerNames: [...server.headerNames] };
}

function cloneModelCuration(curation: ProviderModelCuration): ProviderModelCuration {
  return {
    manual: curation.manual.map((model) => ({
      id: model.id,
      ...(model.label !== undefined ? { label: model.label } : {}),
      ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
      ...(model.maxOutputTokens !== undefined ? { maxOutputTokens: model.maxOutputTokens } : {}),
      ...(model.supportsTools !== undefined ? { supportsTools: model.supportsTools } : {}),
      ...(model.supportsStructuredOutput !== undefined
        ? { supportsStructuredOutput: model.supportsStructuredOutput }
        : {}),
      ...(model.supportsVision !== undefined ? { supportsVision: model.supportsVision } : {}),
      ...(model.thinkingOptions !== undefined
        ? { thinkingOptions: [...model.thinkingOptions] }
        : {}),
      ...(model.pricing !== undefined ? { pricing: { ...model.pricing } } : {}),
    })),
    hidden: [...curation.hidden],
  };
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

function sanitizeProviderSnapshot(
  snapshot: ProviderConfigSnapshot,
  secretFields: readonly string[],
  presence: Record<string, boolean>,
  redact: (text: string) => string,
): ProviderConfigSnapshot {
  const settings: ProviderConfigSnapshot['settings'] = {};
  const secretKeys = new Set(secretFields);
  for (const [key, value] of Object.entries(snapshot.settings)) {
    if (!secretKeys.has(key)) settings[key] = value;
  }
  const diagnostic =
    snapshot.diagnostic !== undefined
      ? boundedDiagnostic(redact(snapshot.diagnostic), [])
      : undefined;
  const statusDiagnostic =
    snapshot.status.diagnostic !== undefined
      ? boundedDiagnostic(redact(snapshot.status.diagnostic), [])
      : undefined;
  const catalog: ProviderCatalog = {
    models: snapshot.catalog.models.map(cloneCatalogModel),
    ...(snapshot.catalog.fetchedAt !== undefined ? { fetchedAt: snapshot.catalog.fetchedAt } : {}),
    ...(snapshot.catalog.stale !== undefined ? { stale: snapshot.catalog.stale } : {}),
  };
  return {
    id: snapshot.id,
    type: snapshot.type,
    label: snapshot.label,
    enabled: snapshot.enabled,
    settings,
    tools: {
      enabled: snapshot.tools.enabled,
      disabledTools: [...snapshot.tools.disabledTools],
    },
    ...(snapshot.models !== undefined ? { models: cloneModelCuration(snapshot.models) } : {}),
    ...(snapshot.updatedAt !== undefined ? { updatedAt: snapshot.updatedAt } : {}),
    status: {
      state: snapshot.status.state,
      ...(statusDiagnostic !== undefined ? { diagnostic: statusDiagnostic } : {}),
    },
    ...(diagnostic !== undefined ? { diagnostic } : {}),
    capabilities: {
      ...snapshot.capabilities,
      toolCategories: [...snapshot.capabilities.toolCategories],
      permissionTiers: [...snapshot.capabilities.permissionTiers],
    },
    catalog,
    consents: { hostTools: snapshot.consents.hostTools, network: snapshot.consents.network },
    secretPresence: { ...presence },
  };
}

function sanitizeMcpSnapshot(
  snapshot: McpServerSnapshot,
  presence: Record<string, boolean>,
  redact: (text: string) => string,
): McpServerSnapshot {
  const diagnostic =
    snapshot.diagnostic !== undefined
      ? boundedDiagnostic(redact(snapshot.diagnostic), [])
      : undefined;
  const common = {
    id: snapshot.id,
    label: snapshot.label,
    enabled: snapshot.enabled,
    ...(snapshot.filter
      ? {
          filter: {
            ...(snapshot.filter.allow !== undefined ? { allow: [...snapshot.filter.allow] } : {}),
            ...(snapshot.filter.deny !== undefined ? { deny: [...snapshot.filter.deny] } : {}),
          },
        }
      : {}),
    status: snapshot.status,
    ...(diagnostic !== undefined ? { diagnostic } : {}),
    catalogStale: snapshot.catalogStale,
    tools: snapshot.tools.map((tool) => ({
      name: tool.name,
      ...(tool.title !== undefined ? { title: tool.title } : {}),
      description: tool.description,
      inputSchema: JSON.parse(JSON.stringify(tool.inputSchema)) as JsonSchema,
    })),
    secretPresence: { ...presence },
  };
  if (snapshot.transport === 'stdio') {
    return {
      ...common,
      transport: 'stdio',
      command: snapshot.command,
      args: [...snapshot.args],
      ...(snapshot.cwd !== undefined ? { cwd: snapshot.cwd } : {}),
      envKeys: [...snapshot.envKeys],
    };
  }
  return {
    ...common,
    transport: 'http',
    url: snapshot.url,
    headerNames: [...snapshot.headerNames],
  };
}

function sanitizeToolDefinition(tool: ToolDefinition): ToolDefinition {
  let source = tool.source;
  if (tool.source.kind === 'plugin') {
    source = { kind: 'plugin', pluginId: tool.source.pluginId };
  } else if (tool.source.kind === 'mcp') {
    source = { kind: 'mcp', serverId: tool.source.serverId };
  }
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    source,
    group: tool.group,
    category: tool.category,
    requiredGrant: tool.requiredGrant,
    ...(tool.outputSchema !== undefined ? { outputSchema: tool.outputSchema } : {}),
  };
}

/** Validates bounded ToolGrants input without silently widening or dropping unknown fields. */
// eslint-disable-next-line sonarjs/cognitive-complexity
function validateToolGrantsShape(value: unknown, label: string): ToolGrants {
  if (!isRecord(value)) {
    throw new GatewayError({ code: 'invalid_request', message: `${label} must be an object` });
  }
  rejectUnknownKeys(
    value,
    ['web', 'network', 'mcpServers', 'coreTools', 'pluginTools', 'harnessTier', 'hostConsent'],
    label,
  );
  for (const key of ['web', 'network', 'hostConsent']) {
    if (value[key] !== undefined && typeof value[key] !== 'boolean') {
      throw new GatewayError({
        code: 'invalid_request',
        message: `${label}.${key} must be a boolean`,
      });
    }
  }
  if (value.harnessTier !== undefined) {
    if (
      typeof value.harnessTier !== 'string' ||
      !(HARNESS_PERMISSION_TIERS as readonly string[]).includes(value.harnessTier) ||
      value.harnessTier === 'no_tools'
    ) {
      throw new GatewayError({
        code: 'invalid_request',
        message: `${label}.harnessTier is invalid`,
      });
    }
  }
  if (value.coreTools !== undefined && typeof value.coreTools !== 'boolean') {
    if (
      !Array.isArray(value.coreTools) ||
      value.coreTools.length > LLM_TOOL_LIST_MAX_COUNT ||
      !value.coreTools.every(
        (name) =>
          typeof name === 'string' && name.length > 0 && name.length <= LLM_TOOL_NAME_MAX_LENGTH,
      )
    ) {
      throw new GatewayError({ code: 'invalid_request', message: `${label}.coreTools is invalid` });
    }
  }
  for (const mapKey of ['mcpServers', 'pluginTools'] as const) {
    const map = value[mapKey];
    if (map === undefined) continue;
    if (!isRecord(map) || Object.keys(map).length > LLM_TOOL_LIST_MAX_COUNT) {
      throw new GatewayError({ code: 'invalid_request', message: `${label}.${mapKey} is invalid` });
    }
    for (const [id, grant] of Object.entries(map)) {
      if (id.length === 0 || id.length > LLM_ID_MAX_LENGTH || !isRecord(grant)) {
        throw new GatewayError({
          code: 'invalid_request',
          message: `${label}.${mapKey} is invalid`,
        });
      }
      rejectUnknownKeys(grant, ['enabled', 'allowedTools', 'deniedTools'], `${label}.${mapKey}`);
      if (typeof grant.enabled !== 'boolean') {
        throw new GatewayError({
          code: 'invalid_request',
          message: `${label}.${mapKey}.enabled must be a boolean`,
        });
      }
      for (const listKey of ['allowedTools', 'deniedTools']) {
        const list = grant[listKey];
        if (list === undefined) continue;
        if (
          !Array.isArray(list) ||
          list.length > LLM_TOOL_LIST_MAX_COUNT ||
          !list.every(
            (name) =>
              typeof name === 'string' &&
              name.length > 0 &&
              name.length <= LLM_TOOL_NAME_MAX_LENGTH,
          )
        ) {
          throw new GatewayError({
            code: 'invalid_request',
            message: `${label}.${mapKey}.${listKey} is invalid`,
          });
        }
      }
    }
  }
  return value as ToolGrants;
}

function mapErrorMessage(error: unknown, secrets: SecretStore): string {
  const raw = error instanceof Error ? error.message : 'Settings failure';
  return boundedDiagnostic(secrets.redact(raw), []).slice(0, LLM_ERROR_MESSAGE_MAX_LENGTH);
}

// eslint-disable-next-line sonarjs/cognitive-complexity
function mapSettingsError(error: unknown, deps: LlmSettingsDeps): LlmErrorEnvelope {
  const redact = (text: string): string => boundedDiagnostic(deps.secrets.redact(text), []);
  if (error instanceof ChatStoreError) {
    const messages = {
      conflict: 'Chat session is busy or has changed',
      invalid_request: 'Invalid chat session request',
      internal: 'Chat storage is unavailable',
      not_found: 'Chat session or message was not found',
    };
    return createLlmErrorEnvelope({ code: error.code, message: messages[error.code] });
  }
  if (error instanceof GatewayError) {
    const envelope = error.toEnvelope();
    return createLlmErrorEnvelope({
      code: envelope.code,
      message: redact(envelope.message).slice(0, LLM_ERROR_MESSAGE_MAX_LENGTH),
      retryable: envelope.retryable,
      ...(envelope.domainCode !== undefined ? { domainCode: envelope.domainCode } : {}),
      ...(envelope.details !== undefined ? { details: envelope.details } : {}),
    });
  }
  if (error instanceof ProviderRegistryError) {
    const issue = error.issues?.[0];
    const message = issue?.message ?? error.message;
    const code: LlmErrorCode = error.code;
    return createLlmErrorEnvelope({
      code,
      message: redact(message).slice(0, LLM_ERROR_MESSAGE_MAX_LENGTH),
      ...(issue
        ? {
            details: {
              field: issue.field.slice(0, 64),
              issueCode: issue.code.slice(0, 64),
              issueCount: error.issues?.length ?? 1,
            },
          }
        : {}),
    });
  }
  if (error instanceof ConfigStoreError) {
    if (
      error.code === 'invalid_request' ||
      error.code === 'not_found' ||
      error.code === 'too_large'
    ) {
      return createLlmErrorEnvelope({
        code: error.code,
        message: redact(error.message).slice(0, LLM_ERROR_MESSAGE_MAX_LENGTH),
      });
    }
    return createLlmErrorEnvelope({
      code: 'internal',
      message: error.code.startsWith('secret')
        ? 'Secret storage is unavailable'
        : 'LLM configuration storage failed',
    });
  }
  if (error instanceof SecretStoreError) {
    if (error.code === 'too_large') {
      return createLlmErrorEnvelope({ code: 'too_large', message: 'Secret storage limit reached' });
    }
    if (error.code === 'invalid_key' || error.code === 'invalid_value') {
      return createLlmErrorEnvelope({ code: 'invalid_request', message: redact(error.message) });
    }
    return createLlmErrorEnvelope({ code: 'internal', message: 'Secret storage is unavailable' });
  }
  if (error instanceof GrantStoreError) {
    return createLlmErrorEnvelope({
      code: error.code,
      message: redact(error.message).slice(0, LLM_ERROR_MESSAGE_MAX_LENGTH),
    });
  }
  if (error instanceof McpOperationError) {
    return createLlmErrorEnvelope({
      code: error.code,
      message: redact(error.message).slice(0, LLM_ERROR_MESSAGE_MAX_LENGTH),
      retryable: error.retryable,
    });
  }
  if (error instanceof Error && 'code' in error && isLlmErrorCode(error.code)) {
    return createLlmErrorEnvelope({
      code: error.code,
      message: redact(mapErrorMessage(error, deps.secrets)).slice(0, LLM_ERROR_MESSAGE_MAX_LENGTH),
    });
  }
  return createLlmErrorEnvelope({ code: 'internal', message: INTERNAL_MESSAGE });
}

function reportSafeFailure(
  deps: LlmSettingsDeps,
  action: string,
  envelope: LlmErrorEnvelope,
): void {
  deps.logger?.warn('llm.settings.failed', {
    action,
    code: envelope.code,
    retryable: envelope.retryable,
  });
  deps.reportError?.(
    new Error(`${action}: ${envelope.code}: ${envelope.message}`),
    `llm.settings:${action}`,
  );
}

function providerSecretFields(deps: LlmSettingsDeps, config: ProviderConfig): string[] {
  const registration = deps.registry.getType(config.type);
  if (!registration) return [];
  return registration.configFields
    .filter((field) => field.kind === 'secret')
    .map((field) => field.key);
}

async function providerPresence(
  deps: LlmSettingsDeps,
  configId: string,
  fields: readonly string[],
): Promise<Record<string, boolean>> {
  const presence: Record<string, boolean> = {};
  for (const field of fields) {
    presence[field] = (await deps.secrets.get(providerSecretKey(configId, field))) !== null;
  }
  return presence;
}

function mcpDeclaredKeys(server: McpServerConfig): string[] {
  return server.transport === 'stdio' ? [...server.envKeys] : [...server.headerNames];
}

async function mcpPresence(
  deps: LlmSettingsDeps,
  serverId: string,
  keys: readonly string[],
): Promise<Record<string, boolean>> {
  const presence: Record<string, boolean> = {};
  for (const key of keys) {
    presence[key] = (await deps.secrets.get(mcpSecretKey(serverId, key))) !== null;
  }
  return presence;
}

async function mcpSecretEntry(
  deps: LlmSettingsDeps,
  config: McpServerConfig,
): Promise<McpServerEntry> {
  const secrets: Record<string, string> = {};
  const presence = await mcpPresence(deps, config.id, mcpDeclaredKeys(config));
  for (const key of mcpDeclaredKeys(config)) {
    const value = await deps.secrets.get(mcpSecretKey(config.id, key));
    if (value !== null) secrets[key] = value;
  }
  return { config, secrets, secretPresence: presence };
}

async function buildProviderSnapshot(
  deps: LlmSettingsDeps,
  configId: string,
  options?: { refreshCatalog?: boolean; probe?: boolean },
): Promise<ProviderConfigSnapshot> {
  let config = await deps.configStore.getProvider(configId);
  if (config === null) {
    const registered = deps.registry.getConfig(configId);
    if (registered === null) {
      throw new GatewayError({ code: 'not_found', message: `Provider ${configId} was not found` });
    }
    config = registered;
  }
  if (deps.registry.getConfig(configId) === null) {
    deps.registry.upsertConfig(config);
  }
  const fields = providerSecretFields(deps, config);
  const presence = await providerPresence(deps, configId, fields);
  const snapshot = await deps.registry.getSnapshot(configId, options);
  return sanitizeProviderSnapshot(snapshot, fields, presence, (text) => deps.secrets.redact(text));
}

async function buildMcpSnapshot(
  deps: LlmSettingsDeps,
  serverId: string,
): Promise<McpServerSnapshot> {
  const config = await deps.configStore.getMcpServer(serverId);
  if (config === null) {
    throw new GatewayError({ code: 'not_found', message: `MCP server ${serverId} was not found` });
  }
  let snapshot = deps.mcp.getSnapshot(serverId);
  if (snapshot === undefined) {
    await deps.mcp.upsertServer(await mcpSecretEntry(deps, config));
    snapshot = deps.mcp.getSnapshot(serverId);
  }
  const presence = await mcpPresence(deps, serverId, mcpDeclaredKeys(config));
  if (snapshot === undefined) {
    const base = {
      id: config.id,
      label: config.label,
      enabled: config.enabled,
      ...(config.filter ? { filter: config.filter } : {}),
      status: config.enabled ? ('unknown' as const) : ('disabled' as const),
      catalogStale: false,
      tools: [],
      secretPresence: presence,
    };
    snapshot =
      config.transport === 'stdio'
        ? {
            ...base,
            transport: 'stdio',
            command: config.command,
            args: [...config.args],
            ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
            envKeys: [...config.envKeys],
          }
        : {
            ...base,
            transport: 'http',
            url: config.url,
            headerNames: [...config.headerNames],
          };
  }
  return sanitizeMcpSnapshot(snapshot, presence, (text) => deps.secrets.redact(text));
}

async function publishProviderSnapshot(
  deps: LlmSettingsDeps,
  configId: string,
  options?: { refreshCatalog?: boolean; probe?: boolean },
): Promise<ProviderConfigSnapshot> {
  const snapshot = await buildProviderSnapshot(deps, configId, options);
  await deps.registry.flushCache();
  await deps.projections.setProvider({}, snapshot);
  return snapshot;
}

async function buildOfflineProviderSnapshot(
  deps: LlmSettingsDeps,
  configId: string,
): Promise<ProviderConfigSnapshot> {
  let config = await deps.configStore.getProvider(configId);
  if (config === null) {
    const registered = deps.registry.getConfig(configId);
    if (registered === null) {
      throw new GatewayError({ code: 'not_found', message: `Provider ${configId} was not found` });
    }
    config = registered;
  }
  if (deps.registry.getConfig(configId) === null) deps.registry.upsertConfig(config);
  const fields = providerSecretFields(deps, config);
  const presence = await providerPresence(deps, configId, fields);
  const restored = await deps.registry.getSnapshot(configId, { probe: false });
  const consents = deps.grants.getConsents();
  const snapshot: ProviderConfigSnapshot = {
    ...restored,
    consents: { hostTools: consents.host, network: consents.network },
    secretPresence: {},
  };
  return sanitizeProviderSnapshot(snapshot, fields, presence, (text) => deps.secrets.redact(text));
}

async function publishOfflineProviderSnapshot(
  deps: LlmSettingsDeps,
  configId: string,
): Promise<ProviderConfigSnapshot> {
  const snapshot = await buildOfflineProviderSnapshot(deps, configId);
  await deps.projections.setProvider({}, snapshot);
  return snapshot;
}

async function publishMcpSnapshot(
  deps: LlmSettingsDeps,
  serverId: string,
): Promise<McpServerSnapshot> {
  const snapshot = await buildMcpSnapshot(deps, serverId);
  await deps.projections.setToolSource({}, { id: serverId, kind: 'mcp', server: snapshot });
  return snapshot;
}

async function listToolDefinitions(deps: LlmSettingsDeps): Promise<ToolDefinition[]> {
  if (!deps.listToolDefinitions) return [];
  const definitions = await Promise.resolve(deps.listToolDefinitions());
  return definitions.map(sanitizeToolDefinition);
}

async function publishToolSources(deps: LlmSettingsDeps): Promise<void> {
  const web = await deps.configStore.getWebConfigSnapshot();
  await deps.projections.setToolSource({}, {
    id: 'web',
    kind: 'builtin-web',
    config: web,
  } satisfies ToolSourceSnapshot);
  const definitions = await listToolDefinitions(deps);
  const settings = deps.grants.getToolGroups();
  const core = definitions.filter((tool) => tool.group === 'core');
  await deps.projections.setToolSource({}, {
    id: 'core',
    kind: 'core',
    enabled: settings.enabled && settings.groups.core,
    tools: core,
  } satisfies ToolSourceSnapshot);
  const plugins = new Map<string, ToolDefinition[]>();
  for (const tool of definitions) {
    if (tool.group !== 'plugin' || tool.source.kind !== 'plugin') continue;
    const list = plugins.get(tool.source.pluginId) ?? [];
    list.push(tool);
    plugins.set(tool.source.pluginId, list);
  }
  for (const [pluginId, tools] of plugins) {
    await deps.projections.setToolSource({}, {
      id: `plugin:${pluginId}`,
      kind: 'plugin',
      pluginId,
      enabled: settings.enabled && settings.groups.plugin,
      tools,
    } satisfies ToolSourceSnapshot);
  }
  const servers = await deps.configStore.listMcpServers();
  const serverIds = new Set(servers.map((server) => server.id));
  for (const server of servers) {
    const snapshot = await buildMcpSnapshot(deps, server.id);
    await deps.projections.setToolSource({}, { id: server.id, kind: 'mcp', server: snapshot });
  }
  for (const item of deps.projections.toolSources.listItems()) {
    if (item.kind === 'mcp' && !serverIds.has(item.id)) {
      await deps.projections.removeToolSource({}, item.id);
    }
    if (item.kind === 'plugin' && (!item.pluginId || !plugins.has(item.pluginId))) {
      await deps.projections.removeToolSource({}, item.id);
    }
  }
}

async function publishToolGroups(deps: LlmSettingsDeps): Promise<void> {
  const settings = deps.grants.getToolGroups();
  const definitions = await listToolDefinitions(deps);
  const counts: Record<ToolGroup, number> = { web: 0, core: 0, plugin: 0, mcp: 0 };
  for (const tool of definitions) {
    if (TOOL_GROUPS.includes(tool.group)) counts[tool.group] += 1;
  }
  const mcpSnapshots = deps.mcp.listSnapshots();
  if (mcpSnapshots.length > 0) {
    counts.mcp = mcpSnapshots.reduce(
      (sum, snapshot) => sum + (snapshot.enabled ? snapshot.tools.length : 0),
      0,
    );
  }
  await deps.projections.publishToolGroups({}, settings, counts);
}

async function publishRouting(deps: LlmSettingsDeps): Promise<void> {
  const routing = await deps.configStore.getRouting();
  if (routing === null) await deps.projections.removeRouting({});
  else await deps.projections.setRouting({}, routing);
}

// eslint-disable-next-line sonarjs/cognitive-complexity
async function buildRoutingEnvironment(
  deps: LlmSettingsDeps,
  routing: RoutingConfig | null,
): Promise<RoutingEnvironment> {
  const providers = new Map<string, ProviderConfigSnapshot>();
  for (const config of await deps.configStore.listProviders()) {
    if (deps.registry.getConfig(config.id) === null) {
      try {
        const fields = providerSecretFields(deps, config);
        const presence = await providerPresence(deps, config.id, fields);
        const validation = deps.registry.validateConfig(config, {
          secretPresence: (_id, field) => presence[field] ?? false,
        });
        if (validation.valid) deps.registry.upsertConfig(config);
      } catch (error) {
        reportSafeFailure(deps, 'routing.environment', mapSettingsError(error, deps));
      }
    }
    if (deps.registry.getConfig(config.id) === null) continue;
    try {
      providers.set(config.id, await buildProviderSnapshot(deps, config.id));
    } catch (error) {
      // A broken provider must not block routing validation for other providers.
      reportSafeFailure(deps, 'routing.provider-snapshot', mapSettingsError(error, deps));
    }
  }
  const mcpServers = new Map<string, McpServerSnapshot>();
  for (const server of await deps.configStore.listMcpServers()) {
    try {
      mcpServers.set(server.id, await buildMcpSnapshot(deps, server.id));
    } catch (error) {
      // Best effort; missing server entries are reported by routing validation itself.
      reportSafeFailure(deps, 'routing.mcp-snapshot', mapSettingsError(error, deps));
    }
  }
  const definitions = await listToolDefinitions(deps);
  const pluginTools = new Map<string, string[]>();
  for (const definition of definitions) {
    if (definition.source.kind === 'plugin') {
      const names = pluginTools.get(definition.source.pluginId) ?? [];
      names.push(definition.name);
      pluginTools.set(definition.source.pluginId, names);
    }
  }
  const coreToolNames = definitions
    .filter((tool) => tool.group === 'core')
    .map((tool) => tool.name);
  const webConfig = await deps.configStore.getWebConfigSnapshot();
  const groups = deps.grants.getToolGroups();
  const consents = deps.grants.getConsents();
  return {
    getRoutingConfig: () => routing ?? undefined,
    getProvider: (id) => providers.get(id),
    getToolGroups: () => groups,
    getConsents: () => consents,
    getMcpServers: () => mcpServers,
    getCoreToolNames: () => coreToolNames,
    getPluginTools: () => pluginTools,
    getWebConfig: () => webConfig,
    getRouteGrants: (routeKey) => deps.grants.getRouteGrants(routeKey),
    clock: () => Date.now(),
  };
}

async function resolveTaskRecord(
  deps: LlmSettingsDeps,
  taskId: string,
): Promise<TaskRecord | undefined> {
  if (deps.taskQueue) return deps.taskQueue.getTask(taskId);
  if (deps.taskStore) return deps.taskStore.get(taskId);
  if (deps.tasks) return await deps.tasks.getTask(taskId);
  return undefined;
}

async function cancelTaskRecord(deps: LlmSettingsDeps, taskId: string): Promise<boolean> {
  if (deps.cancelTask) return await deps.cancelTask(taskId);
  if (deps.tasks) return await deps.tasks.cancelTask(taskId);
  if (deps.taskQueue) return await deps.taskQueue.cancel(taskId);
  throw new GatewayError({
    code: 'unsupported',
    message: 'Task cancellation is not available on this daemon',
  });
}

function requireStudy(deps: LlmSettingsDeps): LlmSettingsStudyPort {
  if (!deps.study) {
    throw new GatewayError({ code: 'unsupported', message: 'Study steps are unavailable' });
  }
  return deps.study;
}

function requireExercise(deps: LlmSettingsDeps): LlmSettingsExercisePort {
  if (!deps.exercise) {
    throw new GatewayError({ code: 'unsupported', message: 'Exercise actions are unavailable' });
  }
  return deps.exercise;
}

function parseExerciseActionArgs(args: unknown): ExerciseAction {
  const parsed = ExerciseActionSchema.safeParse(args);
  if (!parsed.success) {
    // Never echo the draft or key: validation detail can include private exercise content.
    throw new GatewayError({ code: 'invalid_request', message: 'Invalid exercise action' });
  }
  return parsed.data;
}

function parseExerciseActionResult(result: unknown): ExerciseResult {
  const parsed = ExerciseResultSchema.safeParse(result);
  if (!parsed.success) {
    throw new GatewayError({
      code: 'internal',
      message: 'Exercise action returned an invalid result',
    });
  }
  return parsed.data;
}

function requireProgramGeneration(deps: LlmSettingsDeps): LlmSettingsProgramGenerationPort {
  if (!deps.programGeneration) {
    throw new GatewayError({
      code: 'unsupported',
      message: 'Program generation is not available on this daemon',
    });
  }
  return deps.programGeneration;
}

function settingsCallerId(context: LlmSettingsContext): string {
  return typeof context.callerId === 'string' && context.callerId.length > 0
    ? context.callerId
    : LOCAL_RUNTIME_CALLER_ID;
}

function invalidProgramGenerationArgs(): never {
  throw new GatewayError({
    code: 'invalid_request',
    message: 'Invalid program generation request',
  });
}

function requireChat(deps: LlmSettingsDeps) {
  if (!deps.chat) {
    throw new GatewayError({ code: 'unsupported', message: 'Chat sessions are unavailable' });
  }
  return deps.chat;
}

function chatArgs<T>(result: { success: true; data: T } | { success: false }): T {
  if (!result.success) {
    throw new GatewayError({ code: 'invalid_request', message: 'Invalid chat session arguments' });
  }
  return result.data;
}

function projectTask(task: TaskRecord): TaskRecord {
  const { request } = task;
  if (!request.chat) return task;
  // Retained pre-upgrade tasks can be inspected but cannot supply a new tutor command.
  const legacy = request.chat.tutor && !ChatTurnTutorSchema.safeParse(request.chat.tutor).success;
  if (!legacy && request.messages.length <= 1) return task;
  const chat = { ...request.chat };
  if (legacy) delete chat.tutor;
  return { ...task, request: { ...request, chat, messages: request.messages.slice(-1) } };
}

function assertTaskOwner(record: TaskRecord, context: LlmSettingsContext): void {
  // Internal exercise-generation tasks stay invisible and immutable through public task commands.
  if (record.callerId === EXERCISE_GENERATION_CALLER_ID) {
    throw new GatewayError({ code: 'not_found', message: `Task ${record.id} was not found` });
  }
  if (context.admin === true) return;
  if (context.callerId !== record.callerId) {
    throw new GatewayError({ code: 'not_found', message: `Task ${record.id} was not found` });
  }
}

async function validateAndSaveProvider(
  deps: LlmSettingsDeps,
  rawConfig: unknown,
  options?: { probe?: boolean },
): Promise<ProviderConfigSnapshot> {
  const parsed = parseProviderConfigValue(rawConfig);
  const previous = await deps.configStore.getProvider(parsed.id);
  // Settings updates that do not address model curation keep the existing manual/hidden entries.
  if (
    parsed.models === undefined &&
    previous !== null &&
    previous.type === parsed.type &&
    previous.models !== undefined
  ) {
    parsed.models = cloneModelCuration(previous.models);
  }
  const registration = deps.registry.getType(parsed.type);
  const fields = registration
    ? registration.configFields.filter((field) => field.kind === 'secret').map((field) => field.key)
    : [];
  const presence = await providerPresence(deps, parsed.id, fields);
  const validation = deps.registry.validateConfig(parsed, {
    secretPresence: (_id, field) => presence[field] ?? false,
  });
  if (!validation.valid) {
    const first = validation.issues[0];
    throw new ProviderRegistryError(
      'provider_config_invalid',
      first?.message ?? 'Provider configuration is invalid',
      { issues: validation.issues },
    );
  }
  if (
    previous &&
    (!parsed.enabled ||
      !parsed.tools.enabled ||
      providerConfigFingerprint(previous) !== providerConfigFingerprint(parsed))
  ) {
    await deps.tutor?.removeProvider(parsed.id);
  }
  const saved = await deps.configStore.upsertProvider(parsed);
  try {
    deps.registry.upsertConfig(saved);
  } catch (error) {
    try {
      if (previous === null) await deps.configStore.removeProvider(parsed.id);
      else await deps.configStore.upsertProvider(previous);
      if (previous === null) deps.registry.removeConfig(parsed.id);
      else deps.registry.upsertConfig(previous);
    } catch (rollbackError) {
      reportSafeFailure(deps, 'setProviderConfig.rollback', mapSettingsError(rollbackError, deps));
    }
    throw error;
  }
  return publishProviderSnapshot(deps, saved.id, options);
}

async function setProviderSecret(
  deps: LlmSettingsDeps,
  target: LlmSettingsSecretTarget,
  id: string,
  key: string,
  value: string,
): Promise<LlmSettingsResults['setSecret']> {
  if (target === 'provider') {
    const config = await deps.configStore.getProvider(id);
    if (config === null) {
      throw new GatewayError({ code: 'not_found', message: `Provider ${id} was not found` });
    }
    const fields = providerSecretFields(deps, config);
    if (!fields.includes(key)) {
      throw new GatewayError({
        code: 'invalid_request',
        message: `Secret field ${key} is not declared by provider ${id}`,
      });
    }
    await deps.secrets.set(providerSecretKey(id, key), value);
    const presence = await providerPresence(deps, id, fields);
    await publishProviderSnapshot(deps, id);
    return { target, id, key, present: presence[key] === true, presence };
  }
  const server = await deps.configStore.getMcpServer(id);
  if (server === null) {
    throw new GatewayError({ code: 'not_found', message: `MCP server ${id} was not found` });
  }
  if (!mcpDeclaredKeys(server).includes(key)) {
    throw new GatewayError({
      code: 'invalid_request',
      message: `Secret key ${key} is not declared by MCP server ${id}`,
    });
  }
  await deps.configStore.setMcpServerSecret(id, key, value);
  await deps.mcp.upsertServer(await mcpSecretEntry(deps, server));
  const presence = await mcpPresence(deps, id, mcpDeclaredKeys(server));
  await publishMcpSnapshot(deps, id);
  await publishToolGroups(deps);
  return { target, id, key, present: presence[key] === true, presence };
}

async function clearProviderSecret(
  deps: LlmSettingsDeps,
  target: LlmSettingsSecretTarget,
  id: string,
  key: string,
): Promise<LlmSettingsResults['clearSecret']> {
  if (target === 'provider') {
    const config = await deps.configStore.getProvider(id);
    if (config === null) {
      throw new GatewayError({ code: 'not_found', message: `Provider ${id} was not found` });
    }
    const fields = providerSecretFields(deps, config);
    if (!fields.includes(key)) {
      throw new GatewayError({
        code: 'invalid_request',
        message: `Secret field ${key} is not declared by provider ${id}`,
      });
    }
    await deps.secrets.clear(providerSecretKey(id, key));
    const presence = await providerPresence(deps, id, fields);
    await publishProviderSnapshot(deps, id);
    return { target, id, key, present: false, presence };
  }
  const server = await deps.configStore.getMcpServer(id);
  if (server === null) {
    throw new GatewayError({ code: 'not_found', message: `MCP server ${id} was not found` });
  }
  if (!mcpDeclaredKeys(server).includes(key)) {
    throw new GatewayError({
      code: 'invalid_request',
      message: `Secret key ${key} is not declared by MCP server ${id}`,
    });
  }
  await deps.configStore.clearMcpServerSecret(id, key);
  await deps.mcp.upsertServer(await mcpSecretEntry(deps, server));
  const presence = await mcpPresence(deps, id, mcpDeclaredKeys(server));
  await publishMcpSnapshot(deps, id);
  await publishToolGroups(deps);
  return { target, id, key, present: false, presence };
}

// eslint-disable-next-line sonarjs/cognitive-complexity
function parseMcpMutation(raw: unknown): McpServerMutation {
  if (!isRecord(raw)) {
    throw new GatewayError({ code: 'invalid_request', message: 'mutation must be an object' });
  }
  const action = raw.action;
  if (action === 'upsert') {
    rejectUnknownKeys(raw, ['action', 'server', 'secretValues'], 'mutation');
    const serverProblem = validateMcpServerConfig(raw.server as McpServerConfig);
    if (serverProblem !== null) {
      throw new GatewayError({ code: 'invalid_request', message: serverProblem });
    }
    const server = cloneMcpServer(raw.server as McpServerConfig);
    const secretValues: Record<string, string> = {};
    if (raw.secretValues !== undefined) {
      if (!isRecord(raw.secretValues)) {
        throw new GatewayError({
          code: 'invalid_request',
          message: 'secretValues must be an object',
        });
      }
      const entries = Object.entries(raw.secretValues);
      if (entries.length > LLM_MCP_SECRETS_MAX_KEYS) {
        throw new GatewayError({ code: 'invalid_request', message: 'Too many MCP secret values' });
      }
      const declared = mcpDeclaredKeys(server);
      for (const [key, value] of entries) {
        if (!declared.includes(key)) {
          throw new GatewayError({
            code: 'invalid_request',
            message: `Secret key ${key} is not declared by MCP server ${server.id}`,
          });
        }
        if (typeof value !== 'string' || value.length > LLM_SECRET_VALUE_MAX_LENGTH) {
          throw new GatewayError({ code: 'invalid_request', message: `Secret ${key} is invalid` });
        }
        secretValues[key] = value;
      }
    }
    return {
      action: 'upsert',
      server,
      ...(Object.keys(secretValues).length > 0 ? { secretValues } : {}),
    };
  }
  if (action === 'remove') {
    rejectUnknownKeys(raw, ['action', 'serverId'], 'mutation');
    return {
      action: 'remove',
      serverId: readString(raw, 'serverId', LLM_ID_MAX_LENGTH, 'serverId'),
    };
  }
  if (action === 'set-secret') {
    rejectUnknownKeys(raw, ['action', 'serverId', 'key', 'value'], 'mutation');
    return {
      action: 'set-secret',
      serverId: readString(raw, 'serverId', LLM_ID_MAX_LENGTH, 'serverId'),
      key: readString(raw, 'key', LLM_KEY_MAX_LENGTH, 'key'),
      value: readSecretValue(raw),
    };
  }
  if (action === 'clear-secret') {
    rejectUnknownKeys(raw, ['action', 'serverId', 'key'], 'mutation');
    return {
      action: 'clear-secret',
      serverId: readString(raw, 'serverId', LLM_ID_MAX_LENGTH, 'serverId'),
      key: readString(raw, 'key', LLM_KEY_MAX_LENGTH, 'key'),
    };
  }
  throw new GatewayError({ code: 'invalid_request', message: 'Unknown MCP mutation action' });
}

/* eslint-disable sonarjs/cognitive-complexity */
async function applyMcpMutation(
  deps: LlmSettingsDeps,
  mutation: McpServerMutation,
): Promise<LlmSettingsResults['setMcpServer']> {
  const { serverId, snapshot } = await (async (): Promise<{
    serverId: string;
    snapshot: McpServerSnapshot | null;
  }> => {
    if (mutation.action === 'remove') {
      const previous = await deps.configStore.getMcpServer(mutation.serverId);
      if (previous === null) {
        throw new GatewayError({
          code: 'not_found',
          message: `MCP server ${mutation.serverId} was not found`,
        });
      }
      const previousEntry = await mcpSecretEntry(deps, previous);
      await deps.configStore.removeMcpServer(mutation.serverId);
      try {
        await deps.mcp.removeServer(mutation.serverId);
      } catch (error) {
        try {
          await deps.configStore.upsertMcpServer(previous);
          for (const key of mcpDeclaredKeys(previous)) {
            const value = previousEntry.secrets?.[key];
            if (value !== undefined) await deps.secrets.set(mcpSecretKey(previous.id, key), value);
          }
          await deps.mcp.upsertServer(previousEntry);
        } catch (rollbackError) {
          reportSafeFailure(deps, 'setMcpServer.rollback', mapSettingsError(rollbackError, deps));
        }
        throw error;
      }
      await deps.projections.removeToolSource({}, mutation.serverId);
      await publishToolGroups(deps);
      return { serverId: mutation.serverId, snapshot: null };
    }
    if (mutation.action === 'upsert') {
      const previous = await deps.configStore.getMcpServer(mutation.server.id);
      const previousEntry = previous === null ? null : await mcpSecretEntry(deps, previous);
      const saved = await deps.configStore.upsertMcpServer(mutation.server);
      const written: string[] = [];
      try {
        for (const [key, value] of Object.entries(mutation.secretValues ?? {})) {
          await deps.configStore.setMcpServerSecret(saved.id, key, value);
          written.push(key);
        }
        await deps.mcp.upsertServer(await mcpSecretEntry(deps, saved));
      } catch (error) {
        try {
          if (previous === null) await deps.configStore.removeMcpServer(saved.id);
          else await deps.configStore.upsertMcpServer(previous);
          for (const key of new Set([...written, ...mcpDeclaredKeys(saved)])) {
            const prior = previousEntry?.secrets?.[key];
            if (prior !== undefined) await deps.secrets.set(mcpSecretKey(saved.id, key), prior);
            else await deps.secrets.clear(mcpSecretKey(saved.id, key));
          }
          if (previousEntry === null) await deps.mcp.removeServer(saved.id);
          else await deps.mcp.upsertServer(previousEntry);
        } catch (rollbackError) {
          reportSafeFailure(deps, 'setMcpServer.rollback', mapSettingsError(rollbackError, deps));
        }
        throw error;
      }
      const snapshot = await publishMcpSnapshot(deps, saved.id);
      await publishToolGroups(deps);
      return { serverId: saved.id, snapshot };
    }
    if (mutation.action === 'set-secret') {
      const server = await deps.configStore.getMcpServer(mutation.serverId);
      if (server === null) {
        throw new GatewayError({
          code: 'not_found',
          message: `MCP server ${mutation.serverId} was not found`,
        });
      }
      if (!mcpDeclaredKeys(server).includes(mutation.key)) {
        throw new GatewayError({
          code: 'invalid_request',
          message: `Secret key ${mutation.key} is not declared by MCP server ${server.id}`,
        });
      }
      await deps.configStore.setMcpServerSecret(server.id, mutation.key, mutation.value);
      await deps.mcp.upsertServer(await mcpSecretEntry(deps, server));
      const snapshot = await publishMcpSnapshot(deps, server.id);
      await publishToolGroups(deps);
      return { serverId: server.id, snapshot };
    }
    const server = await deps.configStore.getMcpServer(mutation.serverId);
    if (server === null) {
      throw new GatewayError({
        code: 'not_found',
        message: `MCP server ${mutation.serverId} was not found`,
      });
    }
    if (!mcpDeclaredKeys(server).includes(mutation.key)) {
      throw new GatewayError({
        code: 'invalid_request',
        message: `Secret key ${mutation.key} is not declared by MCP server ${server.id}`,
      });
    }
    await deps.configStore.clearMcpServerSecret(server.id, mutation.key);
    await deps.mcp.upsertServer(await mcpSecretEntry(deps, server));
    const snapshot = await publishMcpSnapshot(deps, server.id);
    await publishToolGroups(deps);
    return { serverId: server.id, snapshot };
  })();
  return { serverId, removed: snapshot === null, snapshot };
}
/* eslint-enable sonarjs/cognitive-complexity */

async function applyToolGroupSettings(
  deps: LlmSettingsDeps,
  update: { enabled: boolean } | { group: ToolGroup; enabled: boolean },
): Promise<ToolGroupsSettings> {
  const previousConfig = await deps.configStore.getToolGroups();
  const previousGrant = deps.grants.getToolGroups();
  try {
    if ('group' in update) {
      await deps.configStore.setToolGroup(update.group, update.enabled);
      deps.grants.setToolGroup(update.group, update.enabled);
    } else {
      await deps.configStore.setToolsEnabled(update.enabled);
      deps.grants.setToolsEnabled(update.enabled);
    }
    await deps.grants.flush();
  } catch (error) {
    try {
      await deps.configStore.setToolsEnabled(previousConfig.enabled);
      for (const group of TOOL_GROUPS) {
        await deps.configStore.setToolGroup(group, previousConfig.groups[group]);
      }
      deps.grants.setToolsEnabled(previousGrant.enabled);
      for (const group of TOOL_GROUPS) {
        deps.grants.setToolGroup(group, previousGrant.groups[group]);
      }
      await deps.grants.flush();
    } catch (rollbackError) {
      reportSafeFailure(deps, 'setToolGroup.rollback', mapSettingsError(rollbackError, deps));
    }
    throw error;
  }
  const settings = deps.grants.getToolGroups();
  await publishToolGroups(deps);
  await publishToolSources(deps);
  return settings;
}

async function applyGrantUpdate(
  deps: LlmSettingsDeps,
  args: LlmSettingsSetGrantArgs,
): Promise<LlmSettingsResults['setGrant']> {
  if (args.target === 'caller') {
    const previous = deps.grants.getCallerGrants(args.callerId);
    deps.grants.setCallerGrants(args.callerId, args.grants);
    try {
      await deps.grants.flush();
    } catch (error) {
      deps.grants.setCallerGrants(args.callerId, previous);
      try {
        await deps.grants.flush();
      } catch (rollbackError) {
        reportSafeFailure(deps, 'setGrant.rollback', mapSettingsError(rollbackError, deps));
      }
      throw error;
    }
    return {
      target: 'caller',
      callerId: args.callerId,
      grants: deps.grants.getCallerGrants(args.callerId),
    };
  }
  if (args.target === 'route') {
    const previous = deps.grants.getRouteGrants(args.routeKey);
    deps.grants.setRouteGrants(args.routeKey, args.grants);
    try {
      await deps.grants.flush();
    } catch (error) {
      deps.grants.setRouteGrants(args.routeKey, previous);
      try {
        await deps.grants.flush();
      } catch (rollbackError) {
        reportSafeFailure(deps, 'setGrant.rollback', mapSettingsError(rollbackError, deps));
      }
      throw error;
    }
    return {
      target: 'route',
      routeKey: args.routeKey,
      grants: deps.grants.getRouteGrants(args.routeKey),
    };
  }
  const previous = deps.grants.getTaskGrants(args.taskId);
  deps.grants.setTaskGrants(args.taskId, args.grants);
  try {
    await deps.grants.flush();
  } catch (error) {
    deps.grants.setTaskGrants(args.taskId, previous);
    try {
      await deps.grants.flush();
    } catch (rollbackError) {
      reportSafeFailure(deps, 'setGrant.rollback', mapSettingsError(rollbackError, deps));
    }
    throw error;
  }
  return { target: 'task', taskId: args.taskId, grants: deps.grants.getTaskGrants(args.taskId) };
}

async function applyRouting(
  deps: LlmSettingsDeps,
  rawRouting: unknown,
): Promise<RoutingConfig | null> {
  if (rawRouting === null) {
    const saved = await deps.configStore.setRouting(null);
    await publishRouting(deps);
    return saved;
  }
  if (!isRecord(rawRouting)) {
    throw new GatewayError({
      code: 'invalid_request',
      message: 'routing must be an object or null',
    });
  }
  const routing = rawRouting as unknown as RoutingConfig;
  const env = await buildRoutingEnvironment(deps, routing);
  const validation = validateRoutingConfig(routing, env);
  if (!validation.ok) {
    const first = validation.errors[0];
    throw new GatewayError({
      code: first?.code ?? 'invalid_request',
      message: first?.message ?? 'Routing configuration is invalid',
      details: first ? { path: first.path.slice(0, 64), issueCode: first.code } : undefined,
    });
  }
  const saved = await deps.configStore.setRouting(routing);
  await publishRouting(deps);
  return saved;
}

async function applyPermissionResponse(
  deps: LlmSettingsDeps,
  response: PermissionResponse,
  context: LlmSettingsContext,
): Promise<LlmSettingsResults['respondToPermission']> {
  const pending = deps.permissions.getPending(response.requestId);
  if (pending === undefined) {
    throw new GatewayError({ code: 'not_found', message: 'Permission request is not pending' });
  }
  const task = await resolveTaskRecord(deps, pending.taskId);
  const owner = pending.callerId ?? task?.callerId;
  if (context.admin !== true && owner !== undefined && context.callerId !== owner) {
    throw new GatewayError({
      code: 'unauthorized',
      message: 'Permission request belongs to another caller',
    });
  }
  const result = deps.permissions.respond(response, {
    ...(context.callerId !== undefined ? { callerId: context.callerId } : {}),
  });
  if (!result.ok) {
    throw new GatewayError({ code: result.code, message: result.message });
  }
  await deps.projections.removePermissionById(response.requestId);
  if (deps.taskStore?.resolvePermission) {
    await deps.taskStore.resolvePermission(result.resolution);
  }
  if (deps.onPermissionResolved) {
    await deps.onPermissionResolved(result.resolution);
  } else if (deps.tasks?.resolvePermission) {
    await deps.tasks.resolvePermission(result.resolution);
  } else if (deps.taskQueue) {
    await deps.taskQueue.resolvePermission(result.resolution.taskId);
  }
  return { resolution: result.resolution };
}

function parsePermissionResponse(args: Record<string, unknown>): PermissionResponse {
  rejectUnknownKeys(args, ['requestId', 'decision', 'message', 'scope'], 'permission response');
  const requestId = readString(args, 'requestId', LLM_ID_MAX_LENGTH, 'requestId');
  const decision = args.decision;
  if (decision !== 'allow' && decision !== 'deny') {
    throw new GatewayError({ code: 'invalid_request', message: 'decision must be allow or deny' });
  }
  const response: PermissionResponse = { requestId, decision };
  if (args.message !== undefined) {
    if (
      typeof args.message !== 'string' ||
      args.message.length > LLM_PERMISSION_MESSAGE_MAX_LENGTH
    ) {
      throw new GatewayError({
        code: 'invalid_request',
        message: 'message is malformed or too long',
      });
    }
    response.message = args.message;
  }
  if (args.scope !== undefined) {
    if (typeof args.scope !== 'string' || !SCOPE_SET.has(args.scope)) {
      throw new GatewayError({ code: 'invalid_request', message: 'scope is invalid' });
    }
    response.scope = args.scope as PermissionResponse['scope'];
  }
  return response;
}

function parseSetGrantArgs(args: Record<string, unknown>): LlmSettingsSetGrantArgs {
  const target = args.target;
  if (target === 'caller') {
    rejectUnknownKeys(args, ['target', 'callerId', 'grants'], 'setGrant');
    const callerId = readString(args, 'callerId', LLM_CALLER_ID_MAX_LENGTH, 'callerId');
    if (!Array.isArray(args.grants)) {
      throw new GatewayError({ code: 'invalid_request', message: 'grants must be an array' });
    }
    for (const grant of args.grants) {
      if (typeof grant !== 'string' || !(CALLER_GRANTS as readonly string[]).includes(grant)) {
        throw new GatewayError({ code: 'invalid_request', message: 'Unknown caller grant' });
      }
    }
    return { target, callerId, grants: [...(args.grants as CallerGrant[])] };
  }
  if (target === 'route') {
    rejectUnknownKeys(args, ['target', 'routeKey', 'grants'], 'setGrant');
    const routeKey = readString(args, 'routeKey', LLM_ID_MAX_LENGTH, 'routeKey');
    return { target, routeKey, grants: validateToolGrantsShape(args.grants, 'grants') };
  }
  if (target === 'task') {
    rejectUnknownKeys(args, ['target', 'taskId', 'grants'], 'setGrant');
    const taskId = readString(args, 'taskId', LLM_ID_MAX_LENGTH, 'taskId');
    return { target, taskId, grants: validateToolGrantsShape(args.grants, 'grants') };
  }
  throw new GatewayError({ code: 'invalid_request', message: 'Unknown grant target' });
}

function parseProviderTypesFilter(args: Record<string, unknown>): string[] | undefined {
  rejectUnknownKeys(args, ['types'], 'args');
  if (args.types === undefined) return undefined;
  if (!Array.isArray(args.types) || args.types.length > MAX_PROVIDER_REGISTRATIONS) {
    throw new GatewayError({
      code: 'invalid_request',
      message: `types must be an array of at most ${MAX_PROVIDER_REGISTRATIONS} provider type ids`,
    });
  }
  const types: string[] = [];
  const seen = new Set<string>();
  for (const entry of args.types) {
    if (
      typeof entry !== 'string' ||
      entry.length === 0 ||
      entry.length > LLM_ID_MAX_LENGTH ||
      entry.trim().length === 0
    ) {
      throw new GatewayError({ code: 'invalid_request', message: 'types contains an invalid id' });
    }
    if (seen.has(entry)) {
      throw new GatewayError({ code: 'invalid_request', message: 'types contains a duplicate id' });
    }
    seen.add(entry);
    types.push(entry);
  }
  return types;
}

function parseWebUpdate(args: Record<string, unknown>): WebConfigUpdate {
  rejectUnknownKeys(args, ['update'], 'setWebConfig');
  if (!isRecord(args.update)) {
    throw new GatewayError({ code: 'invalid_request', message: 'update must be an object' });
  }
  rejectUnknownKeys(args.update, ['allowPrivateNetwork', 'search', 'searchSecret'], 'update');
  if (
    args.update.allowPrivateNetwork !== undefined &&
    typeof args.update.allowPrivateNetwork !== 'boolean'
  ) {
    throw new GatewayError({
      code: 'invalid_request',
      message: 'allowPrivateNetwork must be a boolean',
    });
  }
  if (
    args.update.search !== undefined &&
    args.update.search !== null &&
    !isRecord(args.update.search)
  ) {
    throw new GatewayError({
      code: 'invalid_request',
      message: 'search must be an object or null',
    });
  }
  if (args.update.searchSecret !== undefined && args.update.searchSecret !== null) {
    if (
      typeof args.update.searchSecret !== 'string' ||
      args.update.searchSecret.length > LLM_SECRET_VALUE_MAX_LENGTH
    ) {
      throw new GatewayError({
        code: 'invalid_request',
        message: 'searchSecret is malformed or too long',
      });
    }
  }
  return args.update as WebConfigUpdate;
}

export class LlmSettingsRouter {
  private readonly deps: LlmSettingsDeps;
  private localInitialized = false;
  private localInitPromise: Promise<void> | null = null;
  private remoteInitialized = false;
  private remoteInitPromise: Promise<void> | null = null;
  private unsubscribePermissions: (() => void) | null = null;
  private publishChain: Promise<void> = Promise.resolve();

  constructor(deps: LlmSettingsDeps) {
    this.deps = deps;
  }

  private enqueuePublication(task: () => Promise<void>): void {
    this.publishChain = this.publishChain.then(task).catch((error: unknown) => {
      reportSafeFailure(this.deps, 'projection', mapSettingsError(error, this.deps));
    });
  }

  private async initializeLocal(): Promise<void> {
    if (this.localInitialized) return;
    if (this.localInitPromise === null) this.localInitPromise = this.runLocalInitialize();
    await this.localInitPromise;
  }

  private async initialize(): Promise<void> {
    await this.initializeLocal();
    if (this.remoteInitialized) return;
    if (this.remoteInitPromise === null) this.remoteInitPromise = this.runRemoteInitialize();
    await this.remoteInitPromise;
  }

  /**
   * Publishes local projections and installs permission listeners without probing any provider.
   * Runtime startup calls this before recovered tasks can create permission requests.
   */
  async initializeProjections(): Promise<void> {
    await this.initializeLocal();
    await this.publishChain;
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity
  private async runLocalInitialize(): Promise<void> {
    if (!this.deps.secrets.isLoaded) await this.deps.secrets.reload();
    for (const config of await this.deps.configStore.listProviders()) {
      if (this.deps.registry.getConfig(config.id) !== null) continue;
      try {
        const fields = providerSecretFields(this.deps, config);
        const presence = await providerPresence(this.deps, config.id, fields);
        const validation = this.deps.registry.validateConfig(config, {
          secretPresence: (_id, field) => presence[field] ?? false,
        });
        if (validation.valid) this.deps.registry.upsertConfig(config);
      } catch (error) {
        reportSafeFailure(this.deps, 'initialize.provider', mapSettingsError(error, this.deps));
      }
    }
    for (const server of await this.deps.configStore.listMcpServers()) {
      if (this.deps.mcp.getSnapshot(server.id) === undefined) {
        await this.deps.mcp.upsertServer(await mcpSecretEntry(this.deps, server));
      }
    }
    for (const config of await this.deps.configStore.listProviders()) {
      if (this.deps.projections.providers.getItem(config.id) !== undefined) continue;
      if (this.deps.registry.getConfig(config.id) === null) continue;
      try {
        await publishOfflineProviderSnapshot(this.deps, config.id);
      } catch (error) {
        reportSafeFailure(
          this.deps,
          'initialize.provider-snapshot',
          mapSettingsError(error, this.deps),
        );
      }
    }
    await publishToolSources(this.deps);
    await publishToolGroups(this.deps);
    await publishRouting(this.deps);
    for (const request of this.deps.permissions.listPending()) {
      await this.deps.projections.publishPermission(request);
    }
    if (this.unsubscribePermissions === null) {
      this.unsubscribePermissions = this.deps.permissions.subscribe((event) => {
        if (event.kind === 'request_created') {
          this.enqueuePublication(() => this.deps.projections.publishPermission(event.request));
        } else if (event.kind === 'request_resolved' || event.kind === 'request_interrupted') {
          this.enqueuePublication(() =>
            this.deps.projections.removePermissionById(event.request.id),
          );
        }
      });
    }
    this.localInitialized = true;
  }

  private async runRemoteInitialize(): Promise<void> {
    for (const config of await this.deps.configStore.listProviders()) {
      if (this.deps.registry.getConfig(config.id) === null) continue;
      try {
        await publishProviderSnapshot(this.deps, config.id);
      } catch (error) {
        reportSafeFailure(
          this.deps,
          'initialize.provider-status',
          mapSettingsError(error, this.deps),
        );
      }
    }
    this.remoteInitialized = true;
  }

  async flush(): Promise<void> {
    await this.initializeLocal();
    await this.publishChain;
    await this.deps.projections.flushAll({});
  }

  dispose(): void {
    if (this.unsubscribePermissions !== null) {
      this.unsubscribePermissions();
      this.unsubscribePermissions = null;
    }
  }

  async handle(request: unknown, context: LlmSettingsContext = {}): Promise<LlmSettingsResponse> {
    let requestId = '';
    let action: LlmSettingsAction | undefined;
    try {
      if (isRecord(request) && typeof request.requestId === 'string') {
        requestId = request.requestId.slice(0, LLM_ID_MAX_LENGTH);
      }
      const parsed = parseRequest(request);
      requestId = parsed.requestId;
      action = parsed.action;
      if (ADMIN_ONLY_SETTINGS_ACTIONS[action] && context.admin !== true) {
        throw new GatewayError({
          code: 'unauthorized',
          message: 'Administrator consent is required for settings changes',
        });
      }
      // Local history and cancellation must not wait on provider catalog probes.
      if (
        action === 'getTask' ||
        action === 'cancelTask' ||
        action === 'updateChatSession' ||
        action === 'forkChatSession' ||
        action === 'deleteChatSession' ||
        action === 'studyAction' ||
        action === 'exerciseAction' ||
        action === 'getActiveStudyStep' ||
        action === 'getTutorAccess' ||
        action === 'setTutorAccess' ||
        action === 'tutorProgramAction' ||
        action === 'submitProgramGeneration' ||
        action === 'getProgramGeneration' ||
        action === 'listProgramGenerations' ||
        action === 'cancelProgramGeneration' ||
        action === 'applyProgramGeneration' ||
        action === 'rejectProgramGeneration'
      ) {
        await this.initializeLocal();
      } else {
        await this.initialize();
      }
      const result = await this.execute(parsed.action, parsed.args, context);
      return { requestId, action, result, error: null };
    } catch (error) {
      const envelope = mapSettingsError(error, this.deps);
      reportSafeFailure(this.deps, action ?? 'unknown', envelope);
      return {
        requestId,
        ...(action !== undefined ? { action } : {}),
        result: null,
        error: envelope,
      };
    }
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity
  private async execute(
    action: LlmSettingsAction,
    args: Record<string, unknown>,
    context: LlmSettingsContext,
  ): Promise<unknown> {
    // eslint-disable-next-line sonarjs/max-switch-cases
    switch (action) {
      case 'updateChatSession':
        return requireChat(this.deps).update(chatArgs(ChatSessionUpdateSchema.safeParse(args)));
      case 'forkChatSession':
        return requireChat(this.deps).fork(chatArgs(ChatSessionForkSchema.safeParse(args)));
      case 'deleteChatSession':
        return requireChat(this.deps).delete(
          chatArgs(ChatSessionDeleteSchema.safeParse(args)).sessionId,
        );
      case 'studyAction':
        return (await requireStudy(this.deps).studyAction(args)) satisfies StudyResult;
      case 'exerciseAction': {
        if (settingsCallerId(context) !== LOCAL_RUNTIME_CALLER_ID) {
          throw new GatewayError({
            code: 'unauthorized',
            message: 'Local exercise access required',
          });
        }
        const exercise = requireExercise(this.deps);
        const action = parseExerciseActionArgs(args);
        return parseExerciseActionResult(await exercise.exerciseAction(action));
      }
      case 'getActiveStudyStep':
        return (await requireStudy(this.deps).getActiveStudyStep(args)) satisfies StudyResult;
      case 'getTutorAccess':
      case 'setTutorAccess':
      case 'tutorProgramAction': {
        const callerId = settingsCallerId(context);
        if (callerId !== LOCAL_RUNTIME_CALLER_ID) {
          throw new GatewayError({ code: 'unauthorized', message: 'Local tutor access required' });
        }
        const tutor = this.deps.tutor;
        if (!tutor) throw new GatewayError({ code: 'unsupported', message: 'Tutor unavailable' });
        if (action === 'getTutorAccess') {
          return tutor.get(chatArgs(GetTutorAccessArgsSchema.safeParse(args)).modelId);
        }
        if (action === 'setTutorAccess') {
          const { modelId, enabled, discoverWidgets } = chatArgs(
            SetTutorAccessArgsSchema.safeParse(args),
          );
          return await tutor.set(modelId, enabled, discoverWidgets);
        }
        return await tutor.action(callerId, chatArgs(TutorProgramActionSchema.safeParse(args)));
      }
      case 'setProviderConfig': {
        rejectUnknownKeys(args, ['config'], 'args');
        const snapshot = await validateAndSaveProvider(this.deps, args.config);
        return { snapshot } satisfies LlmSettingsResults['setProviderConfig'];
      }
      case 'setProviderModels': {
        rejectUnknownKeys(args, ['configId', 'models'], 'args');
        const configId = readString(args, 'configId', LLM_ID_MAX_LENGTH, 'configId');
        if (!Object.hasOwn(args, 'models')) {
          throw new GatewayError({ code: 'invalid_request', message: 'models is required' });
        }
        const registered = this.deps.registry.getConfig(configId);
        const stored = await this.deps.configStore.getProvider(configId);
        const config = stored ?? registered;
        if (config === null) {
          throw new GatewayError({
            code: 'not_found',
            message: `Provider ${configId} was not found`,
          });
        }
        const next: ProviderConfig = {
          id: config.id,
          type: config.type,
          label: config.label,
          enabled: config.enabled,
          settings: { ...config.settings },
          tools: {
            enabled: config.tools.enabled,
            disabledTools: [...config.tools.disabledTools],
          },
          models: args.models as ProviderModelCuration,
        };
        const snapshot = await validateAndSaveProvider(this.deps, next, { probe: false });
        return { snapshot } satisfies LlmSettingsResults['setProviderModels'];
      }
      case 'getProviderTypes': {
        const filter = parseProviderTypesFilter(args);
        const metadata = this.deps.registry.listTypeMetadata();
        const types =
          filter === undefined ? metadata : metadata.filter((entry) => filter.includes(entry.type));
        const daemonId =
          typeof this.deps.daemonId === 'string' && this.deps.daemonId.trim().length > 0
            ? this.deps.daemonId
            : undefined;
        return {
          types,
          ...(daemonId !== undefined ? { daemonId } : {}),
        } satisfies ProviderTypesResult;
      }
      case 'removeProviderConfig': {
        rejectUnknownKeys(args, ['configId'], 'args');
        const configId = readString(args, 'configId', LLM_ID_MAX_LENGTH, 'configId');
        const config = await this.deps.configStore.getProvider(configId);
        if (config === null) {
          throw new GatewayError({
            code: 'not_found',
            message: `Provider ${configId} was not found`,
          });
        }
        const fields = providerSecretFields(this.deps, config);
        await this.deps.tutor?.removeProvider(configId);
        await this.deps.configStore.removeProvider(configId);
        try {
          this.deps.registry.removeConfig(configId);
        } catch (error) {
          if (!(error instanceof ProviderRegistryError) || error.code !== 'not_found') throw error;
        }
        for (const field of fields) {
          try {
            await this.deps.secrets.clear(providerSecretKey(configId, field));
          } catch (error) {
            reportSafeFailure(
              this.deps,
              'removeProviderConfig.secret',
              mapSettingsError(error, this.deps),
            );
          }
        }
        await this.deps.projections.removeProvider({}, configId);
        await this.deps.registry.flushCache();
        return { configId, removed: true } satisfies LlmSettingsResults['removeProviderConfig'];
      }
      case 'setSecret': {
        rejectUnknownKeys(args, ['target', 'id', 'key', 'value'], 'args');
        const target = args.target;
        if (target !== 'provider' && target !== 'mcp') {
          throw new GatewayError({
            code: 'invalid_request',
            message: 'target must be provider or mcp',
          });
        }
        const id = readString(args, 'id', LLM_ID_MAX_LENGTH, 'id');
        const key = readString(args, 'key', LLM_KEY_MAX_LENGTH, 'key');
        const value = readSecretValue(args);
        return await setProviderSecret(this.deps, target, id, key, value);
      }
      case 'clearSecret': {
        rejectUnknownKeys(args, ['target', 'id', 'key'], 'args');
        const target = args.target;
        if (target !== 'provider' && target !== 'mcp') {
          throw new GatewayError({
            code: 'invalid_request',
            message: 'target must be provider or mcp',
          });
        }
        const id = readString(args, 'id', LLM_ID_MAX_LENGTH, 'id');
        const key = readString(args, 'key', LLM_KEY_MAX_LENGTH, 'key');
        return await clearProviderSecret(this.deps, target, id, key);
      }
      case 'testProvider': {
        rejectUnknownKeys(args, ['configId'], 'args');
        const configId = readString(args, 'configId', LLM_ID_MAX_LENGTH, 'configId');
        const snapshot = await publishProviderSnapshot(this.deps, configId);
        return { snapshot } satisfies LlmSettingsResults['testProvider'];
      }
      case 'refreshCatalog': {
        rejectUnknownKeys(args, ['configId'], 'args');
        const configId = readString(args, 'configId', LLM_ID_MAX_LENGTH, 'configId');
        const snapshot = await publishProviderSnapshot(this.deps, configId, {
          refreshCatalog: true,
        });
        return { snapshot } satisfies LlmSettingsResults['refreshCatalog'];
      }
      case 'setMcpServer': {
        rejectUnknownKeys(args, ['mutation'], 'args');
        const mutation = parseMcpMutation(args.mutation);
        return await applyMcpMutation(this.deps, mutation);
      }
      case 'testMcpServer':
      case 'refreshMcpCatalog': {
        rejectUnknownKeys(args, ['serverId'], 'args');
        const serverId = readString(args, 'serverId', LLM_ID_MAX_LENGTH, 'serverId');
        const server = await this.deps.configStore.getMcpServer(serverId);
        if (server === null) {
          throw new GatewayError({
            code: 'not_found',
            message: `MCP server ${serverId} was not found`,
          });
        }
        if (this.deps.mcp.getSnapshot(serverId) === undefined) {
          await this.deps.mcp.upsertServer(await mcpSecretEntry(this.deps, server));
        }
        await this.deps.mcp.refreshCatalog(serverId);
        const snapshot = await publishMcpSnapshot(this.deps, serverId);
        await publishToolGroups(this.deps);
        return { snapshot } satisfies LlmSettingsResults['testMcpServer'];
      }
      case 'setToolsEnabled': {
        rejectUnknownKeys(args, ['enabled'], 'args');
        const enabled = readBoolean(args, 'enabled');
        const settings = await applyToolGroupSettings(this.deps, { enabled });
        return { settings } satisfies LlmSettingsResults['setToolsEnabled'];
      }
      case 'setToolGroup': {
        rejectUnknownKeys(args, ['group', 'enabled'], 'args');
        const group = args.group;
        if (typeof group !== 'string' || !(TOOL_GROUPS as readonly string[]).includes(group)) {
          throw new GatewayError({ code: 'invalid_request', message: 'Unknown tool group' });
        }
        const enabled = readBoolean(args, 'enabled');
        const settings = await applyToolGroupSettings(this.deps, {
          group: group as ToolGroup,
          enabled,
        });
        return { settings } satisfies LlmSettingsResults['setToolGroup'];
      }
      case 'setRouting': {
        rejectUnknownKeys(args, ['routing'], 'args');
        if (!Object.hasOwn(args, 'routing')) {
          throw new GatewayError({ code: 'invalid_request', message: 'routing is required' });
        }
        const routing = await applyRouting(this.deps, args.routing);
        return { routing } satisfies LlmSettingsResults['setRouting'];
      }
      case 'setGrant': {
        const grantArgs = parseSetGrantArgs(args);
        return await applyGrantUpdate(this.deps, grantArgs);
      }
      case 'setConsent': {
        rejectUnknownKeys(args, ['consent', 'enabled'], 'args');
        const consent = args.consent;
        if (
          typeof consent !== 'string' ||
          !(CONSENT_NAMES as readonly string[]).includes(consent)
        ) {
          throw new GatewayError({ code: 'invalid_request', message: 'Unknown consent name' });
        }
        const enabled = readBoolean(args, 'enabled');
        const previous = this.deps.grants.getConsents();
        this.deps.grants.setConsent(consent as ConsentName, enabled);
        try {
          await this.deps.grants.flush();
        } catch (error) {
          this.deps.grants.setConsent(consent as ConsentName, previous[consent as ConsentName]);
          try {
            await this.deps.grants.flush();
          } catch (rollbackError) {
            reportSafeFailure(
              this.deps,
              'setConsent.rollback',
              mapSettingsError(rollbackError, this.deps),
            );
          }
          throw error;
        }
        return {
          consents: this.deps.grants.getConsents(),
        } satisfies LlmSettingsResults['setConsent'];
      }
      case 'setWebConfig': {
        const update = parseWebUpdate(args);
        if (
          update.allowPrivateNetwork === true &&
          this.deps.grants.getConsents().privateNetwork !== true
        ) {
          throw new GatewayError({
            code: 'unauthorized',
            message: 'Private network access requires explicit private network consent',
          });
        }
        const snapshot = await this.deps.configStore.updateWebConfig(update);
        this.deps.webTools?.updateConfig(snapshot);
        await publishToolSources(this.deps);
        await publishToolGroups(this.deps);
        return { snapshot } satisfies LlmSettingsResults['setWebConfig'];
      }
      case 'respondToPermission': {
        const response = parsePermissionResponse(args);
        return await applyPermissionResponse(this.deps, response, context);
      }
      case 'submitTask': {
        if (!this.deps.submitTask) {
          throw new GatewayError({
            code: 'unsupported',
            message: 'Task submission is not available on this daemon',
          });
        }
        rejectUnknownKeys(
          args,
          [
            'idempotencyKey',
            'purpose',
            'chat',
            'messages',
            'responseSchema',
            'requiredCapabilities',
            'tools',
            'toolPolicy',
            'workspace',
            'budget',
            'deadlineAt',
            'route',
          ],
          'args',
        );
        const request = args as unknown as TaskSubmitRequest;
        const callerId =
          typeof context.callerId === 'string' && context.callerId.length > 0
            ? context.callerId
            : LOCAL_RUNTIME_CALLER_ID;
        if (
          callerId === EXERCISE_GENERATION_CALLER_ID ||
          request.purpose === EXERCISE_GENERATION_PURPOSE
        ) {
          throw new GatewayError({
            code: 'unauthorized',
            message: 'Exercise generation tasks are not available through this command',
          });
        }
        return (await this.deps.submitTask(callerId, request)) satisfies TaskSubmitResponse;
      }
      case 'getTask': {
        rejectUnknownKeys(args, ['taskId'], 'args');
        const taskId = readString(args, 'taskId', LLM_ID_MAX_LENGTH, 'taskId');
        const task = await resolveTaskRecord(this.deps, taskId);
        if (task === undefined) {
          throw new GatewayError({ code: 'not_found', message: `Task ${taskId} was not found` });
        }
        assertTaskOwner(task, context);
        return { task: projectTask(task) } satisfies LlmSettingsResults['getTask'];
      }
      case 'cancelTask': {
        rejectUnknownKeys(args, ['taskId', 'chatStop'], 'args');
        const chatStop = args.chatStop !== undefined && readBoolean(args, 'chatStop');
        const taskId = readString(args, 'taskId', LLM_ID_MAX_LENGTH, 'taskId');
        const task = await resolveTaskRecord(this.deps, taskId);
        if (task === undefined) {
          throw new GatewayError({ code: 'not_found', message: `Task ${taskId} was not found` });
        }
        assertTaskOwner(task, context);
        if (chatStop && !task.request.chat) {
          throw new GatewayError({ code: 'invalid_request', message: 'Stop requires a chat turn' });
        }
        let cancelled = false;
        if (
          task.status !== 'succeeded' &&
          task.status !== 'failed' &&
          task.status !== 'cancelled'
        ) {
          cancelled = chatStop
            ? await requireChat(this.deps).stop(taskId, () => cancelTaskRecord(this.deps, taskId))
            : await cancelTaskRecord(this.deps, taskId);
          this.deps.permissions.cancelTask(taskId, 'cancelled');
          const pendingPublish = this.publishChain;
          await pendingPublish;
        }
        const latest = (await resolveTaskRecord(this.deps, taskId)) ?? task;
        const status: TaskStatus =
          cancelled && latest.status !== 'cancelled' ? 'cancelled' : latest.status;
        return {
          taskId,
          status,
          cancelled: cancelled || status === 'cancelled',
        } satisfies LlmSettingsResults['cancelTask'];
      }
      case 'submitProgramGeneration': {
        const service = requireProgramGeneration(this.deps);
        const parsed = ProgramGenerationRequestSchema.safeParse(args);
        if (!parsed.success) invalidProgramGenerationArgs();
        return (await service.submit(
          settingsCallerId(context),
          parsed.data,
        )) satisfies LlmSettingsResults['submitProgramGeneration'];
      }
      case 'getProgramGeneration': {
        const service = requireProgramGeneration(this.deps);
        const parsed = ProgramGenerationIdArgsSchema.safeParse(args);
        if (!parsed.success) invalidProgramGenerationArgs();
        return (await service.get(
          settingsCallerId(context),
          parsed.data.generationId,
        )) satisfies LlmSettingsResults['getProgramGeneration'];
      }
      case 'listProgramGenerations': {
        const service = requireProgramGeneration(this.deps);
        const parsed = ProgramGenerationListArgsSchema.safeParse(args);
        if (!parsed.success) invalidProgramGenerationArgs();
        return (await service.list(
          settingsCallerId(context),
          parsed.data.limit,
        )) satisfies LlmSettingsResults['listProgramGenerations'];
      }
      case 'cancelProgramGeneration': {
        const service = requireProgramGeneration(this.deps);
        const parsed = ProgramGenerationIdArgsSchema.safeParse(args);
        if (!parsed.success) invalidProgramGenerationArgs();
        return (await service.cancel(
          settingsCallerId(context),
          parsed.data.generationId,
        )) satisfies LlmSettingsResults['cancelProgramGeneration'];
      }
      case 'applyProgramGeneration': {
        const service = requireProgramGeneration(this.deps);
        const parsed = ProgramGenerationIdArgsSchema.safeParse(args);
        if (!parsed.success) invalidProgramGenerationArgs();
        return (await service.apply(
          settingsCallerId(context),
          parsed.data.generationId,
        )) satisfies LlmSettingsResults['applyProgramGeneration'];
      }
      case 'rejectProgramGeneration': {
        const service = requireProgramGeneration(this.deps);
        const parsed = ProgramGenerationIdArgsSchema.safeParse(args);
        if (!parsed.success) invalidProgramGenerationArgs();
        return (await service.reject(
          settingsCallerId(context),
          parsed.data.generationId,
        )) satisfies LlmSettingsResults['rejectProgramGeneration'];
      }
    }
  }
}

export function createLlmSettingsRouter(deps: LlmSettingsDeps): LlmSettingsRouter {
  return new LlmSettingsRouter(deps);
}

export async function handleLlmSettingsRequest(
  request: unknown,
  depsOrRouter: LlmSettingsDeps | LlmSettingsRouter,
  context: LlmSettingsContext = {},
): Promise<LlmSettingsResponse> {
  if (depsOrRouter instanceof LlmSettingsRouter) {
    return depsOrRouter.handle(request, context);
  }
  const router = createLlmSettingsRouter(depsOrRouter);
  try {
    return await router.handle(request, context);
  } finally {
    await router.flush().catch((error) => {
      reportSafeFailure(depsOrRouter, 'settings.flush', mapSettingsError(error, depsOrRouter));
    });
    router.dispose();
  }
}
