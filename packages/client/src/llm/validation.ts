// Structural validators for LLM settings responses and persisted provider snapshots. The client
// never trusts command payloads blindly: daemon responses are validated, reconstructed with known
// non-secret fields only, and cached data is sanitized before it reaches disk.

import {
  ChatMessageSchema,
  ChatSessionDeleteResultSchema,
  ChatSessionDeleteSchema,
  ChatSessionForkSchema,
  ChatSessionSummarySchema,
  ChatSessionUpdateSchema,
  ChatSessionsEventSchema,
  ChatSessionsSnapshotSchema,
  ChatTranscriptEventSchema,
  ChatTranscriptSnapshotSchema,
  ChatTurnSchema,
  ExerciseActionSchema,
  ExerciseResultSchema,
  GetActiveStudyStepArgsSchema,
  GetTutorAccessArgsSchema,
  SetTutorAccessArgsSchema,
  StudyActionSchema,
  StudyResultSchema,
  StudyStepSchema,
  TaskSubmitRequestSchema,
  TutorAccessSchema,
  TutorProgramActionSchema,
  TutorProgramReviewSchema,
  HARNESS_PERMISSION_TIERS,
  LLM_CALLER_ID_MAX_LENGTH,
  LLM_CATALOG_MAX_MODELS,
  LLM_DIAGNOSTIC_MAX_LENGTH,
  LLM_ERROR_DETAILS_MAX_ENTRIES,
  LLM_ERROR_DETAILS_MAX_KEY_LENGTH,
  LLM_ERROR_DETAILS_MAX_STRING_LENGTH,
  LLM_ERROR_DOMAIN_CODE_MAX_LENGTH,
  LLM_ERROR_MESSAGE_MAX_LENGTH,
  LLM_HIDDEN_MODELS_MAX_COUNT,
  LLM_ID_MAX_LENGTH,
  LLM_IDEMPOTENCY_KEY_MAX_LENGTH,
  LLM_IMAGE_BASE64_MAX_LENGTH,
  LLM_IMAGES_MAX_COUNT,
  LLM_JSON_MAX_DEPTH,
  LLM_KEY_MAX_LENGTH,
  LLM_LABEL_MAX_LENGTH,
  LLM_MANUAL_MODELS_MAX_COUNT,
  LLM_MAX_JSON_SCHEMA_NODES,
  LLM_MESSAGES_MAX_COUNT,
  LLM_MESSAGE_MAX_LENGTH,
  LLM_MODEL_ID_MAX_LENGTH,
  LLM_PURPOSE_MAX_LENGTH,
  LLM_ROUTE_FALLBACK_MAX_COUNT,
  LLM_SETTINGS_MAX_KEYS,
  LLM_SETTINGS_STRING_MAX_LENGTH,
  LLM_TASK_MAX_COST_USD,
  LLM_TASK_MAX_TOKENS,
  LLM_TASK_MAX_WALL_MS,
  LLM_TASK_RESULT_MAX_LENGTH,
  LLM_TIMESTAMP_MAX_LENGTH,
  LLM_TOOL_CALLS_MAX_COUNT,
  LLM_TOOL_DENY_MESSAGE_MAX_LENGTH,
  LLM_TOOL_LIST_MAX_COUNT,
  LLM_TOOL_NAME_MAX_LENGTH,
  LLM_TOOL_PREAPPROVED_MAX_COUNT,
  LLM_WORKSPACE_ID_MAX_LENGTH,
  PROVIDER_STATUSES,
  TASK_STATUSES,
  TOOL_CATEGORIES,
  isLlmErrorCode,
  type CatalogModel,
  type ChatMessage,
  type ChatSessionDelete,
  type ChatSessionFork,
  type ChatSessionSummary,
  type ChatSessionUpdate,
  type ChatSessionsEvent,
  type ChatSessionsSnapshot,
  type ChatTranscriptEvent,
  type ChatTranscriptSnapshot,
  type ChatTurn,
  type ChatSessionDeleteResult,
  type ExerciseAction,
  type ExerciseResult,
  type GetActiveStudyStepArgs,
  type GetTutorAccessArgs,
  type JsonObject,
  type JsonValue,
  type LlmErrorEnvelope,
  type ModelPricing,
  type PermissionSummary,
  type ProviderCapabilities,
  type ProviderCatalog,
  type ProviderConfigField,
  type ProviderConfigFieldVisibility,
  type ProviderConfigSnapshot,
  type ProviderConfigValue,
  type ProviderConsents,
  type ProviderManualModel,
  type ProviderModelCuration,
  type ProviderStatus,
  type ProviderStatusInfo,
  type ProviderToolPolicy,
  type ProviderTypeMetadata,
  type ProviderTypesResult,
  type RouteFallbackSnapshot,
  type RouteSnapshot,
  type SetTutorAccessArgs,
  type StudyAction,
  type StudyResult,
  type StudyStep,
  type TaskBudget,
  type TutorAccess,
  type TutorProgramAction,
  type TutorProgramReview,
  type TaskCancelResponse,
  type TaskCapabilityRequirements,
  type TaskImage,
  type TaskMessage,
  type TaskRecord,
  type TaskRequest,
  type TaskResult,
  type TaskRoute,
  type TaskStatus,
  type TaskSubmitRequest,
  type TaskSubmitResponse,
  type TaskToolRequirements,
  type TaskUsage,
  type ToolCallSummary,
  type ToolCallsSummary,
  type ToolPolicy,
  type ToolRef,
  type ToolSourceRef,
  type WorkspaceSpec,
} from '@ophinion/protocol/llm';

const MAX_PROVIDER_TYPES = 128;
const MAX_DAEMON_ID_LENGTH = 128;
const MAX_THINKING_OPTIONS = 64;
const PROVIDER_STATUS_SET: ReadonlySet<string> = new Set(PROVIDER_STATUSES);
const TOOL_CATEGORY_SET: ReadonlySet<string> = new Set(TOOL_CATEGORIES);
const PERMISSION_TIER_SET: ReadonlySet<string> = new Set(HARNESS_PERMISSION_TIERS);
const SECRET_SETTING_SUFFIX = /(secret|token|password|passwd|credential|api[-_]?key)$/i;
const SECRET_SETTING_PREFIX = /^(secret|password|passwd|credential|api[-_]?key)/i;
const TASK_STATUS_SET: ReadonlySet<string> = new Set(TASK_STATUSES);
const TASK_ROLE_SET: ReadonlySet<string> = new Set(['system', 'user', 'assistant', 'tool']);
const TOOL_CALL_STATUS_SET: ReadonlySet<string> = new Set([
  'succeeded',
  'failed',
  'denied',
  'cancelled',
]);
const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PROVIDER_TYPE_PATTERN = /^[a-z][a-z0-9-]*$/;
const MAX_TASK_STRUCTURED_JSON_NODES = 100_000;
const HOST_PATH_PATTERN =
  /(^|[\s"'(=])((?:\/(?:home|Users|root|tmp|var|etc|opt|usr|mnt)\/|[A-Za-z]:\\)[^\s"'`)]+)/g;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(label: string, detail: string): never {
  throw new Error(`Malformed ${label}: ${detail}`);
}

function requireString(value: unknown, max: number, label: string, detail: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    invalid(label, detail);
  }
  return value;
}

function requireNonBlankString(value: unknown, max: number, label: string, detail: string): string {
  const text = requireString(value, max, label, detail);
  if (text.trim().length === 0) invalid(label, detail);
  return text;
}

function optionalString(
  value: unknown,
  max: number,
  label: string,
  detail: string,
): string | undefined {
  if (value === undefined) return undefined;
  return requireString(value, max, label, detail);
}

/** Optional text that may be empty, matching the wire schema for descriptions/defaults. */
function optionalBoundedText(
  value: unknown,
  max: number,
  label: string,
  detail: string,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > max) invalid(label, detail);
  return value;
}

function optionalNonBlankString(
  value: unknown,
  max: number,
  label: string,
  detail: string,
): string | undefined {
  if (value === undefined) return undefined;
  return requireNonBlankString(value, max, label, detail);
}

function requireBoolean(value: unknown, label: string, detail: string): boolean {
  if (typeof value !== 'boolean') invalid(label, detail);
  return value;
}

function optionalBoolean(value: unknown, label: string, detail: string): boolean | undefined {
  if (value === undefined) return undefined;
  return requireBoolean(value, label, detail);
}

function requireFiniteNumber(value: unknown, label: string, detail: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) invalid(label, detail);
  return value;
}

function optionalFiniteNumber(value: unknown, label: string, detail: string): number | undefined {
  if (value === undefined) return undefined;
  return requireFiniteNumber(value, label, detail);
}

