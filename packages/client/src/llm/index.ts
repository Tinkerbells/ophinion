// Thin client bindings for LLM settings slices and settings commands. No provider, web or MCP
// access happens here. Wire contract mirrors daemon `settings.ts`:
//   request  type `llm.settings.request`  `{ requestId, action, args }`
//   response type `llm.settings.response` `{ requestId, action, result, error }`

import type {
  CallerGrant,
  ChatSessionDelete,
  ChatSessionDeleteResult,
  ChatSessionFork,
  ChatSessionSummary,
  ChatSessionUpdate,
  ExerciseAction,
  ExerciseResult,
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
  ProviderModelCuration,
  ProviderTypesResult,
  RoutingConfig,
  StudyAction,
  StudyResult,
  TaskRecord,
  TaskStatus,
  TaskSubmitRequest,
  TaskSubmitResponse,
  ToolGrants,
  ToolGroup,
  ToolGroupState,
  ToolGroupsMeta,
  ToolGroupsSettings,
  ToolSourceSnapshot,
  WebConfigSnapshot,
  WebConfigUpdate,
  GetTutorAccessArgs,
  SetTutorAccessArgs,
  TutorAccess,
  TutorProgramAction,
  TutorProgramReview,
} from '@ophinion/protocol/llm';
import type {
  ProgramGenerationListResult,
  ProgramGenerationRecord,
  ProgramGenerationRequest,
} from '@ophinion/protocol/program';
import {
  ProgramGenerationIdArgsSchema,
  ProgramGenerationListArgsSchema,
  ProgramGenerationListResultSchema,
  ProgramGenerationRecordSchema,
  ProgramGenerationRequestSchema,
} from '@ophinion/protocol/program';
import {
  LLM_ERROR_DETAILS_MAX_ENTRIES,
  LLM_ERROR_DETAILS_MAX_KEY_LENGTH,
  LLM_ERROR_DETAILS_MAX_STRING_LENGTH,
  LLM_ERROR_DOMAIN_CODE_MAX_LENGTH,
  LLM_ERROR_MESSAGE_MAX_LENGTH,
  LLM_ID_MAX_LENGTH,
  isLlmErrorCode,
  llmSyncResources,
} from '@ophinion/protocol/llm';
import type { CollectionState, SyncedStoreRegistry, SyncHost, SyncStore } from '../sync/index.js';
import { SyncRpcError } from '../sync/index.js';
import { LlmSettingsError } from './errors.js';
import {
  parseChatSessionDelete,
  parseChatSessionDeleteResult,
  parseChatSessionFork,
  parseChatSessionSummary,
  parseChatSessionUpdate,
  parseExerciseAction,
  parseExerciseResult,
  parseGetActiveStudyStepArgs,
  parseGetTutorAccessArgs,
  parseProviderModelCuration,
  parseProviderSnapshotResult,
  parseProviderTypesResult,
  parseSetTutorAccessArgs,
  parseStudyAction,
  parseStudyResult,
  parseTaskCancelRequest,
  parseTutorAccess,
  parseTutorProgramAction,
  parseTutorProgramReview,
  parseTaskCancelResult,
  parseTaskQueryResult,
  parseTaskSubmitRequest,
  parseTaskSubmitResult,
} from './validation.js';

export { LlmSettingsError } from './errors.js';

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
  'submitProgramGeneration',
  'getProgramGeneration',
  'listProgramGenerations',
  'cancelProgramGeneration',
  'applyProgramGeneration',
  'rejectProgramGeneration',
  'tutorProgramAction',
  'getTutorAccess',
  'setTutorAccess',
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
  setConsent: {
    consents: { web: boolean; network: boolean; host: boolean; privateNetwork: boolean };
  };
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
  submitProgramGeneration: ProgramGenerationRecord;
  getProgramGeneration: ProgramGenerationRecord;
  listProgramGenerations: ProgramGenerationListResult;
  cancelProgramGeneration: ProgramGenerationRecord;
  applyProgramGeneration: ProgramGenerationRecord;
  rejectProgramGeneration: ProgramGenerationRecord;
  tutorProgramAction: TutorProgramReview;
  getTutorAccess: TutorAccess;
  setTutorAccess: TutorAccess;
}