function requirePositiveInteger(value: unknown, label: string, detail: string): number {
  const number = requireFiniteNumber(value, label, detail);
  if (!Number.isInteger(number) || number <= 0) invalid(label, detail);
  return number;
}

function requireNonNegativeInteger(value: unknown, label: string, detail: string): number {
  const number = requireFiniteNumber(value, label, detail);
  if (!Number.isInteger(number) || number < 0) invalid(label, detail);
  return number;
}

function requireNonNegativeFinite(value: unknown, label: string, detail: string): number {
  const number = requireFiniteNumber(value, label, detail);
  if (number < 0) invalid(label, detail);
  return number;
}

function requireBoundedText(value: unknown, max: number, label: string, detail: string): string {
  if (typeof value !== 'string' || value.length > max) invalid(label, detail);
  return value;
}

function optionalNullableString(
  value: unknown,
  max: number,
  label: string,
  detail: string,
): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return requireNonBlankString(value, max, label, detail);
}

function requireConfigValue(value: unknown, label: string, detail: string): ProviderConfigValue {
  if (typeof value === 'string') {
    if (value.length > LLM_SETTINGS_STRING_MAX_LENGTH) invalid(label, detail);
    return value;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'boolean') return value;
  invalid(label, detail);
}

function parseStringArray(value: unknown, label: string, detail: string): string[] {
  if (!Array.isArray(value) || value.length > LLM_TOOL_LIST_MAX_COUNT) invalid(label, detail);
  return value.map((entry) => requireString(entry, LLM_SETTINGS_STRING_MAX_LENGTH, label, detail));
}

function parsePricing(value: unknown, label: string): ModelPricing {
  if (!isRecord(value)) invalid(label, 'pricing is malformed');
  const inputPerMillion = optionalFiniteNumber(
    value.inputPerMillion,
    label,
    'pricing is malformed',
  );
  const outputPerMillion = optionalFiniteNumber(
    value.outputPerMillion,
    label,
    'pricing is malformed',
  );
  if (inputPerMillion !== undefined && inputPerMillion < 0) invalid(label, 'pricing is malformed');
  if (outputPerMillion !== undefined && outputPerMillion < 0) {
    invalid(label, 'pricing is malformed');
  }
  return {
    ...(inputPerMillion !== undefined ? { inputPerMillion } : {}),
    ...(outputPerMillion !== undefined ? { outputPerMillion } : {}),
  };
}

function parseManualModel(value: unknown, label: string): ProviderManualModel {
  if (!isRecord(value)) invalid(label, 'manual model is malformed');
  const id = requireNonBlankString(value.id, LLM_MODEL_ID_MAX_LENGTH, label, 'model id');
  const modelLabel = optionalNonBlankString(
    value.label,
    LLM_LABEL_MAX_LENGTH,
    label,
    'model label',
  );
  const contextWindow =
    value.contextWindow === undefined
      ? undefined
      : requirePositiveInteger(value.contextWindow, label, 'contextWindow');
  const maxOutputTokens =
    value.maxOutputTokens === undefined
      ? undefined
      : requirePositiveInteger(value.maxOutputTokens, label, 'maxOutputTokens');
  const supportsTools = optionalBoolean(value.supportsTools, label, 'supportsTools');
  const supportsStructuredOutput = optionalBoolean(
    value.supportsStructuredOutput,
    label,
    'supportsStructuredOutput',
  );
  const supportsVision = optionalBoolean(value.supportsVision, label, 'supportsVision');
  let thinkingOptions: string[] | undefined;
  if (value.thinkingOptions !== undefined) {
    if (
      !Array.isArray(value.thinkingOptions) ||
      value.thinkingOptions.length > MAX_THINKING_OPTIONS
    ) {
      invalid(label, 'thinkingOptions is malformed');
    }
    thinkingOptions = value.thinkingOptions.map((entry) =>
      requireNonBlankString(entry, LLM_LABEL_MAX_LENGTH, label, 'thinking option'),
    );
  }
  const pricing = value.pricing === undefined ? undefined : parsePricing(value.pricing, label);
  return {
    id,
    ...(modelLabel !== undefined ? { label: modelLabel } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(supportsTools !== undefined ? { supportsTools } : {}),
    ...(supportsStructuredOutput !== undefined ? { supportsStructuredOutput } : {}),
    ...(supportsVision !== undefined ? { supportsVision } : {}),
    ...(thinkingOptions !== undefined ? { thinkingOptions } : {}),
    ...(pricing !== undefined ? { pricing } : {}),
  };
}

export function parseProviderModelCuration(
  value: unknown,
  label = 'provider snapshot response',
): ProviderModelCuration {
  if (!isRecord(value)) invalid(label, 'models curation is malformed');
  if (!Array.isArray(value.manual) || value.manual.length > LLM_MANUAL_MODELS_MAX_COUNT) {
    invalid(label, 'manual models are malformed');
  }
  if (!Array.isArray(value.hidden) || value.hidden.length > LLM_HIDDEN_MODELS_MAX_COUNT) {
    invalid(label, 'hidden models are malformed');
  }
  return {
    manual: value.manual.map((entry) => parseManualModel(entry, label)),
    hidden: value.hidden.map((entry) =>
      requireNonBlankString(entry, LLM_MODEL_ID_MAX_LENGTH, label, 'hidden model id'),
    ),
  };
}

function parseCatalogModel(value: unknown, label: string): CatalogModel {
  if (!isRecord(value)) invalid(label, 'catalog model is malformed');
  const id = requireNonBlankString(value.id, LLM_MODEL_ID_MAX_LENGTH, label, 'model id');
  const modelLabel = requireNonBlankString(value.label, LLM_LABEL_MAX_LENGTH, label, 'model label');
  const supportsTools = requireBoolean(value.supportsTools, label, 'model supportsTools');
  const contextWindow =
    value.contextWindow === undefined
      ? undefined
      : requirePositiveInteger(value.contextWindow, label, 'contextWindow');
  const maxOutputTokens =
    value.maxOutputTokens === undefined
      ? undefined
      : requirePositiveInteger(value.maxOutputTokens, label, 'maxOutputTokens');
  const supportsStructuredOutput = optionalBoolean(
    value.supportsStructuredOutput,
    label,
    'supportsStructuredOutput',
  );
  const supportsVision = optionalBoolean(value.supportsVision, label, 'supportsVision');
  let thinkingOptions: string[] | undefined;
  if (value.thinkingOptions !== undefined) {
    if (
      !Array.isArray(value.thinkingOptions) ||
      value.thinkingOptions.length > MAX_THINKING_OPTIONS
    ) {
      invalid(label, 'thinkingOptions is malformed');
    }
    thinkingOptions = value.thinkingOptions.map((entry) =>
      requireNonBlankString(entry, LLM_LABEL_MAX_LENGTH, label, 'thinking option'),
    );
  }
  const pricing = value.pricing === undefined ? undefined : parsePricing(value.pricing, label);
  return {
    id,
    label: modelLabel,
    supportsTools,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(supportsStructuredOutput !== undefined ? { supportsStructuredOutput } : {}),
    ...(supportsVision !== undefined ? { supportsVision } : {}),
    ...(thinkingOptions !== undefined ? { thinkingOptions } : {}),
    ...(pricing !== undefined ? { pricing } : {}),
  };
}

function parseCatalog(value: unknown, label: string): ProviderCatalog {
  if (!isRecord(value)) invalid(label, 'catalog is malformed');
  if (!Array.isArray(value.models) || value.models.length > LLM_CATALOG_MAX_MODELS) {
    invalid(label, 'catalog models are malformed');
  }
  const fetchedAt = optionalString(
    value.fetchedAt,
    LLM_TIMESTAMP_MAX_LENGTH,
    label,
    'catalog fetchedAt',
  );
  const stale = optionalBoolean(value.stale, label, 'catalog stale');
  return {
    models: value.models.map((entry) => parseCatalogModel(entry, label)),
    ...(fetchedAt !== undefined ? { fetchedAt } : {}),
    ...(stale !== undefined ? { stale } : {}),
  };
}

function parseSettings(value: unknown, label: string): Record<string, ProviderConfigValue> {
  if (!isRecord(value)) invalid(label, 'settings are malformed');
  const entries = Object.entries(value);
  if (entries.length > LLM_SETTINGS_MAX_KEYS) invalid(label, 'settings are too large');
  const settings: Record<string, ProviderConfigValue> = {};
  for (const [key, entry] of entries) {
    if (key.length === 0 || key.length > LLM_KEY_MAX_LENGTH) {
      invalid(label, 'settings are malformed');
    }
    settings[key] = requireConfigValue(entry, label, 'settings are malformed');
  }
  return settings;
}

function parseToolPolicy(value: unknown, label: string): ProviderToolPolicy {
  if (!isRecord(value)) invalid(label, 'tools are malformed');
  return {
    enabled: requireBoolean(value.enabled, label, 'tools.enabled'),
    disabledTools: parseStringArray(value.disabledTools, label, 'tools.disabledTools'),
  };
}

function parseStatus(value: unknown, label: string): ProviderStatusInfo {
  if (!isRecord(value)) invalid(label, 'status is malformed');
  const state = requireString(value.state, LLM_LABEL_MAX_LENGTH, label, 'status state');
  if (!PROVIDER_STATUS_SET.has(state)) invalid(label, 'status state is unknown');
  const diagnostic = optionalBoundedText(
    value.diagnostic,
    LLM_DIAGNOSTIC_MAX_LENGTH,
    label,
    'status diagnostic',
  );
  return {
    state: state as ProviderStatus,
    ...(diagnostic !== undefined ? { diagnostic } : {}),
  };
}

function parseCapabilities(value: unknown, label: string): ProviderCapabilities {
  if (!isRecord(value)) invalid(label, 'capabilities are malformed');
  const toolCategories = parseStringArray(value.toolCategories, label, 'toolCategories');
  if (!toolCategories.every((entry) => TOOL_CATEGORY_SET.has(entry))) {
    invalid(label, 'toolCategories are unknown');
  }
  const permissionTiers = parseStringArray(value.permissionTiers, label, 'permissionTiers');
  if (!permissionTiers.every((entry) => PERMISSION_TIER_SET.has(entry))) {
    invalid(label, 'permissionTiers are unknown');
  }
  const streaming = requireBoolean(value.streaming, label, 'streaming');
  const reasoningStream = optionalBoolean(value.reasoningStream, label, 'reasoningStream');
  const isolatedMcpTools = optionalBoolean(value.isolatedMcpTools, label, 'isolatedMcpTools');
  const webTools = optionalBoolean(value.webTools, label, 'webTools');
  return {
    structuredOutput: requireBoolean(value.structuredOutput, label, 'structuredOutput'),
    streaming,
    ...(streaming && reasoningStream === true ? { reasoningStream: true } : {}),
    vision: requireBoolean(value.vision, label, 'vision'),
    toolCalling: requireBoolean(value.toolCalling, label, 'toolCalling'),
    harnessTools: requireBoolean(value.harnessTools, label, 'harnessTools'),
    coreMcpTools: requireBoolean(value.coreMcpTools, label, 'coreMcpTools'),
    ...(isolatedMcpTools !== undefined ? { isolatedMcpTools } : {}),
    ...(webTools !== undefined ? { webTools } : {}),
    toolCategories: toolCategories as ProviderCapabilities['toolCategories'],
    permissionTiers: permissionTiers as ProviderCapabilities['permissionTiers'],
    usageReporting: requireBoolean(value.usageReporting, label, 'usageReporting'),
    costReporting: requireBoolean(value.costReporting, label, 'costReporting'),
    modelDiscovery: requireBoolean(value.modelDiscovery, label, 'modelDiscovery'),
  };
}

function parseConsents(value: unknown, label: string): ProviderConsents {
  if (!isRecord(value)) invalid(label, 'consents are malformed');
  return {
    hostTools: requireBoolean(value.hostTools, label, 'consents.hostTools'),
    network: requireBoolean(value.network, label, 'consents.network'),
  };
}

function filterSecretSettings(
  settings: Record<string, ProviderConfigValue>,
  secretPresence: Record<string, boolean>,
): Record<string, ProviderConfigValue> {
  const filtered: Record<string, ProviderConfigValue> = {};
  for (const [key, entry] of Object.entries(settings)) {
    if (Object.hasOwn(secretPresence, key)) continue;
    if (SECRET_SETTING_SUFFIX.test(key) || SECRET_SETTING_PREFIX.test(key)) continue;
    filtered[key] = entry;
  }
  return filtered;
}

function parsePresence(value: unknown, label: string): Record<string, boolean> {
  if (!isRecord(value)) invalid(label, 'secretPresence is malformed');
  const entries = Object.entries(value);
  if (entries.length > LLM_SETTINGS_MAX_KEYS) invalid(label, 'secretPresence is too large');
  const presence: Record<string, boolean> = {};
  for (const [key, entry] of entries) {
    if (key.length === 0 || key.length > LLM_KEY_MAX_LENGTH || typeof entry !== 'boolean') {
      invalid(label, 'secretPresence is malformed');
    }
    presence[key] = entry;
  }
  return presence;
}

/** Validates a provider snapshot and keeps only known non-secret fields. */
export function parseProviderConfigSnapshot(
  value: unknown,
  label = 'provider snapshot response',
): ProviderConfigSnapshot {
  if (!isRecord(value)) invalid(label, 'snapshot must be an object');
  const id = requireString(value.id, LLM_ID_MAX_LENGTH, label, 'provider id');
  const type = requireString(value.type, LLM_ID_MAX_LENGTH, label, 'provider type');
  if (!PROVIDER_TYPE_PATTERN.test(type)) invalid(label, 'provider type');
  const providerLabel = requireString(value.label, LLM_LABEL_MAX_LENGTH, label, 'provider label');
  const enabled = requireBoolean(value.enabled, label, 'provider enabled');
  const rawSettings = parseSettings(value.settings, label);
  const tools = parseToolPolicy(value.tools, label);
  const models =
    value.models === undefined ? undefined : parseProviderModelCuration(value.models, label);
  const updatedAt = optionalString(value.updatedAt, LLM_TIMESTAMP_MAX_LENGTH, label, 'updatedAt');
  const status = parseStatus(value.status, label);
  const diagnostic = optionalBoundedText(
    value.diagnostic,
    LLM_DIAGNOSTIC_MAX_LENGTH,
    label,
    'diagnostic',
  );
  const capabilities = parseCapabilities(value.capabilities, label);
  const catalog = parseCatalog(value.catalog, label);
  const consents = parseConsents(value.consents, label);
  const secretPresence = parsePresence(value.secretPresence, label);
  const settings = filterSecretSettings(rawSettings, secretPresence);
  return {
    id,
    type,
    label: providerLabel,
    enabled,
    settings,
    tools,
    ...(models !== undefined ? { models } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    status,
    ...(diagnostic !== undefined ? { diagnostic } : {}),
    capabilities,
    catalog,
    consents,
    secretPresence,
  };
}

function parseVisibility(value: unknown, label: string): ProviderConfigFieldVisibility | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) invalid(label, 'visibleWhen is malformed');
  const field = requireNonBlankString(value.field, LLM_KEY_MAX_LENGTH, label, 'visibleWhen.field');
  const equals = requireConfigValue(value.equals, label, 'visibleWhen.equals');
  return { field, equals };
}

interface ConfigFieldBase {
  key: string;
  label: string;
  description?: string;
  required?: boolean;
  placeholder?: string;
  visibleWhen?: ProviderConfigFieldVisibility;
}

function parseConfigFieldBase(value: Record<string, unknown>, label: string): ConfigFieldBase {
  const key = requireNonBlankString(value.key, LLM_KEY_MAX_LENGTH, label, 'config field key');
  const fieldLabel = requireString(value.label, LLM_LABEL_MAX_LENGTH, label, 'config field label');
  const description = optionalBoundedText(
    value.description,
    LLM_DIAGNOSTIC_MAX_LENGTH,
    label,
    'config field description',
  );
  const required = optionalBoolean(value.required, label, 'config field required');
  const placeholder = optionalBoundedText(
    value.placeholder,
    LLM_SETTINGS_STRING_MAX_LENGTH,
    label,
    'config field placeholder',
  );
  const visibleWhen = parseVisibility(value.visibleWhen, label);
  return {
    key,
    label: fieldLabel,
    ...(description !== undefined ? { description } : {}),
    ...(required !== undefined ? { required } : {}),
    ...(placeholder !== undefined ? { placeholder } : {}),
    ...(visibleWhen !== undefined ? { visibleWhen } : {}),
  };
}

function parseSelectOptions(
  value: unknown,
  label: string,
): Array<{ value: string; label: string }> {
  if (!Array.isArray(value) || value.length === 0) {
    invalid(label, 'select options are malformed');
  }
  if (value.length > LLM_TOOL_LIST_MAX_COUNT) invalid(label, 'select options are too many');
  return value.map((entry) => {
    if (!isRecord(entry)) invalid(label, 'select option is malformed');
    return {
      value: requireString(entry.value, LLM_SETTINGS_STRING_MAX_LENGTH, label, 'option value'),
      label: requireString(entry.label, LLM_LABEL_MAX_LENGTH, label, 'option label'),
    };
  });
}