export interface LlmSettingsClientOptions {
  requestIdFactory?: () => string;
  timeoutMs?: number;
  /**
   * Optional connection gate. When present and returning false, commands reject with a
   * retryable unavailable SyncRpcError without sending anything on the wire.
   */
  isConnected?: () => boolean;
}

let requestCounter = 0;

function defaultRequestId(): string {
  requestCounter += 1;
  return `llm-settings-${requestCounter}`;
}

type ErrorDetailValue = string | number | boolean | null;
type ErrorDetailsResult =
  | { readonly ok: true; readonly details: Record<string, ErrorDetailValue> | undefined }
  | { readonly ok: false };

function readErrorDetail(key: string, entry: unknown): ErrorDetailValue | undefined {
  if (key.length === 0 || key.length > LLM_ERROR_DETAILS_MAX_KEY_LENGTH) return undefined;
  if (typeof entry === 'string') {
    return entry.length <= LLM_ERROR_DETAILS_MAX_STRING_LENGTH ? entry : undefined;
  }
  if (typeof entry === 'number') return Number.isFinite(entry) ? entry : undefined;
  if (typeof entry === 'boolean' || entry === null) return entry;
  return undefined;
}

function readErrorDetails(value: unknown): ErrorDetailsResult {
  if (value === undefined) return { ok: true, details: undefined };
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { ok: false };
  const entries = Object.entries(value);
  if (entries.length > LLM_ERROR_DETAILS_MAX_ENTRIES) return { ok: false };
  const details: Record<string, ErrorDetailValue> = {};
  for (const [key, entry] of entries) {
    const parsed = readErrorDetail(key, entry);
    if (parsed === undefined) return { ok: false };
    details[key] = parsed;
  }
  return { ok: true, details };
}

function readDomainCode(
  value: unknown,
): { ok: true; domainCode: string | undefined } | { ok: false } {
  if (value === undefined) return { ok: true, domainCode: undefined };
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > LLM_ERROR_DOMAIN_CODE_MAX_LENGTH
  ) {
    return { ok: false };
  }
  return { ok: true, domainCode: value };
}

function readErrorEnvelope(value: unknown): LlmErrorEnvelope | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  if (!('code' in value) || !('message' in value) || !('retryable' in value)) return null;
  if (!isLlmErrorCode(value.code) || typeof value.message !== 'string') return null;
  if (
    value.message.length === 0 ||
    value.message.length > LLM_ERROR_MESSAGE_MAX_LENGTH ||
    typeof value.retryable !== 'boolean'
  ) {
    return null;
  }
  const domainCode = readDomainCode('domainCode' in value ? value.domainCode : undefined);
  if (!domainCode.ok) return null;
  const details = readErrorDetails('details' in value ? value.details : undefined);
  if (!details.ok) return null;
  return {
    code: value.code,
    message: value.message,
    retryable: value.retryable,
    ...(domainCode.domainCode !== undefined ? { domainCode: domainCode.domainCode } : {}),
    ...(details.details !== undefined ? { details: details.details } : {}),
  };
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

const MAX_PROVIDER_TYPE_FILTER = 128;

function requireCommandId(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > LLM_ID_MAX_LENGTH ||
    value.trim().length === 0
  ) {
    throw new LlmSettingsError({
      code: 'invalid_request',
      message: `${label} must be a bounded non-empty identifier`,
      retryable: false,
    });
  }
  return value;
}

function validateCommandInput<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    throw new LlmSettingsError({
      code: 'invalid_request',
      message: error instanceof Error ? error.message : 'Command arguments are malformed',
      retryable: false,
    });
  }
}