function parseTextField(
  base: ConfigFieldBase,
  value: Record<string, unknown>,
  label: string,
  kind: 'text' | 'command',
): ProviderConfigField {
  const defaultValue = optionalBoundedText(
    value.defaultValue,
    LLM_SETTINGS_STRING_MAX_LENGTH,
    label,
    'defaultValue',
  );
  return { ...base, kind, ...(defaultValue !== undefined ? { defaultValue } : {}) };
}

function parseNumberField(
  base: ConfigFieldBase,
  value: Record<string, unknown>,
  label: string,
): ProviderConfigField {
  const min = optionalFiniteNumber(value.min, label, 'number min');
  const max = optionalFiniteNumber(value.max, label, 'number max');
  const step = optionalFiniteNumber(value.step, label, 'number step');
  if (step !== undefined && step <= 0) invalid(label, 'number step must be positive');
  const defaultValue = optionalFiniteNumber(value.defaultValue, label, 'number defaultValue');
  return {
    ...base,
    kind: 'number',
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
    ...(step !== undefined ? { step } : {}),
    ...(defaultValue !== undefined ? { defaultValue } : {}),
  };
}

function parseSelectField(
  base: ConfigFieldBase,
  value: Record<string, unknown>,
  label: string,
): ProviderConfigField {
  const defaultValue = optionalBoundedText(
    value.defaultValue,
    LLM_SETTINGS_STRING_MAX_LENGTH,
    label,
    'defaultValue',
  );
  return {
    ...base,
    kind: 'select',
    options: parseSelectOptions(value.options, label),
    ...(defaultValue !== undefined ? { defaultValue } : {}),
  };
}

function parseConfigField(value: unknown, label: string): ProviderConfigField {
  if (!isRecord(value)) invalid(label, 'config field is malformed');
  const kind = requireString(value.kind, 32, label, 'config field kind');
  const base = parseConfigFieldBase(value, label);
  switch (kind) {
    case 'text':
    case 'command':
      return parseTextField(base, value, label, kind);
    case 'secret':
      return { ...base, kind };
    case 'toggle': {
      const defaultValue = optionalBoolean(value.defaultValue, label, 'defaultValue');
      return { ...base, kind, ...(defaultValue !== undefined ? { defaultValue } : {}) };
    }
    case 'number':
      return parseNumberField(base, value, label);
    case 'select':
      return parseSelectField(base, value, label);
    default:
      invalid(label, `unknown config field kind '${kind}'`);
  }
}

function parseProviderTypeMetadata(value: unknown): ProviderTypeMetadata {
  const label = 'provider types response';
  if (!isRecord(value)) invalid(label, 'provider type is malformed');
  const type = requireNonBlankString(value.type, LLM_ID_MAX_LENGTH, label, 'provider type');
  if (!PROVIDER_TYPE_PATTERN.test(type)) invalid(label, 'provider type');
  const typeLabel = requireString(value.label, LLM_LABEL_MAX_LENGTH, label, 'provider type label');
  if (!Array.isArray(value.configFields) || value.configFields.length > LLM_SETTINGS_MAX_KEYS) {
    invalid(label, 'configFields are malformed');
  }
  return {
    type,
    label: typeLabel,
    configFields: value.configFields.map((entry) => parseConfigField(entry, label)),
  };
}

/** Validates provider-type metadata and strips unknown or value-carrying fields. */
export function parseProviderTypesResult(
  value: unknown,
  label = 'provider types response',
): ProviderTypesResult {
  if (!isRecord(value)) invalid(label, 'result must be an object');
  if (!Array.isArray(value.types) || value.types.length > MAX_PROVIDER_TYPES) {
    invalid(label, 'types are malformed');
  }
  const daemonId = optionalString(value.daemonId, MAX_DAEMON_ID_LENGTH, label, 'daemonId');
  return {
    types: value.types.map(parseProviderTypeMetadata),
    ...(daemonId !== undefined ? { daemonId } : {}),
  };
}

export function parseProviderSnapshotResult(
  value: unknown,
  label = 'provider snapshot response',
): { snapshot: ProviderConfigSnapshot } {
  if (!isRecord(value) || !('snapshot' in value)) invalid(label, 'result is missing snapshot');
  return { snapshot: parseProviderConfigSnapshot(value.snapshot, label) };
}

function parseTaskStringList(
  value: unknown,
  maxItemLength: number,
  label: string,
  detail: string,
): string[] {
  if (!Array.isArray(value) || value.length > LLM_TOOL_LIST_MAX_COUNT) invalid(label, detail);
  return value.map((entry) => requireNonBlankString(entry, maxItemLength, label, detail));
}

function parseTaskTimestamp(value: unknown, label: string, detail: string): string {
  const text = requireNonBlankString(value, LLM_TIMESTAMP_MAX_LENGTH, label, detail);
  if (!Number.isFinite(Date.parse(text))) invalid(label, detail);
  return text;
}

function optionalTaskTimestamp(value: unknown, label: string, detail: string): string | undefined {
  if (value === undefined) return undefined;
  return parseTaskTimestamp(value, label, detail);
}

function optionalNullableTaskTimestamp(
  value: unknown,
  label: string,
  detail: string,
): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return parseTaskTimestamp(value, label, detail);
}

function parseJsonValue(
  value: unknown,
  label: string,
  maxNodes: number,
  state: { nodes: number; depth: number } = { nodes: 0, depth: 0 },
): JsonValue {
  if (state.nodes >= maxNodes || state.depth > LLM_JSON_MAX_DEPTH) {
    invalid(label, 'JSON value exceeds bounds');
  }
  state.nodes += 1;
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) invalid(label, 'JSON value is malformed');
    return value;
  }
  if (Array.isArray(value)) {
    state.depth += 1;
    const result = value.map((entry) => parseJsonValue(entry, label, maxNodes, state));
    state.depth -= 1;
    return result;
  }
  if (isRecord(value)) {
    state.depth += 1;
    const result: JsonObject = {};
    for (const [key, entry] of Object.entries(value)) {
      result[key] = parseJsonValue(entry, label, maxNodes, state);
    }
    state.depth -= 1;
    return result;
  }
  invalid(label, 'JSON value is malformed');
}

interface SchemaLike<T> {
  safeParse(value: unknown):
    | { readonly success: true; readonly data: T }
    | {
        readonly success: false;
        readonly error: {
          readonly issues: readonly { path: readonly PropertyKey[]; message: string }[];
        };
      };
}

function parseSharedSchema<T>(schema: SchemaLike<T>, value: unknown, label: string): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const path = issue && issue.path.length > 0 ? issue.path.map(String).join('.') : 'payload';
  invalid(label, issue ? `${path}: ${issue.message}` : 'payload is malformed');
}

export function parseChatSessionSummary(
  value: unknown,
  label = 'chat session summary',
): ChatSessionSummary {
  return parseSharedSchema(ChatSessionSummarySchema, value, label);
}

export function parseChatMessage(value: unknown, label = 'chat message'): ChatMessage {
  return parseSharedSchema(ChatMessageSchema, value, label);
}

export function parseChatSessionsSnapshot(
  value: unknown,
  label = 'chat sessions snapshot',
): ChatSessionsSnapshot {
  return parseSharedSchema(ChatSessionsSnapshotSchema, value, label);
}

export function parseChatTranscriptSnapshot(
  value: unknown,
  label = 'chat transcript snapshot',
): ChatTranscriptSnapshot {
  return parseSharedSchema(ChatTranscriptSnapshotSchema, value, label);
}

export function parseChatSessionsEvent(
  value: unknown,
  label = 'chat sessions event',
): ChatSessionsEvent {
  return parseSharedSchema(ChatSessionsEventSchema, value, label);
}

export function parseChatTranscriptEvent(
  value: unknown,
  label = 'chat transcript event',
): ChatTranscriptEvent {
  return parseSharedSchema(ChatTranscriptEventSchema, value, label);
}

export function parseChatTurn(value: unknown, label = 'chat turn'): ChatTurn {
  return parseSharedSchema(ChatTurnSchema, value, label);
}

export function parseChatSessionUpdate(
  value: unknown,
  label = 'chat session update',
): ChatSessionUpdate {
  return parseSharedSchema(ChatSessionUpdateSchema, value, label);
}

export function parseChatSessionFork(value: unknown, label = 'chat session fork'): ChatSessionFork {
  return parseSharedSchema(ChatSessionForkSchema, value, label);
}

export function parseChatSessionDelete(
  value: unknown,
  label = 'chat session delete',
): ChatSessionDelete {
  return parseSharedSchema(ChatSessionDeleteSchema, value, label);
}

export function parseChatSessionDeleteResult(
  value: unknown,
  label = 'chat session delete response',
): ChatSessionDeleteResult {
  return parseSharedSchema(ChatSessionDeleteResultSchema, value, label);
}

export function parseStudyStep(value: unknown, label = 'study step'): StudyStep {
  return parseSharedSchema(StudyStepSchema, value, label);
}

export function parseStudyAction(value: unknown, label = 'study action'): StudyAction {
  return parseSharedSchema(StudyActionSchema, value, label);
}

export function parseStudyResult(value: unknown, label = 'study result'): StudyResult {
  return parseSharedSchema(StudyResultSchema, value, label);
}

export function parseExerciseAction(value: unknown, label = 'exercise action'): ExerciseAction {
  return parseSharedSchema(ExerciseActionSchema, value, label);
}

export function parseExerciseResult(value: unknown, label = 'exercise result'): ExerciseResult {
  return parseSharedSchema(ExerciseResultSchema, value, label);
}

export function parseGetActiveStudyStepArgs(
  value: unknown,
  label = 'active study step request',
): GetActiveStudyStepArgs {
  return parseSharedSchema(GetActiveStudyStepArgsSchema, value, label);
}

export function parseTutorProgramAction(
  value: unknown,
  label = 'tutor program action',
): TutorProgramAction {
  return parseSharedSchema(TutorProgramActionSchema, value, label);
}

export function parseTutorProgramReview(
  value: unknown,
  label = 'tutor program review',
): TutorProgramReview {
  return parseSharedSchema(TutorProgramReviewSchema, value, label);
}

export function parseTutorAccess(value: unknown, label = 'tutor access'): TutorAccess {
  return parseSharedSchema(TutorAccessSchema, value, label);
}

export function parseGetTutorAccessArgs(
  value: unknown,
  label = 'tutor access request',
): GetTutorAccessArgs {
  return parseSharedSchema(GetTutorAccessArgsSchema, value, label);
}

export function parseSetTutorAccessArgs(
  value: unknown,
  label = 'tutor access update',
): SetTutorAccessArgs {
  return parseSharedSchema(SetTutorAccessArgsSchema, value, label);
}

function parseTaskRoute(value: unknown, label: string): TaskRoute {
  if (!isRecord(value)) invalid(label, 'route is malformed');
  return {
    configId: requireNonBlankString(value.configId, LLM_ID_MAX_LENGTH, label, 'route configId'),
    model: requireNonBlankString(value.model, LLM_MODEL_ID_MAX_LENGTH, label, 'route model'),
    ...(value.reasoningLevel !== undefined
      ? {
          reasoningLevel: requireNonBlankString(
            value.reasoningLevel,
            LLM_LABEL_MAX_LENGTH,
            label,
            'route reasoning level',
          ),
        }
      : {}),
  };
}

function parseTaskBudget(value: unknown, label: string): TaskBudget {
  if (!isRecord(value)) invalid(label, 'budget is malformed');
  const maxWallMs = requirePositiveInteger(value.maxWallMs, label, 'budget maxWallMs');
  if (maxWallMs > LLM_TASK_MAX_WALL_MS) invalid(label, 'budget maxWallMs');
  const maxInputTokens =
    value.maxInputTokens === undefined
      ? undefined
      : requirePositiveInteger(value.maxInputTokens, label, 'budget maxInputTokens');
  if (maxInputTokens !== undefined && maxInputTokens > LLM_TASK_MAX_TOKENS) {
    invalid(label, 'budget maxInputTokens');
  }
  const maxOutputTokens =
    value.maxOutputTokens === undefined
      ? undefined
      : requirePositiveInteger(value.maxOutputTokens, label, 'budget maxOutputTokens');
  if (maxOutputTokens !== undefined && maxOutputTokens > LLM_TASK_MAX_TOKENS) {
    invalid(label, 'budget maxOutputTokens');
  }
  const maxCostUsd =
    value.maxCostUsd === undefined
      ? undefined
      : requireNonNegativeFinite(value.maxCostUsd, label, 'budget maxCostUsd');
  if (maxCostUsd !== undefined && maxCostUsd > LLM_TASK_MAX_COST_USD) {
    invalid(label, 'budget maxCostUsd');
  }
  return {
    maxWallMs,
    ...(maxInputTokens !== undefined ? { maxInputTokens } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
  };
}

function parseTaskImage(value: unknown, label: string): TaskImage {
  if (!isRecord(value)) invalid(label, 'task image is malformed');
  return {
    mimeType: requireNonBlankString(value.mimeType, LLM_KEY_MAX_LENGTH, label, 'image mimeType'),
    dataBase64: requireBoundedText(
      value.dataBase64,
      LLM_IMAGE_BASE64_MAX_LENGTH,
      label,
      'image dataBase64',
    ),
  };
}

function parseTaskMessage(value: unknown, label: string): TaskMessage {
  if (!isRecord(value)) invalid(label, 'task message is malformed');
  const role = requireNonBlankString(value.role, 32, label, 'message role');
  if (!TASK_ROLE_SET.has(role)) invalid(label, 'message role');
  const content = requireBoundedText(
    value.content,
    LLM_MESSAGE_MAX_LENGTH,
    label,
    'message content',
  );
  let images: TaskImage[] | undefined;
  if (value.images !== undefined) {
    if (!Array.isArray(value.images) || value.images.length > LLM_IMAGES_MAX_COUNT) {
      invalid(label, 'message images are malformed');
    }
    images = value.images.map((entry) => parseTaskImage(entry, label));
  }
  const toolCallId = optionalNonBlankString(
    value.toolCallId,
    LLM_ID_MAX_LENGTH,
    label,
    'message toolCallId',
  );
  const name = optionalNonBlankString(value.name, LLM_TOOL_NAME_MAX_LENGTH, label, 'message name');
  return {
    role: role as TaskMessage['role'],
    content,
    ...(images !== undefined ? { images } : {}),
    ...(toolCallId !== undefined ? { toolCallId } : {}),
    ...(name !== undefined ? { name } : {}),
  };
}

function parseToolRef(value: unknown, label: string): ToolRef {
  if (!isRecord(value)) invalid(label, 'tool ref is malformed');
  if (value.kind === 'tool') {
    return {
      kind: 'tool',
      name: requireNonBlankString(value.name, LLM_TOOL_NAME_MAX_LENGTH, label, 'tool ref name'),
    };
  }
  if (value.kind === 'mcp') {
    return {
      kind: 'mcp',
      server: requireNonBlankString(value.server, LLM_ID_MAX_LENGTH, label, 'tool ref server'),
      tool: requireNonBlankString(value.tool, LLM_TOOL_NAME_MAX_LENGTH, label, 'tool ref tool'),
    };
  }
  invalid(label, 'tool ref kind is unknown');
}

function parseMcpToolRef(value: unknown, label: string): { server: string; tool: string } {
  if (!isRecord(value)) invalid(label, 'MCP tool ref is malformed');
  return {
    server: requireNonBlankString(value.server, LLM_ID_MAX_LENGTH, label, 'MCP tool server'),
    tool: requireNonBlankString(value.tool, LLM_TOOL_NAME_MAX_LENGTH, label, 'MCP tool name'),
  };
}

function parseOptionalField<T>(
  value: unknown,
  parser: (input: unknown, label: string) => T,
  label: string,
): T | undefined {
  if (value === undefined) return undefined;
  return parser(value, label);
}

function parseOptionalStringList(
  value: unknown,
  maxItemLength: number,
  label: string,
  detail: string,
): string[] | undefined {
  if (value === undefined) return undefined;
  return parseTaskStringList(value, maxItemLength, label, detail);
}

function parseHarnessTier<T extends string>(
  value: unknown,
  label: string,
  detail: string,
): T | undefined {
  if (value === undefined) return undefined;
  const tier = requireNonBlankString(value, 32, label, detail);
  if (!PERMISSION_TIER_SET.has(tier)) invalid(label, detail);
  return tier as T;
}

function parseToolCategoryList<T extends string>(
  value: unknown,
  label: string,
  detail: string,
): T[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > TOOL_CATEGORIES.length) invalid(label, detail);
  return value.map((entry) => {
    const category = requireNonBlankString(entry, 32, label, detail);
    if (!TOOL_CATEGORY_SET.has(category)) invalid(label, detail);
    return category as T;
  });
}

function parseMcpToolRefList(value: unknown, label: string): ToolPolicy['mcpTools'] {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > LLM_TOOL_LIST_MAX_COUNT) {
    invalid(label, 'toolPolicy.mcpTools');
  }
  return value.map((entry) => parseMcpToolRef(entry, label));
}