function validateProviderTypeFilter(types: string[] | undefined): string[] | undefined {
  if (types === undefined) return undefined;
  if (!Array.isArray(types) || types.length > MAX_PROVIDER_TYPE_FILTER) {
    throw new LlmSettingsError({
      code: 'invalid_request',
      message: `types must be an array of at most ${MAX_PROVIDER_TYPE_FILTER} ids`,
      retryable: false,
    });
  }
  const seen = new Set<string>();
  return types.map((entry) => {
    const type = requireCommandId(entry, 'provider type');
    if (seen.has(type)) {
      throw new LlmSettingsError({
        code: 'invalid_request',
        message: 'types must be unique',
        retryable: false,
      });
    }
    seen.add(type);
    return type;
  });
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
  private readonly isConnected: (() => boolean) | undefined;

  constructor(host: SyncHost, options: LlmSettingsClientOptions = {}) {
    this.host = host;
    this.requestIdFactory = options.requestIdFactory ?? defaultRequestId;
    this.timeoutMs = options.timeoutMs;
    this.isConnected = options.isConnected;
  }

  async request<A extends LlmSettingsAction>(
    action: A,
    args: unknown,
  ): Promise<LlmSettingsResults[A]> {
    if (this.isConnected && !this.isConnected()) {
      throw new SyncRpcError({
        code: 'unavailable',
        message: 'Not connected to the daemon',
        retryable: true,
      });
    }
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
    if (!('requestId' in raw) || typeof raw.requestId !== 'string' || raw.requestId !== requestId) {
      throw new LlmSettingsError({
        code: 'internal',
        message: 'Settings response requestId is missing or does not match',
        retryable: false,
      });
    }
    if ('action' in raw && raw.action !== action) {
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
    if (!('result' in raw) || raw.result === undefined) {
      throw new LlmSettingsError({
        code: 'internal',
        message: 'Settings response is missing a result',
        retryable: false,
      });
    }
    return validateResultForAction(action, raw.result);
  }

  setProviderConfig(config: ProviderConfig): Promise<LlmSettingsResults['setProviderConfig']> {
    return this.request('setProviderConfig', { config });
  }

  async setProviderModels(
    configId: string,
    models: ProviderModelCuration,
  ): Promise<LlmSettingsResults['setProviderModels']> {
    const validatedConfigId = requireCommandId(configId, 'configId');
    const validatedModels = validateCommandInput(() =>
      parseProviderModelCuration(models, 'provider model curation'),
    );
    return this.request('setProviderModels', {
      configId: validatedConfigId,
      models: validatedModels,
    });
  }

  async getProviderTypes(types?: string[]): Promise<LlmSettingsResults['getProviderTypes']> {
    const validatedTypes = validateProviderTypeFilter(types);
    return this.request(
      'getProviderTypes',
      validatedTypes === undefined ? {} : { types: validatedTypes },
    );
  }

  async removeProviderConfig(
    configId: string,
  ): Promise<LlmSettingsResults['removeProviderConfig']> {
    return this.request('removeProviderConfig', {
      configId: requireCommandId(configId, 'configId'),
    });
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

  async testProvider(configId: string): Promise<LlmSettingsResults['testProvider']> {
    return this.request('testProvider', { configId: requireCommandId(configId, 'configId') });
  }

  async refreshCatalog(configId: string): Promise<LlmSettingsResults['refreshCatalog']> {
    return this.request('refreshCatalog', { configId: requireCommandId(configId, 'configId') });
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

  async submitTask(request: TaskSubmitRequest): Promise<LlmSettingsResults['submitTask']> {
    return this.request(
      'submitTask',
      validateCommandInput(() => parseTaskSubmitRequest(request)),
    );
  }

  async getTask(taskId: string): Promise<LlmSettingsResults['getTask']> {
    return this.request('getTask', { taskId: requireCommandId(taskId, 'taskId') });
  }

  async cancelTask(taskId: string, chatStop?: boolean): Promise<LlmSettingsResults['cancelTask']> {
    const validated = validateCommandInput(() =>
      parseTaskCancelRequest({
        taskId: requireCommandId(taskId, 'taskId'),
        ...(chatStop !== undefined ? { chatStop } : {}),
      }),
    );
    return this.request(
      'cancelTask',
      validated.chatStop === true
        ? { taskId: validated.taskId, chatStop: true }
        : { taskId: validated.taskId },
    );
  }

  async updateChatSession(
    update: ChatSessionUpdate,
  ): Promise<LlmSettingsResults['updateChatSession']> {
    return this.request(
      'updateChatSession',
      validateCommandInput(() => parseChatSessionUpdate(update)),
    );
  }

  async forkChatSession(fork: ChatSessionFork): Promise<LlmSettingsResults['forkChatSession']> {
    return this.request(
      'forkChatSession',
      validateCommandInput(() => parseChatSessionFork(fork)),
    );
  }

  async deleteChatSession(
    deletion: ChatSessionDelete,
  ): Promise<LlmSettingsResults['deleteChatSession']> {
    return this.request(
      'deleteChatSession',
      validateCommandInput(() => parseChatSessionDelete(deletion)),
    );
  }

  async studyAction(action: StudyAction): Promise<LlmSettingsResults['studyAction']> {
    return this.request(
      'studyAction',
      validateCommandInput(() => parseStudyAction(action)),
    );
  }

  async exerciseAction(args: ExerciseAction): Promise<LlmSettingsResults['exerciseAction']> {
    return this.request(
      'exerciseAction',
      validateCommandInput(() => parseExerciseAction(args)),
    );
  }

  async getActiveStudyStep(
    args: { sessionId?: string } = {},
  ): Promise<LlmSettingsResults['getActiveStudyStep']> {
    return this.request(
      'getActiveStudyStep',
      validateCommandInput(() => parseGetActiveStudyStepArgs(args)),
    );
  }

  async submitProgramGeneration(
    request: ProgramGenerationRequest,
  ): Promise<ProgramGenerationRecord> {
    return this.request(
      'submitProgramGeneration',
      validateCommandInput(() => ProgramGenerationRequestSchema.parse(request)),
    );
  }

  async getProgramGeneration(generationId: string): Promise<ProgramGenerationRecord> {
    return this.request(
      'getProgramGeneration',
      validateCommandInput(() => ProgramGenerationIdArgsSchema.parse({ generationId })),
    );
  }

  async listProgramGenerations(limit?: number): Promise<ProgramGenerationListResult> {
    return this.request(
      'listProgramGenerations',
      validateCommandInput(() =>
        ProgramGenerationListArgsSchema.parse(limit === undefined ? {} : { limit }),
      ),
    );
  }

  async cancelProgramGeneration(generationId: string): Promise<ProgramGenerationRecord> {
    return this.request(
      'cancelProgramGeneration',
      validateCommandInput(() => ProgramGenerationIdArgsSchema.parse({ generationId })),
    );
  }

  async applyProgramGeneration(generationId: string): Promise<ProgramGenerationRecord> {
    return this.request(
      'applyProgramGeneration',
      validateCommandInput(() => ProgramGenerationIdArgsSchema.parse({ generationId })),
    );
  }

  async rejectProgramGeneration(generationId: string): Promise<ProgramGenerationRecord> {
    return this.request(
      'rejectProgramGeneration',
      validateCommandInput(() => ProgramGenerationIdArgsSchema.parse({ generationId })),
    );
  }

  async tutorProgramAction(args: TutorProgramAction): Promise<TutorProgramReview> {
    return this.request(
      'tutorProgramAction',
      validateCommandInput(() => parseTutorProgramAction(args)),
    );
  }

  async getTutorAccess(args: GetTutorAccessArgs): Promise<TutorAccess> {
    return this.request(
      'getTutorAccess',
      validateCommandInput(() => parseGetTutorAccessArgs(args)),
    );
  }

  async setTutorAccess(args: SetTutorAccessArgs): Promise<TutorAccess> {
    return this.request(
      'setTutorAccess',
      validateCommandInput(() => parseSetTutorAccessArgs(args)),
    );
  }
}

const SETTINGS_RESULT_PARSERS: Partial<Record<LlmSettingsAction, (result: unknown) => unknown>> = {
  getProviderTypes: parseProviderTypesResult,
  submitTask: parseTaskSubmitResult,
  getTask: parseTaskQueryResult,
  cancelTask: parseTaskCancelResult,
  updateChatSession: parseChatSessionSummary,
  forkChatSession: parseChatSessionSummary,
  deleteChatSession: parseChatSessionDeleteResult,
  studyAction: parseStudyResult,
  getActiveStudyStep: parseStudyResult,
  exerciseAction: parseExerciseResult,
  setProviderConfig: parseProviderSnapshotResult,
  setProviderModels: parseProviderSnapshotResult,
  testProvider: parseProviderSnapshotResult,
  refreshCatalog: parseProviderSnapshotResult,
  listProgramGenerations: (result) => ProgramGenerationListResultSchema.parse(result),
  submitProgramGeneration: (result) => ProgramGenerationRecordSchema.parse(result),
  getProgramGeneration: (result) => ProgramGenerationRecordSchema.parse(result),
  cancelProgramGeneration: (result) => ProgramGenerationRecordSchema.parse(result),
  applyProgramGeneration: (result) => ProgramGenerationRecordSchema.parse(result),
  rejectProgramGeneration: (result) => ProgramGenerationRecordSchema.parse(result),
  tutorProgramAction: parseTutorProgramReview,
  getTutorAccess: parseTutorAccess,
  setTutorAccess: parseTutorAccess,
};

function validateResultForAction<A extends LlmSettingsAction>(
  action: A,
  result: unknown,
): LlmSettingsResults[A] {
  try {
    const parse = SETTINGS_RESULT_PARSERS[action];
    return (parse === undefined ? result : parse(result)) as LlmSettingsResults[A];
  } catch (error) {
    throw new LlmSettingsError({
      code: 'internal',
      message: error instanceof Error ? error.message : 'Malformed settings response',
      retryable: false,
    });
  }
}

export function createLlmSettingsClient(
  host: SyncHost,
  options: LlmSettingsClientOptions = {},
): LlmSettingsClient {
  return new LlmSettingsClient(host, options);
}

export { SyncRpcError };
export { llmSyncResources } from '@ophinion/protocol/llm';
export {
  ProviderCatalogController,
  classifyProviderCatalog,
  createProviderCatalogController,
  DEFAULT_PROVIDER_FRESHNESS_WINDOW_MS,
  type ProviderCatalogCommands,
  type ProviderCatalogControllerOptions,
  type ProviderCatalogError,
  type ProviderCatalogFreshness,
  type ProviderCatalogFreshnessOptions,
  type ProviderCatalogFreshnessReason,
  type ProviderCatalogRefreshOutcome,
  type ProviderCatalogView,
  type ProviderRefreshBackoff,
} from './provider-catalog.js';
export {
  createProviderTypesCache,
  type ProviderTypesCache,
  type ProviderTypesCacheOptions,
} from './provider-types-cache.js';
export {
  createLlmProviderSyncPersistence,
  LLM_PERSISTENT_PARTITIONS,
  type LlmProviderSyncPersistenceOptions,
} from './persistence.js';
export {
  DEFAULT_LLM_TASK_POLL_FACTOR,
  DEFAULT_LLM_TASK_POLL_INITIAL_MS,
  DEFAULT_LLM_TASK_POLL_MAX_MS,
  LLM_ROUTE_ID_MAX_LENGTH,
  LLM_ROUTE_ID_SEPARATOR,
  decodeLlmRouteId,
  encodeLlmRouteId,
  isTerminalTaskStatus,
  runLlmTask,
  waitForLlmTask,
  type LlmTaskClient,
  type LlmTaskOutcome,
  type LlmTaskPollBackoff,
  type LlmTaskRunOptions,
  type LlmTaskSubmitClient,
  type LlmTaskWaitOptions,
} from './tasks.js';
export {
  DEFAULT_PROGRAM_GENERATION_POLL_FACTOR,
  DEFAULT_PROGRAM_GENERATION_POLL_INITIAL_MS,
  DEFAULT_PROGRAM_GENERATION_POLL_MAX_MS,
  PROGRAM_GENERATION_RUN_MAX_WALL_MS,
  ProgramGenerationTimeoutError,
  isTerminalProgramGenerationStatus,
  runProgramGeneration,
  type ProgramGenerationClient,
  type ProgramGenerationPollBackoff,
  type ProgramGenerationRunOptions,
} from './program-generation.js';
export {
  chatSessionsReducer,
  chatTranscriptReducer,
  createChatSessionsReducer,
  createChatTranscriptReducer,
  openChatSessionsStream,
  openChatTranscriptStream,
  type ChatHistoryReducerOptions,
  type ChatHistoryStream,
  type ChatSessionsReducer,
  type ChatTranscriptReducer,
  type ChatTranscriptState,
} from './chat-history.js';
export {
  createTaskContentReducer,
  openTaskContentStream,
  parseTaskContentDelta,
  parseTaskContentSnapshot,
  taskContentReducer,
  taskContentStateFromResult,
  type TaskContentReducer,
  type TaskContentReducerOptions,
  type TaskContentResult,
  type TaskContentState,
  type TaskContentStream,
} from './task-content.js';
export type { AsyncKeyValueStorage, ManagedSyncPersistence } from '../sync/index.js';
export type {
  CallerGrants,
  CatalogModel,
  ChatAssistantMessage,
  ChatLearnerMessage,
  ChatMessage,
  ChatSessionDelete,
  ChatSessionDeleteResult,
  ChatSessionFork,
  ChatSessionSummary,
  ChatSessionUpdate,
  ChatSessionsEvent,
  ChatSessionsSnapshot,
  ChatStudyMessage,
  ChatTextMessage,
  ChatTranscriptEvent,
  ChatTranscriptSnapshot,
  ChatTurn,
  ChatTurnTutor,
  ExerciseAction,
  ExerciseActivity,
  ExerciseActivityKind,
  ExerciseAssistance,
  ExerciseDraft,
  ExerciseFeedback,
  ExerciseFormat,
  ExerciseItem,
  ExerciseJob,
  ExerciseJobStatus,
  ExerciseMode,
  ExerciseMove,
  ExerciseOrigin,
  ExercisePin,
  ExercisePreview,
  ExerciseRating,
  ExerciseResult,
  ExerciseStage,
  ExerciseStatus,
  ExerciseSummary,
  ExerciseVerdict,
  GetActiveStudyStepArgs,
  GetTutorAccessArgs,
  PermissionRequest,
  PermissionResponse,
  PermissionResolution,
  ProviderCapabilities,
  ProviderCatalog,
  ProviderConfig,
  ProviderConfigField,
  ProviderConfigFieldVisibility,
  ProviderConfigOption,
  ProviderConfigSnapshot,
  ProviderConfigValue,
  ProviderManualModel,
  ProviderModelCuration,
  ProviderStatus,
  ProviderTypeMetadata,
  ProviderTypesResult,
  Route,
  RoutingConfig,
  StudyAction,
  StudyAnswerRequest,
  StudyBeginRequest,
  StudyConfirmRequest,
  StudyEmptyReason,
  StudyMode,
  StudyOutcome,
  StudyPhase,
  StudyReason,
  StudyResult,
  StudyRevealRequest,
  StudySkipRequest,
  StudyStartAction,
  StudyStartRequest,
  StudyStep,
  SetTutorAccessArgs,
  TaskContentDelta,
  TaskContentKind,
  TaskContentSnapshot,
  TaskContentSyncArgs,
  TaskRecord,
  TaskRequest,
  TaskRoute,
  TaskStatus,
  TaskSubmitRequest,
  TaskSubmitResponse,
  ToolDefinition,
  ToolPolicy,
  ToolSourceSnapshot,
  WebConfigSnapshot,
  TutorAccess,
  TutorAssessmentEffect,
  TutorEffect,
  TutorEffectMode,
  TutorIntent,
  TutorPresentEffect,
  TutorProgram,
  TutorProgramAction,
  TutorProgramEffect,
  TutorProgramReview,
} from '@ophinion/protocol/llm';
export type {
  ProgramGenerationError,
  ProgramGenerationListResult,
  ProgramGenerationRecord,
  ProgramGenerationRequest,
  ProgramGenerationSource,
  ProgramGenerationSourceSummary,
  ProgramGenerationStatus,
} from '@ophinion/protocol/program';