function parseCoreTools(value: unknown, label: string): ToolPolicy['coreTools'] {
  if (value === undefined) return undefined;
  if (typeof value === 'boolean') return value;
  return parseTaskStringList(value, LLM_TOOL_NAME_MAX_LENGTH, label, 'toolPolicy.coreTools');
}

function parseTaskToolPolicy(value: unknown, label: string): ToolPolicy {
  if (!isRecord(value)) invalid(label, 'tool policy is malformed');
  const web = optionalBoolean(value.web, label, 'toolPolicy.web');
  const network = optionalBoolean(value.network, label, 'toolPolicy.network');
  const mcpServers = parseOptionalStringList(
    value.mcpServers,
    LLM_ID_MAX_LENGTH,
    label,
    'toolPolicy.mcpServers',
  );
  const mcpTools = parseMcpToolRefList(value.mcpTools, label);
  const coreTools = parseCoreTools(value.coreTools, label);
  const pluginTools = parseOptionalStringList(
    value.pluginTools,
    LLM_TOOL_NAME_MAX_LENGTH,
    label,
    'toolPolicy.pluginTools',
  );
  const harnessTier = parseHarnessTier<ToolPolicy['harnessTier'] & string>(
    value.harnessTier,
    label,
    'toolPolicy.harnessTier',
  );
  if (
    !Array.isArray(value.preapproved) ||
    value.preapproved.length > LLM_TOOL_PREAPPROVED_MAX_COUNT
  ) {
    invalid(label, 'toolPolicy.preapproved');
  }
  const preapproved = value.preapproved.map((entry) => parseToolRef(entry, label));
  if (value.unmatched !== 'ask' && value.unmatched !== 'deny') {
    invalid(label, 'toolPolicy.unmatched');
  }
  const denyMessage = optionalNonBlankString(
    value.denyMessage,
    LLM_TOOL_DENY_MESSAGE_MAX_LENGTH,
    label,
    'toolPolicy.denyMessage',
  );
  return {
    ...(web !== undefined ? { web } : {}),
    ...(network !== undefined ? { network } : {}),
    ...(mcpServers !== undefined ? { mcpServers } : {}),
    ...(mcpTools !== undefined ? { mcpTools } : {}),
    ...(coreTools !== undefined ? { coreTools } : {}),
    ...(pluginTools !== undefined ? { pluginTools } : {}),
    ...(harnessTier !== undefined ? { harnessTier } : {}),
    preapproved,
    unmatched: value.unmatched,
    ...(denyMessage !== undefined ? { denyMessage } : {}),
  };
}

function parseTaskCapabilityRequirements(
  value: unknown,
  label: string,
): TaskCapabilityRequirements {
  if (!isRecord(value)) invalid(label, 'requiredCapabilities is malformed');
  const toolCategories = parseToolCategoryList<
    NonNullable<TaskCapabilityRequirements['toolCategories']>[number]
  >(value.toolCategories, label, 'requiredCapabilities.toolCategories');
  const minContextTokens =
    value.minContextTokens === undefined
      ? undefined
      : requirePositiveInteger(
          value.minContextTokens,
          label,
          'requiredCapabilities.minContextTokens',
        );
  const structuredOutput = optionalBoolean(value.structuredOutput, label, 'structuredOutput');
  const vision = optionalBoolean(value.vision, label, 'vision');
  const toolCalling = optionalBoolean(value.toolCalling, label, 'toolCalling');
  const harnessTools = optionalBoolean(value.harnessTools, label, 'harnessTools');
  const coreMcpTools = optionalBoolean(value.coreMcpTools, label, 'coreMcpTools');
  const webTools = optionalBoolean(value.webTools, label, 'webTools');
  const costReporting = optionalBoolean(value.costReporting, label, 'costReporting');
  return {
    ...(structuredOutput !== undefined ? { structuredOutput } : {}),
    ...(vision !== undefined ? { vision } : {}),
    ...(toolCalling !== undefined ? { toolCalling } : {}),
    ...(harnessTools !== undefined ? { harnessTools } : {}),
    ...(coreMcpTools !== undefined ? { coreMcpTools } : {}),
    ...(webTools !== undefined ? { webTools } : {}),
    ...(costReporting !== undefined ? { costReporting } : {}),
    ...(toolCategories !== undefined ? { toolCategories } : {}),
    ...(minContextTokens !== undefined ? { minContextTokens } : {}),
  };
}

function parseTaskToolRequirements(value: unknown, label: string): TaskToolRequirements {
  if (!isRecord(value)) invalid(label, 'tools requirements are malformed');
  const web = optionalBoolean(value.web, label, 'tools.web');
  const network = optionalBoolean(value.network, label, 'tools.network');
  const mcpServers = parseOptionalStringList(
    value.mcpServers,
    LLM_ID_MAX_LENGTH,
    label,
    'tools.mcpServers',
  );
  const coreTools = parseOptionalStringList(
    value.coreTools,
    LLM_TOOL_NAME_MAX_LENGTH,
    label,
    'tools.coreTools',
  );
  const pluginTools = parseOptionalStringList(
    value.pluginTools,
    LLM_TOOL_NAME_MAX_LENGTH,
    label,
    'tools.pluginTools',
  );
  const categories = parseToolCategoryList<NonNullable<TaskToolRequirements['categories']>[number]>(
    value.categories,
    label,
    'tools.categories',
  );
  const harnessTier = parseHarnessTier<TaskToolRequirements['harnessTier'] & string>(
    value.harnessTier,
    label,
    'tools.harnessTier',
  );
  return {
    ...(web !== undefined ? { web } : {}),
    ...(network !== undefined ? { network } : {}),
    ...(mcpServers !== undefined ? { mcpServers } : {}),
    ...(coreTools !== undefined ? { coreTools } : {}),
    ...(pluginTools !== undefined ? { pluginTools } : {}),
    ...(categories !== undefined ? { categories } : {}),
    ...(harnessTier !== undefined ? { harnessTier } : {}),
  };
}

function parseWorkspaceSpec(value: unknown, label: string): WorkspaceSpec {
  if (!isRecord(value)) invalid(label, 'workspace is malformed');
  if (value.kind === 'ephemeral') return { kind: 'ephemeral' };
  if (value.kind === 'shared') {
    const id = requireNonBlankString(value.id, LLM_WORKSPACE_ID_MAX_LENGTH, label, 'workspace id');
    if (!WORKSPACE_ID_PATTERN.test(id)) invalid(label, 'workspace id');
    return { kind: 'shared', id };
  }
  invalid(label, 'workspace kind is unknown');
}

function parseResponseSchema(value: unknown, label: string): JsonObject | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) invalid(label, 'request responseSchema is malformed');
  const parsed = parseJsonValue(value, label, LLM_MAX_JSON_SCHEMA_NODES);
  if (!isRecord(parsed)) invalid(label, 'request responseSchema is malformed');
  return parsed as JsonObject;
}

function parseTaskRequest(value: unknown, label: string): TaskRequest {
  if (!isRecord(value)) invalid(label, 'request is malformed');
  if (!Array.isArray(value.messages) || value.messages.length === 0) {
    invalid(label, 'request messages are malformed');
  }
  if (value.messages.length > LLM_MESSAGES_MAX_COUNT) {
    invalid(label, 'request messages are too many');
  }
  const messages = value.messages.map((entry) => parseTaskMessage(entry, label));
  const purpose = optionalNonBlankString(
    value.purpose,
    LLM_PURPOSE_MAX_LENGTH,
    label,
    'request purpose',
  );
  const responseSchema = parseResponseSchema(value.responseSchema, label);
  const requiredCapabilities = parseOptionalField(
    value.requiredCapabilities,
    parseTaskCapabilityRequirements,
    label,
  );
  const tools = parseOptionalField(value.tools, parseTaskToolRequirements, label);
  const toolPolicy = parseOptionalField(value.toolPolicy, parseTaskToolPolicy, label);
  const workspace = parseOptionalField(value.workspace, parseWorkspaceSpec, label);
  const budget = parseOptionalField(value.budget, parseTaskBudget, label);
  const deadlineAt = optionalTaskTimestamp(value.deadlineAt, label, 'request deadlineAt');
  const route = parseOptionalField(value.route, parseTaskRoute, label);
  const chat = parseOptionalField(value.chat, parseChatTurn, label);
  if (
    chat !== undefined &&
    (tools !== undefined || toolPolicy !== undefined || workspace !== undefined)
  ) {
    invalid(label, 'chat requests must not set tools, toolPolicy or workspace');
  }
  return {
    ...(purpose !== undefined ? { purpose } : {}),
    messages,
    ...(responseSchema !== undefined ? { responseSchema } : {}),
    ...(requiredCapabilities !== undefined ? { requiredCapabilities } : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(toolPolicy !== undefined ? { toolPolicy } : {}),
    ...(workspace !== undefined ? { workspace } : {}),
    ...(budget !== undefined ? { budget } : {}),
    ...(deadlineAt !== undefined ? { deadlineAt } : {}),
    ...(route !== undefined ? { route } : {}),
    ...(chat !== undefined ? { chat } : {}),
  };
}

function parseRouteFallbackSnapshot(value: unknown, label: string): RouteFallbackSnapshot {
  if (!isRecord(value)) invalid(label, 'route fallback is malformed');
  return {
    configId: requireNonBlankString(value.configId, LLM_ID_MAX_LENGTH, label, 'fallback configId'),
    providerType: requireNonBlankString(
      value.providerType,
      LLM_ID_MAX_LENGTH,
      label,
      'fallback providerType',
    ),
    model: requireNonBlankString(value.model, LLM_MODEL_ID_MAX_LENGTH, label, 'fallback model'),
  };
}

function parseRouteSnapshot(value: unknown, label: string): RouteSnapshot {
  if (!isRecord(value)) invalid(label, 'routeSnapshot is malformed');
  if (!Array.isArray(value.fallbacks) || value.fallbacks.length > LLM_ROUTE_FALLBACK_MAX_COUNT) {
    invalid(label, 'routeSnapshot fallbacks are malformed');
  }
  const workspaceId = optionalNullableString(
    value.workspaceId,
    LLM_WORKSPACE_ID_MAX_LENGTH,
    label,
    'routeSnapshot workspaceId',
  );
  const routeKey = optionalNonBlankString(
    value.routeKey,
    LLM_ID_MAX_LENGTH,
    label,
    'routeSnapshot routeKey',
  );
  return {
    configId: requireNonBlankString(
      value.configId,
      LLM_ID_MAX_LENGTH,
      label,
      'routeSnapshot configId',
    ),
    providerType: requireNonBlankString(
      value.providerType,
      LLM_ID_MAX_LENGTH,
      label,
      'routeSnapshot providerType',
    ),
    model: requireNonBlankString(
      value.model,
      LLM_MODEL_ID_MAX_LENGTH,
      label,
      'routeSnapshot model',
    ),
    toolPolicy: parseTaskToolPolicy(value.toolPolicy, label),
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    fallbacks: value.fallbacks.map((entry) => parseRouteFallbackSnapshot(entry, label)),
    ...(routeKey !== undefined ? { routeKey } : {}),
  };
}

function parseTaskUsage(value: unknown, label: string): TaskUsage {
  if (!isRecord(value)) invalid(label, 'task usage is malformed');
  const nullableCount = (entry: unknown, detail: string): number | null =>
    entry === null ? null : requireNonNegativeInteger(entry, label, detail);
  const costUsd =
    value.costUsd === null ? null : requireNonNegativeFinite(value.costUsd, label, 'usage costUsd');
  return {
    inputTokens: nullableCount(value.inputTokens, 'usage inputTokens'),
    outputTokens: nullableCount(value.outputTokens, 'usage outputTokens'),
    totalTokens: nullableCount(value.totalTokens, 'usage totalTokens'),
    costUsd,
    costKnown: requireBoolean(value.costKnown, label, 'usage costKnown'),
  };
}

function parseTaskResult(value: unknown, label: string): TaskResult {
  if (!isRecord(value)) invalid(label, 'task result is malformed');
  const text = requireBoundedText(
    value.text,
    LLM_TASK_RESULT_MAX_LENGTH,
    label,
    'task result text',
  );
  const structured =
    value.structured === undefined
      ? undefined
      : parseJsonValue(value.structured, label, MAX_TASK_STRUCTURED_JSON_NODES);
  return {
    text,
    ...(structured !== undefined ? { structured } : {}),
    usage: parseTaskUsage(value.usage, label),
  };
}

function parseTaskErrorDetail(
  key: string,
  entry: unknown,
  label: string,
): string | number | boolean | null {
  if (key.length === 0 || key.length > LLM_ERROR_DETAILS_MAX_KEY_LENGTH) {
    invalid(label, 'task error detail key is malformed');
  }
  if (typeof entry === 'string') {
    if (entry.length > LLM_ERROR_DETAILS_MAX_STRING_LENGTH) {
      invalid(label, 'task error detail is too long');
    }
    return entry;
  }
  if (typeof entry === 'number') {
    if (!Number.isFinite(entry)) invalid(label, 'task error detail is malformed');
    return entry;
  }
  if (typeof entry === 'boolean' || entry === null) return entry;
  invalid(label, 'task error detail is malformed');
}

function parseTaskErrorDetails(value: unknown, label: string): LlmErrorEnvelope['details'] {
  if (value === undefined) return undefined;
  if (!isRecord(value)) invalid(label, 'task error details are malformed');
  const entries = Object.entries(value);
  if (entries.length > LLM_ERROR_DETAILS_MAX_ENTRIES) {
    invalid(label, 'task error details are too many');
  }
  const parsed: Record<string, string | number | boolean | null> = {};
  for (const [key, entry] of entries) {
    parsed[key] = parseTaskErrorDetail(key, entry, label);
  }
  return parsed;
}

function parseTaskErrorEnvelope(value: unknown, label: string): LlmErrorEnvelope {
  if (!isRecord(value)) invalid(label, 'task error is malformed');
  if (!isLlmErrorCode(value.code)) invalid(label, 'task error code is unknown');
  const message = requireNonBlankString(
    value.message,
    LLM_ERROR_MESSAGE_MAX_LENGTH,
    label,
    'task error message',
  );
  const retryable = requireBoolean(value.retryable, label, 'task error retryable');
  const domainCode =
    value.domainCode === undefined
      ? undefined
      : requireNonBlankString(
          value.domainCode,
          LLM_ERROR_DOMAIN_CODE_MAX_LENGTH,
          label,
          'task error domainCode',
        );
  const details = parseTaskErrorDetails(value.details, label);
  return {
    code: value.code,
    message,
    retryable,
    ...(domainCode !== undefined ? { domainCode } : {}),
    ...(details !== undefined ? { details } : {}),
  };
}

function parsePermissionSummary(value: unknown, label: string): PermissionSummary {
  if (!isRecord(value)) invalid(label, 'permissionSummary is malformed');
  return {
    requested: requireNonNegativeInteger(value.requested, label, 'permissionSummary.requested'),
    allowed: requireNonNegativeInteger(value.allowed, label, 'permissionSummary.allowed'),
    denied: requireNonNegativeInteger(value.denied, label, 'permissionSummary.denied'),
    timedOut: requireNonNegativeInteger(value.timedOut, label, 'permissionSummary.timedOut'),
  };
}

function parseToolSourceRef(value: unknown, label: string): ToolSourceRef {
  if (!isRecord(value)) invalid(label, 'tool call source is malformed');
  switch (value.kind) {
    case 'builtin-web':
      return { kind: 'builtin-web' };
    case 'core':
      return { kind: 'core' };
    case 'plugin':
      return {
        kind: 'plugin',
        pluginId: requireNonBlankString(value.pluginId, LLM_ID_MAX_LENGTH, label, 'pluginId'),
      };
    case 'mcp':
      return {
        kind: 'mcp',
        serverId: requireNonBlankString(value.serverId, LLM_ID_MAX_LENGTH, label, 'serverId'),
      };
    case 'harness':
      return { kind: 'harness' };
    default:
      invalid(label, 'tool call source kind is unknown');
  }
}

function parseToolCallSummary(value: unknown, label: string): ToolCallSummary {
  if (!isRecord(value)) invalid(label, 'tool call summary is malformed');
  const callId = optionalNonBlankString(value.callId, LLM_ID_MAX_LENGTH, label, 'tool call id');
  const status = requireNonBlankString(value.status, 32, label, 'tool call status');
  if (!TOOL_CALL_STATUS_SET.has(status)) invalid(label, 'tool call status');
  const category = requireNonBlankString(value.category, 32, label, 'tool call category');
  if (!TOOL_CATEGORY_SET.has(category)) invalid(label, 'tool call category');
  return {
    ...(callId !== undefined ? { callId } : {}),
    name: requireNonBlankString(value.name, LLM_TOOL_NAME_MAX_LENGTH, label, 'tool call name'),
    source: parseToolSourceRef(value.source, label),
    category: category as ToolCallSummary['category'],
    durationMs: requireNonNegativeFinite(value.durationMs, label, 'tool call durationMs'),
    status: status as ToolCallSummary['status'],
  };
}

function parseToolCallsSummary(value: unknown, label: string): ToolCallsSummary {
  if (!isRecord(value)) invalid(label, 'toolCalls is malformed');
  if (!Array.isArray(value.events) || value.events.length > LLM_TOOL_CALLS_MAX_COUNT) {
    invalid(label, 'toolCalls events are malformed');
  }
  return {
    total: requireNonNegativeInteger(value.total, label, 'toolCalls.total'),
    events: value.events.map((entry) => parseToolCallSummary(entry, label)),
  };
}

function parseTaskStatus(value: unknown, label: string): TaskStatus {
  const status = requireNonBlankString(value, 32, label, 'task status');
  if (!TASK_STATUS_SET.has(status)) invalid(label, 'task status is unknown');
  return status as TaskStatus;
}

/** Validates a task record structurally and keeps only known fields. */
export function parseTaskRecord(value: unknown, label = 'task response'): TaskRecord {
  if (!isRecord(value)) invalid(label, 'task must be an object');
  const startedAt = optionalNullableTaskTimestamp(value.startedAt, label, 'task startedAt');
  const finishedAt = optionalNullableTaskTimestamp(value.finishedAt, label, 'task finishedAt');
  const nextAttemptAt = optionalNullableTaskTimestamp(
    value.nextAttemptAt,
    label,
    'task nextAttemptAt',
  );
  const workspaceId = optionalNullableString(
    value.workspaceId,
    LLM_WORKSPACE_ID_MAX_LENGTH,
    label,
    'task workspaceId',
  );
  return {
    id: requireNonBlankString(value.id, LLM_ID_MAX_LENGTH, label, 'task id'),
    callerId: requireNonBlankString(
      value.callerId,
      LLM_CALLER_ID_MAX_LENGTH,
      label,
      'task callerId',
    ),
    idempotencyKey: requireNonBlankString(
      value.idempotencyKey,
      LLM_IDEMPOTENCY_KEY_MAX_LENGTH,
      label,
      'task idempotencyKey',
    ),
    payloadHash: requireNonBlankString(value.payloadHash, 128, label, 'task payloadHash'),
    purpose: requireNonBlankString(value.purpose, LLM_PURPOSE_MAX_LENGTH, label, 'task purpose'),
    request: parseTaskRequest(value.request, label),
    routeSnapshot: parseRouteSnapshot(value.routeSnapshot, label),
    budget: parseTaskBudget(value.budget, label),
    deadlineAt: parseTaskTimestamp(value.deadlineAt, label, 'task deadlineAt'),
    status: parseTaskStatus(value.status, label),
    attempts: requireNonNegativeInteger(value.attempts, label, 'task attempts'),
    createdAt: parseTaskTimestamp(value.createdAt, label, 'task createdAt'),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(finishedAt !== undefined ? { finishedAt } : {}),
    result: value.result === null ? null : parseTaskResult(value.result, label),
    error: value.error === null ? null : parseTaskErrorEnvelope(value.error, label),
    usage: value.usage === null ? null : parseTaskUsage(value.usage, label),
    toolCalls: parseToolCallsSummary(value.toolCalls, label),
    permissionSummary: parsePermissionSummary(value.permissionSummary, label),
    workspaceId: workspaceId === undefined ? null : workspaceId,
    ...(nextAttemptAt !== undefined ? { nextAttemptAt } : {}),
    schemaVersion: requireNonNegativeInteger(value.schemaVersion, label, 'task schemaVersion'),
  };
}

export function parseTaskSubmitRequest(
  value: unknown,
  label = 'task submit request',
): TaskSubmitRequest {
  if (!isRecord(value)) invalid(label, 'request must be an object');
  const base = parseTaskRequest(value, label);
  const idempotencyKey = requireNonBlankString(
    value.idempotencyKey,
    LLM_IDEMPOTENCY_KEY_MAX_LENGTH,
    label,
    'idempotencyKey',
  );
  const purpose = requireNonBlankString(value.purpose, LLM_PURPOSE_MAX_LENGTH, label, 'purpose');
  const budget = parseTaskBudget(value.budget, label);
  const deadlineAt = parseTaskTimestamp(value.deadlineAt, label, 'deadlineAt');
  if (base.chat !== undefined) {
    return parseSharedSchema(TaskSubmitRequestSchema, value, label);
  }
  return { ...base, idempotencyKey, purpose, budget, deadlineAt };
}

export function parseTaskSubmitResult(
  value: unknown,
  label = 'task submit response',
): TaskSubmitResponse {
  if (!isRecord(value)) invalid(label, 'result must be an object');
  return {
    taskId: requireNonBlankString(value.taskId, LLM_ID_MAX_LENGTH, label, 'taskId'),
    status: parseTaskStatus(value.status, label),
    deduplicated: requireBoolean(value.deduplicated, label, 'deduplicated'),
  };
}

export function parseTaskQueryResult(
  value: unknown,
  label = 'task query response',
): { task: TaskRecord } {
  if (!isRecord(value) || !('task' in value)) invalid(label, 'result is missing task');
  return { task: parseTaskRecord(value.task, label) };
}

export function parseTaskCancelRequest(
  value: unknown,
  label = 'task cancel request',
): { taskId: string; chatStop?: boolean } {
  if (!isRecord(value)) invalid(label, 'request must be an object');
  const chatStop = optionalBoolean(value.chatStop, label, 'chatStop');
  return {
    taskId: requireNonBlankString(value.taskId, LLM_ID_MAX_LENGTH, label, 'taskId'),
    ...(chatStop !== undefined ? { chatStop } : {}),
  };
}

export function parseTaskCancelResult(
  value: unknown,
  label = 'task cancel response',
): TaskCancelResponse {
  if (!isRecord(value)) invalid(label, 'result must be an object');
  return {
    taskId: requireNonBlankString(value.taskId, LLM_ID_MAX_LENGTH, label, 'taskId'),
    status: parseTaskStatus(value.status, label),
    cancelled: requireBoolean(value.cancelled, label, 'cancelled'),
  };
}

/** Replaces host absolute paths in free text before it reaches persistent storage. */
export function redactHostPaths(text: string): string {
  return text.replace(HOST_PATH_PATTERN, '$1[redacted]');
}

/**
 * Sanitizes an authoritative provider snapshot for the client cache and form state: known fields
 * only, no secret-looking setting values, no host paths in free text, secret presence booleans
 * preserved. Throws when the snapshot is malformed so a bad update cannot overwrite good cache.
 */
export function sanitizeProviderSnapshotForCache(value: unknown): ProviderConfigSnapshot {
  const snapshot = parseProviderConfigSnapshot(value, 'provider snapshot');
  const settings: Record<string, ProviderConfigValue> = {};
  for (const [key, entry] of Object.entries(snapshot.settings)) {
    if (Object.hasOwn(snapshot.secretPresence, key)) continue;
    if (SECRET_SETTING_SUFFIX.test(key) || SECRET_SETTING_PREFIX.test(key)) continue;
    settings[key] = typeof entry === 'string' ? redactHostPaths(entry) : entry;
  }
  const statusDiagnostic =
    snapshot.status.diagnostic !== undefined
      ? redactHostPaths(snapshot.status.diagnostic)
      : undefined;
  const diagnostic =
    snapshot.diagnostic !== undefined ? redactHostPaths(snapshot.diagnostic) : undefined;
  const models =
    snapshot.models === undefined
      ? undefined
      : {
          ...snapshot.models,
          manual: snapshot.models.manual.map((model) => ({
            ...model,
            ...(model.label !== undefined ? { label: redactHostPaths(model.label) } : {}),
            ...(model.thinkingOptions !== undefined
              ? { thinkingOptions: model.thinkingOptions.map((option) => redactHostPaths(option)) }
              : {}),
          })),
        };
  return {
    id: snapshot.id,
    type: snapshot.type,
    label: redactHostPaths(snapshot.label),
    enabled: snapshot.enabled,
    settings,
    tools: snapshot.tools,
    ...(models !== undefined ? { models } : {}),
    ...(snapshot.updatedAt !== undefined ? { updatedAt: snapshot.updatedAt } : {}),
    status: {
      state: snapshot.status.state,
      ...(statusDiagnostic !== undefined ? { diagnostic: statusDiagnostic } : {}),
    },
    ...(diagnostic !== undefined ? { diagnostic } : {}),
    capabilities: snapshot.capabilities,
    catalog: {
      ...snapshot.catalog,
      models: snapshot.catalog.models.map((model) => ({
        ...model,
        label: redactHostPaths(model.label),
        ...(model.thinkingOptions !== undefined
          ? { thinkingOptions: model.thinkingOptions.map((option) => redactHostPaths(option)) }
          : {}),
      })),
    },
    consents: snapshot.consents,
    secretPresence: snapshot.secretPresence,
  };
}
