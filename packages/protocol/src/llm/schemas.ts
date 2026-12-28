import { z } from 'zod';
import { PROGRAM_GENERATION_STATUSES } from '../program/descriptor.js';
import type { SyncPageRequest } from '../sync/descriptor.js';
import {
  VersionedRemovalSchema,
  defineSyncCollectionSchemas,
  defineSyncStreamSchemas,
  versionedItemSchema,
} from '../sync/schemas.js';
import type {
  JsonObject,
  JsonValue,
  Route,
  TutorAccess,
  TutorEffect,
  TutorProgram,
  TutorProgramAction,
  GetTutorAccessArgs,
  SetTutorAccessArgs,
  ChatTurnTutor,
  StudyTutorRequest,
} from './descriptor.js';
import {
  LEARNING_BLOCK_LABEL_MAX_LENGTH,
  LEARNING_BLOCK_OPTIONS_MAX,
  LEARNING_BLOCK_OPTIONS_MIN,
  LEARNING_BLOCK_TEXT_MAX_LENGTH,
  LEARNING_DOCUMENT_BLOCK_ID_MAX_LENGTH,
  LEARNING_DOCUMENT_MAX_BYTES,
  LEARNING_DOCUMENT_MAX_NODES,
  LEARNING_DOCUMENT_OCCURRENCE_ID_MAX_LENGTH,
  LEARNING_DOCUMENT_VERSION,
  LEARNING_OPTION_ID_MAX_LENGTH,
  LEARNING_OPTION_LABEL_MAX_LENGTH,
  LEARNING_WIDGET_ID_MAX_LENGTH,
  LEARNING_WIDGET_NAME_MAX_LENGTH,
  LEARNING_WIDGET_OWNER_MAX_LENGTH,
  LEARNING_WIDGETS_MAX_COUNT,
  learningAnswer,
} from './learning-document.js';
import type {
  LearningBlock,
  LearningDocument,
  LearningOption,
  LearningWidgetRef,
} from './learning-document.js';
import {
  CALLER_GRANTS,
  CHAT_MESSAGE_MAX_BYTES,
  CHAT_PAGE_MAX_BYTES,
  CHAT_SESSIONS_PAGE_LIMIT_MAX,
  CHAT_TITLE_MAX_LENGTH,
  CHAT_TRANSCRIPT_PAGE_LIMIT_MAX,
  HARNESS_PERMISSION_TIERS,
  LLM_CALLER_ID_MAX_LENGTH,
  LLM_CATALOG_MAX_MODELS,
  LLM_DIAGNOSTIC_MAX_LENGTH,
  LLM_HIDDEN_MODELS_MAX_COUNT,
  LLM_ID_MAX_LENGTH,
  LLM_IDEMPOTENCY_KEY_MAX_LENGTH,
  LLM_IMAGE_BASE64_MAX_LENGTH,
  LLM_IMAGES_MAX_COUNT,
  LLM_JSON_MAX_DEPTH,
  LLM_KEY_MAX_LENGTH,
  LLM_LABEL_MAX_LENGTH,
  LLM_MANUAL_MODELS_MAX_COUNT,
  LLM_MCP_ARGS_MAX_COUNT,
  LLM_MCP_ENV_KEYS_MAX_COUNT,
  LLM_MCP_SECRETS_MAX_KEYS,
  LLM_MCP_TOOLS_MAX_COUNT,
  LLM_MESSAGES_MAX_COUNT,
  LLM_MESSAGE_MAX_LENGTH,
  LLM_MODEL_ID_MAX_LENGTH,
  LLM_PERMISSION_MESSAGE_MAX_LENGTH,
  LLM_PERMISSION_PREVIEW_MAX_LENGTH,
  LLM_PURPOSE_MAX_LENGTH,
  LLM_ROUTE_FALLBACK_MAX_COUNT,
  LLM_ROUTE_FALLBACK_MAX_DEPTH,
  LLM_ROUTE_ID_MAX_LENGTH,
  LLM_ROUTE_ID_SEPARATOR,
  LLM_ROUTING_MAX_PURPOSES,
  LLM_SECRET_VALUE_MAX_LENGTH,
  LLM_SETTINGS_MAX_KEYS,
  LLM_SETTINGS_STRING_MAX_LENGTH,
  LLM_TASK_MAX_COST_USD,
  LLM_TASK_MAX_TOKENS,
  LLM_TASK_MAX_WALL_MS,
  LLM_TASK_RESULT_MAX_LENGTH,
  LLM_TIMESTAMP_MAX_LENGTH,
  LLM_TOOL_CALLS_MAX_COUNT,
  LLM_TOOL_DEFINITIONS_MAX_COUNT,
  LLM_TOOL_DENY_MESSAGE_MAX_LENGTH,
  LLM_TOOL_DESCRIPTION_MAX_LENGTH,
  LLM_TOOL_LIST_MAX_COUNT,
  LLM_TOOL_NAME_MAX_LENGTH,
  LLM_TOOL_PREAPPROVED_MAX_COUNT,
  LLM_TOOL_RESULT_MAX_LENGTH,
  LLM_MAX_JSON_SCHEMA_NODES,
  LLM_WORKSPACE_ID_MAX_LENGTH,
  MCP_SERVER_STATUSES,
  PERMISSION_ACTIONS,
  PROVIDER_STATUSES,
  STUDY_EMPTY_REASONS,
  STUDY_MODES,
  STUDY_OUTCOMES,
  STUDY_OPERATION_ID_MAX_LENGTH,
  STUDY_PHASES,
  STUDY_REASONS,
  STUDY_START_ACTIONS,
  STUDY_STEP_ANSWER_MAX_LENGTH,
  STUDY_STEP_CONCEPT_VERSION_MAX_LENGTH,
  STUDY_STEP_PROMPT_MAX_LENGTH,
  STUDY_STEP_REFERENCE_MAX_LENGTH,
  STUDY_STEP_TOPIC_MAX_LENGTH,
  STUDY_STEP_TITLE_MAX_LENGTH,
  TASK_CONTENT_KINDS,
  TUTOR_ASSESSMENT_MISCONCEPTION_MAX_LENGTH,
  TUTOR_ASSESSMENT_RATIONALE_MAX_LENGTH,
  TUTOR_EFFECT_MODES,
  TUTOR_EFFECT_TEXT_MAX_LENGTH,
  TUTOR_INSTRUCTION_MAX_LENGTH,
  TUTOR_INTENTS,
  TUTOR_PROGRAM_GOAL_MAX_LENGTH,
  TUTOR_RESPONSE_TEXT,
  TUTOR_REVIEW_TOKEN_MAX_LENGTH,
  TASK_STATUSES,
  TOOL_CATEGORIES,
  TOOL_GRANT_KINDS,
  TOOL_GROUPS,
} from './descriptor.js';
import {
  LLM_ERROR_CODES,
  LLM_ERROR_DETAILS_MAX_ENTRIES,
  LLM_ERROR_DETAILS_MAX_KEY_LENGTH,
  LLM_ERROR_DETAILS_MAX_STRING_LENGTH,
  LLM_ERROR_DOMAIN_CODE_MAX_LENGTH,
  LLM_ERROR_MESSAGE_MAX_LENGTH,
} from './errors.js';
import {
  EXERCISE_ACTIVITY_KINDS,
  EXERCISE_ANSWER_MAX_LENGTH,
  EXERCISE_ASSISTANCE_LEVELS,
  EXERCISE_BANK_LIST_MAX,
  EXERCISE_CURSOR_MAX_LENGTH,
  EXERCISE_DERIVED_ANSWER_MAX_LENGTH,
  EXERCISE_FEEDBACK_DETAIL_MAX_LENGTH,
  EXERCISE_FORMATS,
  EXERCISE_GENERATION_COUNT_MAX,
  EXERCISE_GENERATION_COUNT_MIN,
  EXERCISE_HELP_MAX_LENGTH,
  EXERCISE_ITEMS_MAX,
  EXERCISE_ITEMS_MIN,
  EXERCISE_JOB_PINS_MAX,
  EXERCISE_JOB_STATUSES,
  EXERCISE_MODES,
  EXERCISE_MODE_OWNER_MAX_LENGTH,
  EXERCISE_NOTICE_MAX_LENGTH,
  EXERCISE_OPTIONS_MAX,
  EXERCISE_OPTIONS_MIN,
  EXERCISE_OPTION_MAX_LENGTH,
  EXERCISE_ORIGINS,
  EXERCISE_PROMPT_MAX_LENGTH,
  EXERCISE_RATINGS,
  EXERCISE_REASONING_MAX,
  EXERCISE_REASONING_PROMPT_MAX_LENGTH,
  EXERCISE_REASON_MAX_LENGTH,
  EXERCISE_REFERENCE_MAX_LENGTH,
  EXERCISE_SCAFFOLD_ANSWER_MAX_LENGTH,
  EXERCISE_SOURCE_MAX_LENGTH,
  EXERCISE_STAGES,
  EXERCISE_STATUSES,
  EXERCISE_TEST_COUNT_MAX,
  EXERCISE_TEST_COUNT_MIN,
  EXERCISE_TITLE_MAX_LENGTH,
  EXERCISE_VERDICTS,
  type ExerciseAction,
  type ExerciseActivity,
  type ExerciseActivityKind,
  type ExerciseDraft,
  type ExerciseFeedback,
  type ExerciseItem,
  type ExerciseJob,
  type ExerciseJobStatus,
  type ExerciseMode,
  type ExerciseMove,
  type ExerciseOrigin,
  type ExercisePin,
  type ExercisePreview,
  type ExerciseRating,
  type ExerciseResult,
  type ExerciseStage,
  type ExerciseStatus,
  type ExerciseSummary,
  type ExerciseVerdict,
} from './exercise.js';
import { llmSyncResources } from './resources.js';

const JSON_OBJECT_MAX_KEYS = 256;

const id = () => z.string().min(1).max(LLM_ID_MAX_LENGTH);
const label = () => z.string().min(1).max(LLM_LABEL_MAX_LENGTH);
const timestamp = () => z.string().min(1).max(LLM_TIMESTAMP_MAX_LENGTH);
const nonBlank = (value: string) => value.trim().length > 0;
const ASCII_JSON_COSTS = Array.from({ length: 0x80 }, (_, code) => {
  if (code === 0x22 || code === 0x5c) return 2;
  if (code < 0x20) {
    return code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d
      ? 2
      : 6;
  }
  return 1;
});
function containsControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}
const chatTimestamp = () =>
  timestamp().refine((value) => !Number.isNaN(Date.parse(value)), {
    message: 'must be a valid ISO timestamp',
  });
const chatId = () =>
  id()
    .refine(nonBlank, { message: 'chat id must not be blank' })
    .refine((value) => !containsControlChar(value), {
      message: 'chat id must not contain control characters',
    });
const chatGoal = () =>
  z
    .string()
    .min(1)
    .max(LLM_SETTINGS_STRING_MAX_LENGTH)
    .refine(nonBlank, { message: 'chat goal must not be blank' });

export function decodeEncodedRouteId(value: string): { configId: string; model: string } | null {
  const separatorIndex = value.indexOf(LLM_ROUTE_ID_SEPARATOR);
  if (separatorIndex <= 0 || separatorIndex === value.length - 1) return null;
  const configPart = value.slice(0, separatorIndex);
  const model = value.slice(separatorIndex + 1);
  if (
    model.length > LLM_MODEL_ID_MAX_LENGTH ||
    model.trim().length === 0 ||
    containsControlChar(model)
  ) {
    return null;
  }
  try {
    const configId = decodeURIComponent(configPart);
    if (
      configId.length === 0 ||
      configId.length > LLM_ID_MAX_LENGTH ||
      configId.trim().length === 0 ||
      containsControlChar(configId) ||
      encodeURIComponent(configId) !== configPart
    ) {
      return null;
    }
    return { configId, model };
  } catch {
    return null;
  }
}

const chatModelId = () =>
  z
    .string()
    .min(1)
    .max(LLM_ROUTE_ID_MAX_LENGTH)
    .refine((value) => decodeEncodedRouteId(value) !== null, {
      message: 'modelId must be an encoded route id',
    });

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else bytes += 3;
  }
  return bytes;
}

const JSON_SINGLE_CHAR = 1 << 8;
function nonAsciiJsonCost(value: string, index: number): number {
  const code = value.charCodeAt(index);
  if (code >= 0xd800 && code <= 0xdbff) {
    const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;
    if (next >= 0xdc00 && next <= 0xdfff) return (2 << 8) | 4;
    return JSON_SINGLE_CHAR | 6;
  }
  if (code >= 0xdc00 && code <= 0xdfff) return JSON_SINGLE_CHAR | 6;
  return JSON_SINGLE_CHAR | (code < 0x800 ? 2 : 3);
}

function consumeJsonString(value: string, remaining: number): number | null {
  let rest = remaining - 2;
  if (rest < 0) return null;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x80) {
      const cost = ASCII_JSON_COSTS[code]!;
      if (cost > rest) return null;
      rest -= cost;
      continue;
    }
    const packed = nonAsciiJsonCost(value, index);
    const cost = packed & 0xff;
    if (cost > rest) return null;
    rest -= cost;
    index += (packed >> 8) - 1;
  }
  return rest;
}

function jsonArrayBudget(value: readonly unknown[], remaining: number): number | null {
  let rest = remaining - 2;
  if (rest < 0) return null;
  for (let index = 0; index < value.length; index += 1) {
    if (index > 0) {
      rest -= 1;
      if (rest < 0) return null;
    }
    const item = value[index];
    if (item === undefined || typeof item === 'function' || typeof item === 'symbol') {
      if (rest < 4) return null;
      rest -= 4;
      continue;
    }
    const next = jsonValueBudget(item, rest);
    if (next === null) return null;
    rest = next;
  }
  return rest;
}

function jsonObjectBudget(value: object, remaining: number): number | null {
  let rest = remaining - 2;
  if (rest < 0) return null;
  let first = true;
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') continue;
    if (!first) {
      rest -= 1;
      if (rest < 0) return null;
    }
    first = false;
    const afterKey = consumeJsonString(key, rest);
    if (afterKey === null) return null;
    rest = afterKey - 1;
    if (rest < 0) return null;
    const afterValue = jsonValueBudget(entry, rest);
    if (afterValue === null) return null;
    rest = afterValue;
  }
  return rest;
}

function jsonLiteralBudget(value: null | boolean | number, remaining: number): number | null {
  if (value === null) return remaining >= 4 ? remaining - 4 : null;
  if (typeof value === 'boolean') {
    const size = value ? 4 : 5;
    return remaining >= size ? remaining - size : null;
  }
  if (!Number.isFinite(value)) return remaining >= 4 ? remaining - 4 : null;
  const text = String(value);
  return remaining >= text.length ? remaining - text.length : null;
}

function jsonValueBudget(value: unknown, remaining: number): number | null {
  if (remaining < 0) return null;
  if (typeof value === 'string') return consumeJsonString(value, remaining);
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return jsonLiteralBudget(value, remaining);
  }
  if (typeof value !== 'object') return null;
  if (Array.isArray(value)) return jsonArrayBudget(value, remaining);
  return jsonObjectBudget(value, remaining);
}

function fitsJsonPageBudget(value: unknown): boolean {
  return jsonValueBudget(value, CHAT_PAGE_MAX_BYTES) !== null;
}

const httpUrl = () =>
  z
    .string()
    .min(1)
    .max(LLM_SETTINGS_STRING_MAX_LENGTH)
    .regex(/^https?:\/\/[^\s]+$/, { message: 'must be an http or https URL' });

export const LlmIdSchema = id();
export const ProviderConfigIdSchema = id();
export const McpServerIdSchema = id();
export const CallerIdSchema = id();
export const TaskIdSchema = id();
export const PermissionRequestIdSchema = id();
export const WorkspaceIdSchema = z
  .string()
  .min(1)
  .max(LLM_WORKSPACE_ID_MAX_LENGTH)
  .regex(/^[a-z0-9][a-z0-9._-]*$/, {
    message: 'workspace id must be lowercase alphanumeric with . _ - separators',
  });
export const ProviderTypeSchema = z
  .string()
  .min(1)
  .max(LLM_ID_MAX_LENGTH)
  .regex(/^[a-z][a-z0-9-]*$/, 'provider type must be lowercase kebab-case');
export const ToolNameSchema = z.string().min(1).max(LLM_TOOL_NAME_MAX_LENGTH);
export const ToolCategorySchema = z.enum(TOOL_CATEGORIES);
export const ToolGroupSchema = z.enum(TOOL_GROUPS);
export const ToolGrantKindSchema = z.enum(TOOL_GRANT_KINDS);
export const HarnessPermissionTierSchema = z.enum(HARNESS_PERMISSION_TIERS);
export const CallerGrantSchema = z.enum(CALLER_GRANTS);
export const TaskStatusSchema = z.enum(TASK_STATUSES);
export const ProviderStatusSchema = z.enum(PROVIDER_STATUSES);

export const ProviderStatusInfoSchema = z.object({
  state: ProviderStatusSchema,
  diagnostic: z.string().max(LLM_DIAGNOSTIC_MAX_LENGTH).optional(),
});

export const ProviderConsentsSchema = z.object({
  hostTools: z.boolean(),
  network: z.boolean(),
});
export const McpServerStatusSchema = z.enum(MCP_SERVER_STATUSES);
export const PermissionActionSchema = z.enum(PERMISSION_ACTIONS);

export const ProviderConfigFieldVisibilitySchema = z.object({
  field: z
    .string()
    .min(1)
    .max(LLM_KEY_MAX_LENGTH)
    .refine(nonBlank, { message: 'visibleWhen.field must not be blank' }),
  equals: z.union([
    z.string().max(LLM_SETTINGS_STRING_MAX_LENGTH),
    z.number().finite(),
    z.boolean(),
  ]),
});

const fieldBase = {
  key: z.string().min(1).max(LLM_KEY_MAX_LENGTH),
  label: label(),
  description: z.string().max(LLM_DIAGNOSTIC_MAX_LENGTH).optional(),
  required: z.boolean().optional(),
  placeholder: z.string().max(LLM_SETTINGS_STRING_MAX_LENGTH).optional(),
  visibleWhen: ProviderConfigFieldVisibilitySchema.optional(),
};

export const ProviderConfigFieldSchema = z.discriminatedUnion('kind', [
  z.object({
    ...fieldBase,
    kind: z.literal('text'),
    defaultValue: z.string().max(LLM_SETTINGS_STRING_MAX_LENGTH).optional(),
  }),
  z.object({ ...fieldBase, kind: z.literal('secret') }),
  z.object({
    ...fieldBase,
    kind: z.literal('select'),
    options: z
      .array(
        z.object({
          value: z.string().min(1).max(LLM_SETTINGS_STRING_MAX_LENGTH),
          label: label(),
        }),
      )
      .min(1)
      .max(LLM_TOOL_LIST_MAX_COUNT),
    defaultValue: z.string().max(LLM_SETTINGS_STRING_MAX_LENGTH).optional(),
  }),
  z.object({ ...fieldBase, kind: z.literal('toggle'), defaultValue: z.boolean().optional() }),
  z.object({
    ...fieldBase,
    kind: z.literal('number'),
    min: z.number().finite().optional(),
    max: z.number().finite().optional(),
    step: z.number().finite().positive().optional(),
    defaultValue: z.number().finite().optional(),
  }),
  z.object({
    ...fieldBase,
    kind: z.literal('command'),
    defaultValue: z.string().max(LLM_SETTINGS_STRING_MAX_LENGTH).optional(),
  }),
]);

export const ProviderConfigValueSchema = z.union([
  z.string().max(LLM_SETTINGS_STRING_MAX_LENGTH),
  z.number().finite(),
  z.boolean(),
]);

const providerSettingsSchema = z
  .record(z.string().min(1).max(LLM_KEY_MAX_LENGTH), ProviderConfigValueSchema)
  .refine((value) => Object.keys(value).length <= LLM_SETTINGS_MAX_KEYS, {
    message: `settings may contain at most ${LLM_SETTINGS_MAX_KEYS} entries`,
  });

const secretPresenceSchema = z
  .record(z.string().min(1).max(LLM_KEY_MAX_LENGTH), z.boolean())
  .refine((value) => Object.keys(value).length <= LLM_SETTINGS_MAX_KEYS, {
    message: `secret presence may contain at most ${LLM_SETTINGS_MAX_KEYS} entries`,
  });

export const ProviderToolPolicySchema = z.object({
  enabled: z.boolean(),
  disabledTools: z.array(ToolNameSchema).max(LLM_TOOL_LIST_MAX_COUNT),
});

export const ModelPricingSchema = z.object({
  inputPerMillion: z.number().finite().nonnegative().optional(),
  outputPerMillion: z.number().finite().nonnegative().optional(),
});

export const ProviderManualModelSchema = z.object({
  id: z
    .string()
    .min(1)
    .max(LLM_MODEL_ID_MAX_LENGTH)
    .refine(nonBlank, { message: 'manual model id must not be blank' }),
  label: z
    .string()
    .min(1)
    .max(LLM_LABEL_MAX_LENGTH)
    .refine(nonBlank, { message: 'manual model label must not be blank' })
    .optional(),
  contextWindow: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  supportsTools: z.boolean().optional(),
  supportsStructuredOutput: z.boolean().optional(),
  supportsVision: z.boolean().optional(),
  thinkingOptions: z
    .array(
      z
        .string()
        .min(1)
        .max(LLM_LABEL_MAX_LENGTH)
        .refine(nonBlank, { message: 'thinking option must not be blank' }),
    )
    .max(64)
    .optional(),
  pricing: ModelPricingSchema.optional(),
});

export const ProviderModelCurationSchema = z.object({
  manual: z.array(ProviderManualModelSchema).max(LLM_MANUAL_MODELS_MAX_COUNT),
  hidden: z
    .array(
      z
        .string()
        .min(1)
        .max(LLM_MODEL_ID_MAX_LENGTH)
        .refine(nonBlank, { message: 'hidden model id must not be blank' }),
    )
    .max(LLM_HIDDEN_MODELS_MAX_COUNT),
});

export const ProviderConfigSchema = z.object({
  id: ProviderConfigIdSchema,
  type: ProviderTypeSchema,
  label: label(),
  enabled: z.boolean(),
  settings: providerSettingsSchema,
  tools: ProviderToolPolicySchema,
  models: ProviderModelCurationSchema.optional(),
  updatedAt: timestamp().optional(),
});

export const ProviderConfigMutationSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('upsert'), config: ProviderConfigSchema }),
  z.object({ action: z.literal('remove'), configId: ProviderConfigIdSchema }),
  z.object({
    action: z.literal('set-secret'),
    configId: ProviderConfigIdSchema,
    field: z.string().min(1).max(LLM_KEY_MAX_LENGTH),
    value: z.string().max(LLM_SECRET_VALUE_MAX_LENGTH),
  }),
  z.object({
    action: z.literal('clear-secret'),
    configId: ProviderConfigIdSchema,
    field: z.string().min(1).max(LLM_KEY_MAX_LENGTH),
  }),
]);

export const ProviderCapabilitiesSchema = z.object({
  structuredOutput: z.boolean(),
  streaming: z.boolean(),
  reasoningStream: z.boolean().optional(),
  vision: z.boolean(),
  toolCalling: z.boolean(),
  harnessTools: z.boolean(),
  coreMcpTools: z.boolean(),
  isolatedMcpTools: z.boolean().optional(),
  webTools: z.boolean().optional(),
  toolCategories: z.array(ToolCategorySchema).max(TOOL_CATEGORIES.length),
  permissionTiers: z.array(HarnessPermissionTierSchema).max(HARNESS_PERMISSION_TIERS.length),
  usageReporting: z.boolean(),
  costReporting: z.boolean(),
  modelDiscovery: z.boolean(),
});

export const CatalogModelSchema = z.object({
  id: z.string().min(1).max(LLM_MODEL_ID_MAX_LENGTH),
  label: label(),
  contextWindow: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  supportsTools: z.boolean(),
  supportsStructuredOutput: z.boolean().optional(),
  supportsVision: z.boolean().optional(),
  thinkingOptions: z
    .array(
      z
        .string()
        .min(1)
        .max(LLM_LABEL_MAX_LENGTH)
        .refine(nonBlank, { message: 'thinking option must not be blank' }),
    )
    .max(64)
    .optional(),
  pricing: ModelPricingSchema.optional(),
});

export const ProviderCatalogSchema = z.object({
  models: z.array(CatalogModelSchema).max(LLM_CATALOG_MAX_MODELS),
  fetchedAt: timestamp().optional(),
  stale: z.boolean().optional(),
});

export const ProviderConfigSnapshotSchema = z.object({
  id: ProviderConfigIdSchema,
  type: ProviderTypeSchema,
  label: label(),
  enabled: z.boolean(),
  settings: providerSettingsSchema,
  tools: ProviderToolPolicySchema,
  models: ProviderModelCurationSchema.optional(),
  updatedAt: timestamp().optional(),
  status: ProviderStatusInfoSchema,
  diagnostic: z.string().max(LLM_DIAGNOSTIC_MAX_LENGTH).optional(),
  capabilities: ProviderCapabilitiesSchema,
  catalog: ProviderCatalogSchema,
  consents: ProviderConsentsSchema,
  secretPresence: secretPresenceSchema,
});

export const ProviderTypeMetadataSchema = z.object({
  type: ProviderTypeSchema,
  label: label(),
  configFields: z.array(ProviderConfigFieldSchema).max(LLM_SETTINGS_MAX_KEYS),
});

export const ProviderTypesResultSchema = z.object({
  types: z.array(ProviderTypeMetadataSchema).max(128),
  daemonId: z.string().min(1).max(128).optional(),
});

export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number().finite(),
    z.boolean(),
    z.null(),
    z.array(JsonValueSchema),
    z.record(z.string(), JsonValueSchema),
  ]),
);

function jsonWithinBounds(value: unknown, depth = 0, counter = { nodes: 0 }): boolean {
  counter.nodes += 1;
  if (counter.nodes > LLM_MAX_JSON_SCHEMA_NODES || depth > LLM_JSON_MAX_DEPTH) return false;
  if (value === null || typeof value !== 'object') return true;
  const entries = Array.isArray(value) ? value : Object.values(value);
  if (!Array.isArray(value) && entries.length > JSON_OBJECT_MAX_KEYS) return false;
  return entries.every((entry) => jsonWithinBounds(entry, depth + 1, counter));
}

export const JsonObjectSchema: z.ZodType<JsonObject> = z
  .record(z.string(), JsonValueSchema)
  .refine((value) => jsonWithinBounds(value), {
    message: 'JSON value exceeds the configured depth, key or node bound',
  });

export const JsonSchemaSchema = JsonObjectSchema;

export const ToolRefSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('tool'), name: ToolNameSchema }),
  z.object({ kind: z.literal('mcp'), server: McpServerIdSchema, tool: ToolNameSchema }),
]);

export const McpToolRefSchema = z.object({
  server: McpServerIdSchema,
  tool: ToolNameSchema,
});

export const ToolPolicySchema = z.object({
  web: z.boolean().optional(),
  network: z.boolean().optional(),
  mcpServers: z.array(McpServerIdSchema).max(LLM_TOOL_LIST_MAX_COUNT).optional(),
  mcpTools: z.array(McpToolRefSchema).max(LLM_TOOL_LIST_MAX_COUNT).optional(),
  coreTools: z
    .union([
      z.boolean(),
      z.array(z.string().min(1).max(LLM_TOOL_NAME_MAX_LENGTH)).max(LLM_TOOL_LIST_MAX_COUNT),
    ])
    .optional(),
  pluginTools: z
    .array(z.string().min(1).max(LLM_TOOL_NAME_MAX_LENGTH))
    .max(LLM_TOOL_LIST_MAX_COUNT)
    .optional(),
  harnessTier: HarnessPermissionTierSchema.optional(),
  preapproved: z.array(ToolRefSchema).max(LLM_TOOL_PREAPPROVED_MAX_COUNT),
  unmatched: z.enum(['ask', 'deny']),
  denyMessage: z
    .string()
    .max(LLM_TOOL_DENY_MESSAGE_MAX_LENGTH)
    .refine(nonBlank, { message: 'denyMessage must not be blank' })
    .optional(),
});

export const ToolSourceGrantSchema = z.object({
  enabled: z.boolean(),
  allowedTools: z
    .array(z.string().min(1).max(LLM_TOOL_NAME_MAX_LENGTH))
    .max(LLM_TOOL_LIST_MAX_COUNT)
    .optional(),
  deniedTools: z
    .array(z.string().min(1).max(LLM_TOOL_NAME_MAX_LENGTH))
    .max(LLM_TOOL_LIST_MAX_COUNT)
    .optional(),
});

export const ToolGrantsSchema = z.object({
  web: z.boolean().optional(),
  network: z.boolean().optional(),
  mcpServers: z
    .record(z.string().min(1).max(LLM_ID_MAX_LENGTH), ToolSourceGrantSchema)
    .refine((value) => Object.keys(value).length <= LLM_TOOL_LIST_MAX_COUNT, {
      message: `at most ${LLM_TOOL_LIST_MAX_COUNT} MCP grants`,
    })
    .optional(),
  coreTools: z
    .union([
      z.boolean(),
      z.array(z.string().min(1).max(LLM_TOOL_NAME_MAX_LENGTH)).max(LLM_TOOL_LIST_MAX_COUNT),
    ])
    .optional(),
  pluginTools: z
    .record(z.string().min(1).max(LLM_ID_MAX_LENGTH), ToolSourceGrantSchema)
    .refine((value) => Object.keys(value).length <= LLM_TOOL_LIST_MAX_COUNT, {
      message: `at most ${LLM_TOOL_LIST_MAX_COUNT} plugin grants`,
    })
    .optional(),
  harnessTier: HarnessPermissionTierSchema.optional(),
  hostConsent: z.boolean().optional(),
});

export const CallerGrantsSchema = z.object({
  callerId: CallerIdSchema,
  grants: z.array(CallerGrantSchema).max(CALLER_GRANTS.length),
});

export const ToolSourceRefSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('builtin-web') }),
  z.object({ kind: z.literal('core') }),
  z.object({ kind: z.literal('plugin'), pluginId: id() }),
  z.object({ kind: z.literal('mcp'), serverId: McpServerIdSchema }),
  z.object({ kind: z.literal('harness') }),
]);

export const ToolDefinitionSchema = z.object({
  name: ToolNameSchema,
  description: z.string().max(LLM_TOOL_DESCRIPTION_MAX_LENGTH),
  inputSchema: JsonSchemaSchema,
  source: ToolSourceRefSchema,
  group: ToolGroupSchema,
  category: ToolCategorySchema,
  requiredGrant: ToolGrantKindSchema,
  outputSchema: JsonSchemaSchema.optional(),
});

export const ToolCallSchema = z.object({
  id: id(),
  name: ToolNameSchema,
  arguments: JsonValueSchema,
});

export const ToolResultSchema = z.object({
  callId: id(),
  content: z.string().max(LLM_TOOL_RESULT_MAX_LENGTH),
  isError: z.boolean(),
  truncated: z.boolean().optional(),
  image: z
    .object({
      dataBase64: z.string().max(LLM_IMAGE_BASE64_MAX_LENGTH),
      mimeType: z.string().min(1).max(LLM_KEY_MAX_LENGTH),
    })
    .optional(),
  errorCode: z
    .enum([
      'invalid_request',
      'unauthorized',
      'permission_denied',
      'not_found',
      'too_large',
      'unsupported',
      'tool_unavailable',
      'tool_timeout',
      'internal',
    ])
    .optional(),
});

export const ToolCallSummarySchema = z.object({
  callId: id().optional(),
  name: ToolNameSchema,
  source: ToolSourceRefSchema,
  category: ToolCategorySchema,
  durationMs: z.number().finite().nonnegative(),
  status: z.enum(['succeeded', 'failed', 'denied', 'cancelled']),
});

export const TaskCapabilityRequirementsSchema = z.object({
  structuredOutput: z.boolean().optional(),
  vision: z.boolean().optional(),
  toolCalling: z.boolean().optional(),
  harnessTools: z.boolean().optional(),
  coreMcpTools: z.boolean().optional(),
  webTools: z.boolean().optional(),
  toolCategories: z.array(ToolCategorySchema).max(TOOL_CATEGORIES.length).optional(),
  minContextTokens: z.number().int().positive().optional(),
  costReporting: z.boolean().optional(),
});

export const TaskToolRequirementsSchema = z.object({
  web: z.boolean().optional(),
  network: z.boolean().optional(),
  mcpServers: z.array(McpServerIdSchema).max(LLM_TOOL_LIST_MAX_COUNT).optional(),
  coreTools: z
    .array(z.string().min(1).max(LLM_TOOL_NAME_MAX_LENGTH))
    .max(LLM_TOOL_LIST_MAX_COUNT)
    .optional(),
  pluginTools: z
    .array(z.string().min(1).max(LLM_TOOL_NAME_MAX_LENGTH))
    .max(LLM_TOOL_LIST_MAX_COUNT)
    .optional(),
  categories: z.array(ToolCategorySchema).max(TOOL_CATEGORIES.length).optional(),
  harnessTier: HarnessPermissionTierSchema.optional(),
});

export const WorkspaceSpecSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ephemeral') }),
  z.object({ kind: z.literal('shared'), id: WorkspaceIdSchema }),
]);

export const TaskImageSchema = z.object({
  mimeType: z.string().min(1).max(LLM_KEY_MAX_LENGTH),
  dataBase64: z.string().max(LLM_IMAGE_BASE64_MAX_LENGTH),
});

export const TaskMessageSchema = z.object({
  role: z.enum(['system', 'user', 'assistant', 'tool']),
  content: z.string().max(LLM_MESSAGE_MAX_LENGTH),
  images: z.array(TaskImageSchema).max(LLM_IMAGES_MAX_COUNT).optional(),
  toolCallId: id().optional(),
  name: z.string().min(1).max(LLM_TOOL_NAME_MAX_LENGTH).optional(),
});

export const TaskBudgetSchema = z.object({
  maxWallMs: z.number().int().positive().max(LLM_TASK_MAX_WALL_MS),
  maxInputTokens: z.number().int().positive().max(LLM_TASK_MAX_TOKENS).optional(),
  maxOutputTokens: z.number().int().positive().max(LLM_TASK_MAX_TOKENS).optional(),
  maxCostUsd: z.number().finite().nonnegative().max(LLM_TASK_MAX_COST_USD).optional(),
});

export const TaskRouteSchema = z.object({
  reasoningLevel: label().refine(nonBlank).optional(),
  configId: ProviderConfigIdSchema.refine(nonBlank, {
    message: 'route configId must not be blank',
  }),
  model: z
    .string()
    .min(1)
    .max(LLM_MODEL_ID_MAX_LENGTH)
    .refine(nonBlank, { message: 'route model id must not be blank' }),
});

const studyCounter = (detail: string) =>
  z
    .number()
    .int()
    .nonnegative()
    .refine(Number.isSafeInteger, {
      message: `${detail} must be a nonnegative safe integer`,
    });

const tutorBoundedText = (maxLength: number, detail: string) =>
  z
    .string()
    .min(1)
    .max(maxLength)
    .refine(nonBlank, { message: `${detail} must not be blank` });

const tutorReviewToken = () =>
  z
    .string()
    .min(1)
    .max(TUTOR_REVIEW_TOKEN_MAX_LENGTH)
    .refine(nonBlank, { message: 'reviewToken must not be blank' })
    .refine((value) => !containsControlChar(value), {
      message: 'reviewToken must not contain control characters',
    });

const studyOperationId = () =>
  z
    .string()
    .min(1)
    .max(STUDY_OPERATION_ID_MAX_LENGTH)
    .refine(nonBlank, { message: 'operationId must not be blank' })
    .refine((value) => !containsControlChar(value), {
      message: 'operationId must not contain control characters',
    });

const LEARNING_WIDGET_ID_PATTERN =
  /^[a-z][a-z0-9-]{0,63}\/[A-Za-z][A-Za-z0-9-]{0,63}@[1-9]\d{0,5}$/;

export const LearningWidgetIdSchema = z
  .string()
  .min(1)
  .max(LEARNING_WIDGET_ID_MAX_LENGTH)
  .regex(LEARNING_WIDGET_ID_PATTERN, {
    message: 'widget id must be owner/name@version',
  });

const learningWidgetIdsSchema = () =>
  z
    .array(LearningWidgetIdSchema)
    .min(1)
    .max(LEARNING_WIDGETS_MAX_COUNT)
    .refine((widgets) => new Set(widgets).size === widgets.length, {
      message: 'widget ids must be unique',
    });

export const LearningWidgetRefSchema: z.ZodType<LearningWidgetRef> = z.strictObject({
  owner: z
    .string()
    .min(1)
    .max(LEARNING_WIDGET_OWNER_MAX_LENGTH)
    .regex(/^[a-z][a-z0-9-]*$/, { message: 'widget owner must be a lowercase id' }),
  name: z
    .string()
    .min(1)
    .max(LEARNING_WIDGET_NAME_MAX_LENGTH)
    .regex(/^[A-Za-z][A-Za-z0-9-]*$/, { message: 'widget name must be an identifier' }),
  version: z.literal(LEARNING_DOCUMENT_VERSION),
});

export const TutorIntentSchema = z.enum(TUTOR_INTENTS);
export const TutorEffectModeSchema = z.enum(TUTOR_EFFECT_MODES);

export const ChatTurnTutorSchema: z.ZodType<ChatTurnTutor> = z
  .strictObject({
    intent: TutorIntentSchema,
    stepId: chatId().optional(),
    revision: studyCounter('tutor step revision').optional(),
    operationId: studyOperationId().optional(),
    widgets: learningWidgetIdsSchema().optional(),
  })
  .superRefine((tutor, ctx) => {
    if (tutor.intent === 'conversation') {
      if ((tutor.stepId === undefined) !== (tutor.revision === undefined)) {
        ctx.addIssue({
          code: 'custom',
          path: ['revision'],
          message: 'tutor stepId and revision are required together',
        });
      }
      if (tutor.operationId !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['operationId'],
          message: 'conversation tutor turns must not set operationId',
        });
      }
      return;
    }
    for (const field of ['stepId', 'revision', 'operationId'] as const) {
      if (tutor[field] === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: [field],
          message: `response tutor turns require ${field}`,
        });
      }
    }
    if (tutor.widgets !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['widgets'],
        message: 'response tutor turns must not set widgets',
      });
    }
  });

export const ChatTurnSchema = z
  .strictObject({
    sessionId: chatId(),
    turnId: chatId(),
    learnerMessageId: chatId(),
    assistantMessageId: chatId(),
    modelId: chatModelId(),
    create: z.boolean(),
    goal: chatGoal().optional(),
    tutor: ChatTurnTutorSchema.optional(),
  })
  .refine((turn) => turn.learnerMessageId !== turn.assistantMessageId, {
    message: 'learner and assistant message ids must differ',
    path: ['assistantMessageId'],
  });

export const TaskRequestSchema = z
  .object({
    purpose: z.string().min(1).max(LLM_PURPOSE_MAX_LENGTH).optional(),
    messages: z.array(TaskMessageSchema).min(1).max(LLM_MESSAGES_MAX_COUNT),
    responseSchema: JsonSchemaSchema.optional(),
    requiredCapabilities: TaskCapabilityRequirementsSchema.optional(),
    tools: TaskToolRequirementsSchema.optional(),
    toolPolicy: ToolPolicySchema.optional(),
    workspace: WorkspaceSpecSchema.optional(),
    budget: TaskBudgetSchema.optional(),
    deadlineAt: timestamp().optional(),
    route: TaskRouteSchema.optional(),
    chat: ChatTurnSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.chat === undefined) return;
    for (const field of ['tools', 'toolPolicy', 'workspace'] as const) {
      if (value[field] !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: [field],
          message: `chat requests must not set ${field}`,
        });
      }
    }
  });

export const TaskSubmitRequestSchema = TaskRequestSchema.safeExtend({
  purpose: z.string().min(1).max(LLM_PURPOSE_MAX_LENGTH),
  idempotencyKey: z.string().min(1).max(LLM_IDEMPOTENCY_KEY_MAX_LENGTH),
  budget: TaskBudgetSchema,
  deadlineAt: timestamp(),
}).superRefine((value, ctx) => {
  if (value.chat === undefined) return;
  if (value.purpose !== 'chat') {
    ctx.addIssue({
      code: 'custom',
      path: ['purpose'],
      message: "chat submissions must use purpose 'chat'",
    });
  }
  if (value.route === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['route'],
      message: 'chat submissions require a route',
    });
  } else {
    const routeModel = decodeEncodedRouteId(value.chat.modelId);
    if (
      routeModel === null ||
      routeModel.configId !== value.route.configId ||
      routeModel.model !== value.route.model
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['chat', 'modelId'],
        message: 'chat modelId must match the submission route',
      });
    }
  }
  if (value.messages.length !== 1) {
    ctx.addIssue({
      code: 'custom',
      path: ['messages'],
      message: 'chat submissions must carry only the new learner message',
    });
    return;
  }
  const message = value.messages[0];
  if (
    message === undefined ||
    message.role !== 'user' ||
    message.content.trim().length === 0 ||
    message.images !== undefined ||
    message.toolCallId !== undefined ||
    message.name !== undefined
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['messages', 0],
      message: 'chat submissions must carry one non-empty plain user message',
    });
  }
  if (value.chat.tutor !== undefined) {
    if (value.responseSchema !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['responseSchema'],
        message: 'tutor chat submissions must not set responseSchema',
      });
    }
    if (
      value.chat.tutor.intent === 'response' &&
      message !== undefined &&
      message.role === 'user' &&
      message.content !== TUTOR_RESPONSE_TEXT
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['messages', 0, 'content'],
        message: `response chat turns must use the fixed text "${TUTOR_RESPONSE_TEXT}"`,
      });
    }
  }
});

export const TaskUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  totalTokens: z.number().int().nonnegative().nullable(),
  costUsd: z.number().finite().nonnegative().nullable(),
  costKnown: z.boolean(),
});

export const TaskResultSchema = z.object({
  text: z.string().max(LLM_TASK_RESULT_MAX_LENGTH),
  structured: JsonValueSchema.optional(),
  usage: TaskUsageSchema,
});

export const PermissionSummarySchema = z.object({
  requested: z.number().int().nonnegative(),
  allowed: z.number().int().nonnegative(),
  denied: z.number().int().nonnegative(),
  timedOut: z.number().int().nonnegative(),
});

export const ToolCallsSummarySchema = z.object({
  total: z.number().int().nonnegative(),
  events: z.array(ToolCallSummarySchema).max(LLM_TOOL_CALLS_MAX_COUNT),
});

export const LlmErrorDetailsSchema = z
  .record(
    z.string().min(1).max(LLM_ERROR_DETAILS_MAX_KEY_LENGTH),
    z.union([
      z.string().max(LLM_ERROR_DETAILS_MAX_STRING_LENGTH),
      z.number().finite(),
      z.boolean(),
      z.null(),
    ]),
  )
  .refine((details) => Object.keys(details).length <= LLM_ERROR_DETAILS_MAX_ENTRIES, {
    message: `details may contain at most ${LLM_ERROR_DETAILS_MAX_ENTRIES} entries`,
  });

export const LlmErrorEnvelopeSchema = z.object({
  code: z.enum(LLM_ERROR_CODES),
  message: z.string().min(1).max(LLM_ERROR_MESSAGE_MAX_LENGTH),
  retryable: z.boolean(),
  domainCode: z.string().min(1).max(LLM_ERROR_DOMAIN_CODE_MAX_LENGTH).optional(),
  details: LlmErrorDetailsSchema.optional(),
});

const rawRouteSchema: z.ZodType<Route> = z.lazy(() =>
  z.object({
    configId: ProviderConfigIdSchema,
    model: z.string().min(1).max(LLM_MODEL_ID_MAX_LENGTH).optional(),
    toolPolicy: ToolPolicySchema.optional(),
    fallback: z.array(rawRouteSchema).max(LLM_ROUTE_FALLBACK_MAX_COUNT).optional(),
  }),
);

function routeBounds(route: Route): { depth: number; count: number } {
  let depth = 1;
  let count = 1;
  for (const child of route.fallback ?? []) {
    const result = routeBounds(child);
    depth = Math.max(depth, result.depth + 1);
    count += result.count;
  }
  return { depth, count };
}

export const RouteSchema: z.ZodType<Route> = rawRouteSchema.refine(
  (route) => {
    const { depth, count } = routeBounds(route);
    return depth <= LLM_ROUTE_FALLBACK_MAX_DEPTH && count <= LLM_ROUTE_FALLBACK_MAX_COUNT + 1;
  },
  { message: 'route fallback chain exceeds the configured bound' },
);

export const RouteFallbackSnapshotSchema = z.object({
  configId: ProviderConfigIdSchema,
  providerType: ProviderTypeSchema,
  model: z.string().min(1).max(LLM_MODEL_ID_MAX_LENGTH),
});

export const RouteSnapshotSchema = z.object({
  configId: ProviderConfigIdSchema,
  providerType: ProviderTypeSchema,
  model: z.string().min(1).max(LLM_MODEL_ID_MAX_LENGTH),
  toolPolicy: ToolPolicySchema,
  workspaceId: WorkspaceIdSchema.nullable().optional(),
  fallbacks: z.array(RouteFallbackSnapshotSchema).max(LLM_ROUTE_FALLBACK_MAX_COUNT),
  routeKey: z.string().min(1).max(LLM_ID_MAX_LENGTH).optional(),
});

export const SpendingCapConfigSchema = z.object({
  period: z.literal('daily'),
  capUsd: z.number().finite().nonnegative(),
});

export const RoutingConfigSchema = z.object({
  defaultRoute: RouteSchema,
  purposes: z
    .record(z.string().min(1).max(LLM_PURPOSE_MAX_LENGTH), RouteSchema)
    .refine((value) => Object.keys(value).length <= LLM_ROUTING_MAX_PURPOSES, {
      message: `routing may contain at most ${LLM_ROUTING_MAX_PURPOSES} purpose overrides`,
    }),
  spendingCap: SpendingCapConfigSchema.optional(),
  updatedAt: timestamp().optional(),
});

export const TaskRecordSchema = z.object({
  id: TaskIdSchema,
  callerId: CallerIdSchema,
  idempotencyKey: z.string().min(1).max(LLM_IDEMPOTENCY_KEY_MAX_LENGTH),
  payloadHash: z.string().min(1).max(128),
  purpose: z.string().min(1).max(LLM_PURPOSE_MAX_LENGTH),
  request: TaskRequestSchema,
  routeSnapshot: RouteSnapshotSchema,
  budget: TaskBudgetSchema,
  deadlineAt: timestamp(),
  status: TaskStatusSchema,
  attempts: z.number().int().nonnegative(),
  createdAt: timestamp(),
  startedAt: timestamp().nullable().optional(),
  finishedAt: timestamp().nullable().optional(),
  result: TaskResultSchema.nullable(),
  error: LlmErrorEnvelopeSchema.nullable(),
  usage: TaskUsageSchema.nullable(),
  toolCalls: ToolCallsSummarySchema,
  permissionSummary: PermissionSummarySchema,
  workspaceId: WorkspaceIdSchema.nullable(),
  nextAttemptAt: timestamp().nullable().optional(),
  schemaVersion: z.number().int().nonnegative(),
});

export const TaskSubmitResponseSchema = z.object({
  taskId: TaskIdSchema,
  status: TaskStatusSchema,
  deduplicated: z.boolean(),
});

export const TaskQueryRequestSchema = z.object({ taskId: TaskIdSchema });
export const TaskQueryResponseSchema = z.object({ task: TaskRecordSchema });
export const TaskCancelRequestSchema = z.object({
  taskId: TaskIdSchema,
  chatStop: z.boolean().optional(),
});
export const TaskCancelResponseSchema = z.object({
  taskId: TaskIdSchema,
  status: TaskStatusSchema,
  cancelled: z.boolean(),
});

export const TaskContentKindSchema = z.enum(TASK_CONTENT_KINDS);

export const TaskContentSnapshotSchema = z.object({
  attempt: z.number().int().nonnegative(),
  segment: z.number().int().nonnegative(),
  seq: z.number().int().nonnegative(),
  text: z.string().max(LLM_TASK_RESULT_MAX_LENGTH),
  reasoning: z.string().max(LLM_TASK_RESULT_MAX_LENGTH),
  status: TaskStatusSchema,
  truncated: z.boolean(),
});

export const TaskContentDeltaSchema = z.object({
  attempt: z.number().int().nonnegative(),
  segment: z.number().int().nonnegative(),
  seq: z.number().int().positive(),
  kind: TaskContentKindSchema,
  delta: z.string().max(LLM_TASK_RESULT_MAX_LENGTH),
});

export const TaskContentSyncArgsSchema = z.object({ taskId: TaskIdSchema });

const STUDY_ACTIVE_PHASES: Record<string, true> = {
  explaining: true,
  awaiting_answer: true,
  discussing: true,
  awaiting_assessment: true,
};

export const StudyModeSchema = z.enum(STUDY_MODES);
export const StudyReasonSchema = z.enum(STUDY_REASONS);
export const StudyPhaseSchema = z.enum(STUDY_PHASES);
export const StudyOutcomeSchema = z.enum(STUDY_OUTCOMES);
export const StudyEmptyReasonSchema = z.enum(STUDY_EMPTY_REASONS);
export const StudyStartActionSchema = z.enum(STUDY_START_ACTIONS);

const learningBoundedId = (maxLength: number, detail: string) =>
  z
    .string()
    .min(1)
    .max(maxLength)
    .refine(nonBlank, { message: `${detail} must not be blank` })
    .refine((value) => !containsControlChar(value), {
      message: `${detail} must not contain control characters`,
    });

const learningBoundedText = (maxLength: number, detail: string) =>
  z
    .string()
    .min(1)
    .max(maxLength)
    .refine(nonBlank, { message: `${detail} must not be blank` })
    .refine((value) => !value.includes('\0'), {
      message: `${detail} must not contain NUL`,
    });

const learningBlockId = () =>
  learningBoundedId(LEARNING_DOCUMENT_BLOCK_ID_MAX_LENGTH, 'learning block id');
const learningOptionId = () =>
  learningBoundedId(LEARNING_OPTION_ID_MAX_LENGTH, 'learning option id');
const learningBlockText = () =>
  learningBoundedText(LEARNING_BLOCK_TEXT_MAX_LENGTH, 'learning block text');
const learningBlockLabel = () =>
  learningBoundedText(LEARNING_BLOCK_LABEL_MAX_LENGTH, 'learning block label');

export const LearningOptionSchema: z.ZodType<LearningOption> = z.strictObject({
  id: learningOptionId(),
  label: learningBoundedText(LEARNING_OPTION_LABEL_MAX_LENGTH, 'learning option label'),
});

const learningOptionsSchema = () =>
  z.array(LearningOptionSchema).min(LEARNING_BLOCK_OPTIONS_MIN).max(LEARNING_BLOCK_OPTIONS_MAX);

const learningSelectionSchema = () =>
  z
    .array(learningOptionId())
    .min(1)
    .max(LEARNING_BLOCK_OPTIONS_MAX)
    .refine((selection) => new Set(selection).size === selection.length, {
      message: 'selection IDs must be unique',
    });

const learningBlockBase = { id: learningBlockId() };

export const LearningBlockSchema: z.ZodType<LearningBlock> = z.discriminatedUnion('kind', [
  z.strictObject({
    ...learningBlockBase,
    kind: z.literal('markdown'),
    text: learningBlockText(),
  }),
  z.strictObject({
    ...learningBlockBase,
    kind: z.literal('example'),
    text: learningBlockText(),
  }),
  z.strictObject({ ...learningBlockBase, kind: z.literal('hint') }),
  z.strictObject({ ...learningBlockBase, kind: z.literal('reveal') }),
  z.strictObject({ ...learningBlockBase, kind: z.literal('submit') }),
  z.strictObject({ ...learningBlockBase, kind: z.literal('continue') }),
  z.strictObject({
    ...learningBlockBase,
    kind: z.literal('input'),
    label: learningBlockLabel(),
  }),
  z.strictObject({
    ...learningBlockBase,
    kind: z.literal('answer'),
    label: learningBlockLabel(),
  }),
  z.strictObject({
    ...learningBlockBase,
    kind: z.literal('choice'),
    label: learningBlockLabel(),
    options: learningOptionsSchema(),
  }),
  z.strictObject({
    ...learningBlockBase,
    kind: z.literal('multiChoice'),
    label: learningBlockLabel(),
    options: learningOptionsSchema(),
  }),
  z.strictObject({
    ...learningBlockBase,
    kind: z.literal('ordering'),
    label: learningBlockLabel(),
    options: learningOptionsSchema(),
    widget: LearningWidgetRefSchema,
  }),
  z.strictObject({
    ...learningBlockBase,
    kind: z.literal('matching'),
    label: learningBlockLabel(),
    options: learningOptionsSchema(),
    targets: learningOptionsSchema(),
    widget: LearningWidgetRefSchema,
  }),
  z.strictObject({
    ...learningBlockBase,
    kind: z.literal('codeTrace'),
    label: learningBlockLabel(),
    text: learningBlockText(),
    widget: LearningWidgetRefSchema,
  }),
]);

interface LearningDocumentIssue {
  path: Array<string | number>;
  message: string;
}

function isLearningResponseGroupKind(kind: LearningBlock['kind']): boolean {
  return (
    kind === 'input' ||
    kind === 'answer' ||
    kind === 'choice' ||
    kind === 'multiChoice' ||
    kind === 'ordering' ||
    kind === 'matching'
  );
}

function isLearningHostActionKind(kind: LearningBlock['kind']): boolean {
  return kind === 'hint' || kind === 'reveal' || kind === 'submit' || kind === 'continue';
}

function addUniqueLearningIdIssue(
  ids: Set<string>,
  id: string,
  path: Array<string | number>,
  issues: LearningDocumentIssue[],
): void {
  if (ids.has(id)) {
    issues.push({ path, message: 'learning document ids must be unique' });
    return;
  }
  ids.add(id);
}

function learningDocumentIdIssues(document: LearningDocument): LearningDocumentIssue[] {
  const issues: LearningDocumentIssue[] = [];
  const ids = new Set<string>();
  document.blocks.forEach((block, blockIndex) => {
    addUniqueLearningIdIssue(ids, block.id, ['blocks', blockIndex, 'id'], issues);
    if ('options' in block) {
      block.options.forEach((option, optionIndex) => {
        addUniqueLearningIdIssue(
          ids,
          option.id,
          ['blocks', blockIndex, 'options', optionIndex, 'id'],
          issues,
        );
      });
    }
    if (block.kind === 'matching') {
      block.targets.forEach((target, targetIndex) => {
        addUniqueLearningIdIssue(
          ids,
          target.id,
          ['blocks', blockIndex, 'targets', targetIndex, 'id'],
          issues,
        );
      });
      if (block.targets.length !== block.options.length) {
        issues.push({
          path: ['blocks', blockIndex, 'targets'],
          message: 'matching targets must match the left option count',
        });
      }
    }
  });
  return issues;
}

function learningBlockSelectionCases(block: LearningBlock): Array<readonly string[]> | undefined {
  switch (block.kind) {
    case 'choice':
      return block.options.map((option) => [option.id]);
    case 'multiChoice':
    case 'ordering':
      return [block.options.map((option) => option.id)];
    case 'matching':
      return [block.targets.map((target) => target.id)];
    default:
      return undefined;
  }
}

function learningDocumentSelectionCapIssues(document: LearningDocument): LearningDocumentIssue[] {
  const issues: LearningDocumentIssue[] = [];
  document.blocks.forEach((block, blockIndex) => {
    const cases = learningBlockSelectionCases(block);
    if (cases === undefined) return;
    const probe: LearningDocument = {
      version: LEARNING_DOCUMENT_VERSION,
      occurrenceId: 'selection-probe',
      blocks: [block],
    };
    if (cases.some((selection) => learningAnswer(probe, selection) === undefined)) {
      issues.push({
        path: ['blocks', blockIndex],
        message: 'response group option labels exceed the answer limit',
      });
    }
  });
  return issues;
}

function learningDocumentExerciseComplete(document: LearningDocument): boolean {
  let responseGroups = 0;
  let submits = 0;
  for (const block of document.blocks) {
    if (isLearningResponseGroupKind(block.kind)) responseGroups += 1;
    if (block.kind === 'submit') submits += 1;
  }
  return responseGroups === 1 && submits === 1;
}

function learningDocumentRuleIssues(document: LearningDocument): LearningDocumentIssue[] {
  const issues: LearningDocumentIssue[] = [];
  let nodeCount = 1;
  let responseGroups = 0;
  let submits = 0;
  const actions = new Set<string>();
  document.blocks.forEach((block, blockIndex) => {
    nodeCount += 1;
    if ('options' in block) nodeCount += block.options.length;
    if (block.kind === 'matching') nodeCount += block.targets.length;
    if (isLearningResponseGroupKind(block.kind)) responseGroups += 1;
    if (block.kind === 'submit') submits += 1;
    if (isLearningHostActionKind(block.kind)) {
      if (actions.has(block.kind)) {
        issues.push({
          path: ['blocks', blockIndex],
          message: 'learning action blocks must be unique',
        });
      }
      actions.add(block.kind);
    }
  });
  if (nodeCount > LEARNING_DOCUMENT_MAX_NODES) {
    issues.push({
      path: ['blocks'],
      message: `learning document exceeds ${LEARNING_DOCUMENT_MAX_NODES} nodes`,
    });
  }
  if (responseGroups > 1) {
    issues.push({
      path: ['blocks'],
      message: 'learning document allows at most one response group',
    });
  }
  if (submits > 1) {
    issues.push({
      path: ['blocks'],
      message: 'learning document allows at most one submit block',
    });
  }
  if ((responseGroups === 1) !== (submits === 1)) {
    issues.push({
      path: ['blocks'],
      message: 'response groups and submit blocks must appear together',
    });
  }
  if (utf8ByteLength(JSON.stringify(document)) > LEARNING_DOCUMENT_MAX_BYTES) {
    issues.push({
      path: [],
      message: `learning document exceeds ${LEARNING_DOCUMENT_MAX_BYTES} UTF-8 bytes`,
    });
  }
  return issues;
}

export const LearningDocumentSchema: z.ZodType<LearningDocument> = z
  .strictObject({
    version: z.literal(LEARNING_DOCUMENT_VERSION),
    occurrenceId: learningBoundedId(
      LEARNING_DOCUMENT_OCCURRENCE_ID_MAX_LENGTH,
      'learning occurrence id',
    ),
    blocks: z.array(LearningBlockSchema).min(1).max(LEARNING_DOCUMENT_MAX_NODES),
  })
  .superRefine((document, ctx) => {
    const issues = [
      ...learningDocumentIdIssues(document),
      ...learningDocumentSelectionCapIssues(document),
      ...learningDocumentRuleIssues(document),
    ];
    for (const issue of issues) {
      ctx.addIssue({
        code: 'custom',
        path: issue.path,
        message: issue.message,
      });
    }
  });

export const StudyTutorRequestSchema: z.ZodType<StudyTutorRequest> = z
  .strictObject({
    messageId: chatId(),
    callId: id()
      .refine(nonBlank, { message: 'callId must not be blank' })
      .refine((value) => !containsControlChar(value), {
        message: 'callId must not contain control characters',
      }),
    modelId: chatModelId(),
    document: LearningDocumentSchema.optional(),
  })
  .superRefine((request, ctx) => {
    if (request.document !== undefined && !learningDocumentExerciseComplete(request.document)) {
      ctx.addIssue({
        code: 'custom',
        path: ['document', 'blocks'],
        message: 'linked learning document requires one response group and submit',
      });
    }
  });

function exerciseMarkdownCountRun(value: string, start: number, marker: string): number {
  let length = 0;
  while (value.charAt(start + length) === marker) length += 1;
  return length;
}

function exerciseMarkdownFenceRun(
  line: string,
): { marker: string; length: number; rest: string } | undefined {
  let indent = 0;
  while (indent < line.length && line.charAt(indent) === ' ') indent += 1;
  if (indent > 3) return undefined;
  const marker = line.charAt(indent);
  if (marker !== '`' && marker !== '~') return undefined;
  const length = exerciseMarkdownCountRun(line, indent, marker);
  if (length < 3) return undefined;
  return { marker, length, rest: line.slice(indent + length) };
}

function exerciseMarkdownBlankRest(rest: string): boolean {
  for (const character of rest) {
    if (character !== ' ' && character !== '\t') return false;
  }
  return true;
}

function exerciseMaskInlineCode(line: string, offset: number, mask: Uint8Array): void {
  let index = 0;
  while (index < line.length) {
    if (line.charAt(index) !== '`') {
      index += 1;
      continue;
    }
    const run = exerciseMarkdownCountRun(line, index, '`');
    let search = index + run;
    let closing = -1;
    while (search < line.length) {
      if (line.charAt(search) !== '`') {
        search += 1;
        continue;
      }
      const closingRun = exerciseMarkdownCountRun(line, search, '`');
      if (closingRun === run) {
        closing = search;
        break;
      }
      search += closingRun;
    }
    if (closing >= 0) {
      mask.fill(1, offset + index, offset + closing + run);
      index = closing + run;
    } else {
      index += run;
    }
  }
}

interface ExerciseMarkdownFence {
  marker: string;
  length: number;
}

function exerciseMaskMarkdownLine(
  line: string,
  offset: number,
  lineEnd: number,
  mask: Uint8Array,
  fence: ExerciseMarkdownFence | undefined,
): ExerciseMarkdownFence | undefined {
  if (fence !== undefined) {
    mask.fill(1, offset, lineEnd);
    const run = exerciseMarkdownFenceRun(line);
    const closes =
      run !== undefined &&
      run.marker === fence.marker &&
      run.length >= fence.length &&
      exerciseMarkdownBlankRest(run.rest);
    return closes ? undefined : fence;
  }
  const run = exerciseMarkdownFenceRun(line);
  if (run !== undefined && (run.marker === '~' || !run.rest.includes('`'))) {
    mask.fill(1, offset, lineEnd);
    return { marker: run.marker, length: run.length };
  }
  exerciseMaskInlineCode(line, offset, mask);
  return undefined;
}

function exerciseMarkdownCodeMask(text: string): Uint8Array {
  const mask = new Uint8Array(text.length);
  let offset = 0;
  let fence: ExerciseMarkdownFence | undefined;
  while (offset < text.length) {
    const newline = text.indexOf('\n', offset);
    const lineEnd = newline < 0 ? text.length : newline;
    const rawLine = text.slice(offset, lineEnd);
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    fence = exerciseMaskMarkdownLine(line, offset, lineEnd, mask, fence);
    offset = lineEnd + 1;
  }
  return mask;
}

function exerciseMarkdownRangeMasked(mask: Uint8Array, start: number, end: number): boolean {
  for (let index = start; index < end; index += 1) {
    if (mask[index] === 1) return true;
  }
  return false;
}

function exerciseMarkdownAsciiLetter(value: string): boolean {
  if (value.length === 0) return false;
  const code = value.charCodeAt(0);
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function exerciseMarkdownSkipSpace(text: string, start: number): number {
  let index = start;
  while (index < text.length) {
    const value = text.charAt(index);
    if (value !== ' ' && value !== '\t' && value !== '\n' && value !== '\r') break;
    index += 1;
  }
  return index;
}

function exerciseMarkdownLinkSpace(value: string): number {
  for (let index = 0; index < value.length; index += 1) {
    const character = value.charAt(index);
    if (character === ' ' || character === '\t' || character === '\n' || character === '\r') {
      return index;
    }
  }
  return -1;
}

function exerciseMarkdownLinkTitle(value: string): boolean {
  if (value.length < 2) return false;
  const opener = value.charAt(0);
  const closer = opener === '(' ? ')' : opener;
  return (opener === '"' || opener === "'" || opener === '(') && value.endsWith(closer);
}

function exerciseMarkdownReadAngle(
  text: string,
  start: number,
): { destination: string; next: number } | undefined {
  const end = text.indexOf('>', start + 1);
  if (end < 0 || text.slice(start + 1, end).includes('\n')) return undefined;
  return { destination: text.slice(start + 1, end), next: end + 1 };
}

function exerciseMarkdownReadBare(
  text: string,
  start: number,
): { destination: string; next: number } | undefined {
  let index = start;
  let depth = 0;
  while (index < text.length) {
    const value = text.charAt(index);
    if (value === '\\' && index + 1 < text.length) {
      index += 2;
      continue;
    }
    if (value === '(') {
      depth += 1;
      index += 1;
      continue;
    }
    if (value === ')') {
      if (depth === 0) break;
      depth -= 1;
      index += 1;
      continue;
    }
    if (depth === 0 && (value === ' ' || value === '\t' || value === '\n' || value === '\r')) {
      break;
    }
    index += 1;
  }
  if (depth !== 0) return undefined;
  return { destination: text.slice(start, index), next: index };
}

function exerciseMarkdownSkipTitle(text: string, start: number): number | undefined {
  const opener = text.charAt(start);
  if (opener !== '"' && opener !== "'" && opener !== '(') return undefined;
  const closer = opener === '(' ? ')' : opener;
  let index = start + 1;
  while (index < text.length && text.charAt(index) !== closer) {
    if (text.charAt(index) === '\\') index += 1;
    index += 1;
  }
  if (text.charAt(index) !== closer) return undefined;
  return exerciseMarkdownSkipSpace(text, index + 1);
}

function exerciseMarkdownReadDestination(text: string, start: number): string | undefined {
  let index = exerciseMarkdownSkipSpace(text, start);
  if (index >= text.length) return undefined;
  const parsed =
    text.charAt(index) === '<'
      ? exerciseMarkdownReadAngle(text, index)
      : exerciseMarkdownReadBare(text, index);
  if (parsed === undefined) return undefined;
  index = exerciseMarkdownSkipSpace(text, parsed.next);
  if (text.charAt(index) === ')') return parsed.destination;
  const next = exerciseMarkdownSkipTitle(text, index);
  if (next === undefined) return undefined;
  index = exerciseMarkdownSkipSpace(text, next);
  return text.charAt(index) === ')' ? parsed.destination : undefined;
}

function exerciseMarkdownValidDestination(destination: string): boolean {
  if (
    destination.length === 0 ||
    destination.length > EXERCISE_PROMPT_MAX_LENGTH ||
    /\s/.test(destination) ||
    containsControlChar(destination)
  ) {
    return false;
  }
  try {
    const url = new URL(destination);
    return url.protocol === 'https:' && url.hostname.length > 0;
  } catch {
    return false;
  }
}

function exerciseMarkdownScanInlineLinks(text: string, mask: Uint8Array): string | undefined {
  for (let index = 0; index + 1 < text.length; index += 1) {
    if (mask[index] === 1) continue;
    if (text.charAt(index) !== ']' || text.charAt(index + 1) !== '(') continue;
    const destination = exerciseMarkdownReadDestination(text, index + 2);
    if (destination === undefined) return 'has a malformed Markdown link';
    if (!exerciseMarkdownValidDestination(destination)) return 'has an unsafe Markdown link';
  }
  return undefined;
}

function exerciseMarkdownReferenceRest(line: string): string | undefined {
  let indent = 0;
  while (indent < line.length && line.charAt(indent) === ' ') indent += 1;
  if (indent > 3 || line.charAt(indent) !== '[') return undefined;
  const close = line.indexOf(']', indent + 1);
  if (close <= indent + 1 || line.charAt(close + 1) !== ':') return undefined;
  return line.slice(close + 2);
}

function exerciseMarkdownReferenceDestination(rest: string): string | undefined {
  const text = rest.trim();
  if (text.length === 0) return undefined;
  if (text.charAt(0) === '<') {
    const end = text.indexOf('>');
    if (end < 0) return undefined;
    const tail = text.slice(end + 1).trim();
    if (tail.length > 0 && !exerciseMarkdownLinkTitle(tail)) return undefined;
    return text.slice(1, end);
  }
  const separator = exerciseMarkdownLinkSpace(text);
  const destination = separator < 0 ? text : text.slice(0, separator);
  const tail = separator < 0 ? '' : text.slice(separator).trim();
  if (tail.length > 0 && !exerciseMarkdownLinkTitle(tail)) return undefined;
  return destination;
}

function exerciseMarkdownReferenceLineIssue(line: string): string | undefined {
  const rest = exerciseMarkdownReferenceRest(line);
  if (rest === undefined) return undefined;
  const destination = exerciseMarkdownReferenceDestination(rest);
  if (destination === undefined) return 'has a malformed Markdown link';
  return exerciseMarkdownValidDestination(destination) ? undefined : 'has an unsafe Markdown link';
}

function exerciseMarkdownScanReferenceLinks(text: string, mask: Uint8Array): string | undefined {
  let offset = 0;
  while (offset < text.length) {
    const newline = text.indexOf('\n', offset);
    const lineEnd = newline < 0 ? text.length : newline;
    if (mask[offset] !== 1) {
      const rawLine = text.slice(offset, lineEnd);
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      const issue = exerciseMarkdownReferenceLineIssue(line);
      if (issue !== undefined) return issue;
    }
    offset = lineEnd + 1;
  }
  return undefined;
}

function exerciseMarkdownRawMarkupIssue(text: string, mask: Uint8Array): string | undefined {
  for (let index = 0; index < text.length; index += 1) {
    if (mask[index] === 1 || text.charAt(index) !== '<') continue;
    const next = text.charAt(index + 1);
    if (next === '!' || next === '?' || next === '/' || exerciseMarkdownAsciiLetter(next)) {
      return 'must not contain raw markup';
    }
  }
  return undefined;
}

function exerciseMarkdownEncodedMarkupIssue(text: string, mask: Uint8Array): string | undefined {
  const entityPattern = /&(?:#(?:0*60|x0*3c)|lt);/gi;
  let match: RegExpExecArray | null;
  while ((match = entityPattern.exec(text)) !== null) {
    const end = match.index + match[0].length;
    if (exerciseMarkdownRangeMasked(mask, match.index, end)) continue;
    const next = text.charAt(end);
    if (next === '!' || next === '?' || next === '/' || exerciseMarkdownAsciiLetter(next)) {
      return 'must not contain encoded raw markup';
    }
  }
  return undefined;
}

function exerciseMarkdownSchemeIssue(
  lowered: string,
  mask: Uint8Array,
  scheme: string,
): string | undefined {
  let from = 0;
  while (true) {
    const index = lowered.indexOf(scheme, from);
    if (index < 0) return undefined;
    if (!exerciseMarkdownRangeMasked(mask, index, index + scheme.length)) {
      return 'must not contain script URLs';
    }
    from = index + scheme.length;
  }
}

const EXERCISE_EVENT_HANDLER_PATTERN = /\bon[a-z]{3,}\s*=/gi;

function exerciseMarkdownHandlerIssue(text: string, mask: Uint8Array): string | undefined {
  EXERCISE_EVENT_HANDLER_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = EXERCISE_EVENT_HANDLER_PATTERN.exec(text)) !== null) {
    const end = match.index + match[0].length;
    if (!exerciseMarkdownRangeMasked(mask, match.index, end)) {
      return 'must not contain event handlers';
    }
  }
  return undefined;
}

function exerciseMarkdownIssue(text: string): string | undefined {
  if (text.includes('\0')) return 'must not contain NUL';
  const mask = exerciseMarkdownCodeMask(text);
  const lowered = text.toLowerCase();
  return (
    exerciseMarkdownRawMarkupIssue(text, mask) ??
    exerciseMarkdownEncodedMarkupIssue(text, mask) ??
    exerciseMarkdownSchemeIssue(lowered, mask, 'javascript:') ??
    exerciseMarkdownSchemeIssue(lowered, mask, 'vbscript:') ??
    exerciseMarkdownHandlerIssue(text, mask) ??
    exerciseMarkdownScanInlineLinks(text, mask) ??
    exerciseMarkdownScanReferenceLinks(text, mask)
  );
}

const exerciseId = () => chatId();

const exerciseQuestionRevision = () =>
  z
    .number()
    .int()
    .min(1)
    .refine(Number.isSafeInteger, { message: 'questionRevision must be a safe integer' });

const exerciseSafeInteger = z
  .number()
  .int()
  .refine(Number.isSafeInteger, { message: 'value must be a safe integer' });

const exerciseNonBlank = (maxLength: number, detail: string) =>
  z
    .string()
    .min(1)
    .max(maxLength)
    .refine(nonBlank, { message: `${detail} must not be blank` })
    .refine((value) => !value.includes('\0'), { message: `${detail} must not contain NUL` });

const exerciseMarkdown = (maxLength: number, detail: string) =>
  exerciseNonBlank(maxLength, detail).refine(
    (value) => exerciseMarkdownIssue(value) === undefined,
    { message: `${detail} contains unsafe markup or links` },
  );

const exerciseCursor = () =>
  z
    .string()
    .min(1)
    .max(EXERCISE_CURSOR_MAX_LENGTH)
    .refine(nonBlank, { message: 'exercise cursor must not be blank' })
    .refine((value) => !containsControlChar(value), {
      message: 'exercise cursor must not contain control characters',
    });

export const ExerciseModeSchema: z.ZodType<ExerciseMode> = z.enum(EXERCISE_MODES);
export const ExerciseFormatSchema = z.enum(EXERCISE_FORMATS);
export const ExerciseOriginSchema: z.ZodType<ExerciseOrigin> = z.enum(EXERCISE_ORIGINS);
export const ExerciseStatusSchema: z.ZodType<ExerciseStatus> = z.enum(EXERCISE_STATUSES);
export const ExerciseVerdictSchema: z.ZodType<ExerciseVerdict> = z.enum(EXERCISE_VERDICTS);
export const ExerciseRatingSchema: z.ZodType<ExerciseRating> = z.enum(EXERCISE_RATINGS);
export const ExerciseActivityKindSchema: z.ZodType<ExerciseActivityKind> =
  z.enum(EXERCISE_ACTIVITY_KINDS);
export const ExerciseStageSchema: z.ZodType<ExerciseStage> = z.enum(EXERCISE_STAGES);
export const ExerciseJobStatusSchema: z.ZodType<ExerciseJobStatus> = z.enum(EXERCISE_JOB_STATUSES);
export const ExerciseAssistanceSchema = z.enum(EXERCISE_ASSISTANCE_LEVELS);

export const ExercisePinSchema: z.ZodType<ExercisePin> = z.strictObject({
  questionId: exerciseId(),
  questionRevision: exerciseQuestionRevision(),
});

const exerciseOptionsSchema = () =>
  z
    .array(exerciseMarkdown(EXERCISE_OPTION_MAX_LENGTH, 'exercise option'))
    .min(EXERCISE_OPTIONS_MIN)
    .max(EXERCISE_OPTIONS_MAX)
    .refine((options) => new Set(options.map((option) => option.trim())).size === options.length, {
      message: 'exercise options must be distinct',
    });

const exerciseKeySchema = () =>
  z
    .array(
      z
        .number()
        .int()
        .min(1)
        .max(EXERCISE_OPTIONS_MAX)
        .refine(Number.isSafeInteger, { message: 'exercise key index must be a safe integer' }),
    )
    .min(1)
    .max(EXERCISE_OPTIONS_MAX);

interface ExerciseIssue {
  path: Array<string | number>;
  message: string;
}

function exerciseDraftKeyValueIssues(
  format: ExerciseDraft['format'],
  optionCount: number,
  key: number[],
): ExerciseIssue[] {
  const issues: ExerciseIssue[] = [];
  if (key.some((index) => index < 1 || index > optionCount)) {
    return [{ path: ['key'], message: 'exercise key indices must refer to declared options' }];
  }
  if (new Set(key).size !== key.length) {
    return [{ path: ['key'], message: 'exercise key indices must be unique' }];
  }
  if (format === 'choice' && key.length !== 1) {
    issues.push({ path: ['key'], message: 'choice format requires exactly one key index' });
  }
  if (format === 'multiChoice' && key.length > optionCount) {
    issues.push({
      path: ['key'],
      message: 'multiChoice key must be a nonempty subset of option indices',
    });
  }
  if (format === 'ordering' && key.length !== optionCount) {
    issues.push({
      path: ['key'],
      message: 'ordering key must be a permutation of every option index',
    });
  }
  return issues;
}

function exerciseDraftKeyIssues(draft: ExerciseDraft): ExerciseIssue[] {
  const issues: ExerciseIssue[] = [];
  if (draft.format === 'answer') {
    if (draft.options !== undefined) {
      issues.push({ path: ['options'], message: 'answer format must not declare options' });
    }
    if (draft.key !== undefined) {
      issues.push({ path: ['key'], message: 'answer format must not declare a key' });
    }
    return issues;
  }
  if (draft.options === undefined) {
    issues.push({ path: ['options'], message: `${draft.format} format requires options` });
  }
  if (draft.key === undefined) {
    issues.push({ path: ['key'], message: `${draft.format} format requires a key` });
  }
  if (draft.options === undefined || draft.key === undefined) return issues;
  issues.push(...exerciseDraftKeyValueIssues(draft.format, draft.options.length, draft.key));
  return issues;
}

export const ExerciseDraftSchema: z.ZodType<ExerciseDraft> = z
  .strictObject({
    conceptId: exerciseId(),
    mode: ExerciseModeSchema,
    format: ExerciseFormatSchema,
    prompt: exerciseMarkdown(EXERCISE_PROMPT_MAX_LENGTH, 'exercise prompt'),
    options: exerciseOptionsSchema().optional(),
    key: exerciseKeySchema().optional(),
    reference: exerciseMarkdown(EXERCISE_REFERENCE_MAX_LENGTH, 'exercise reference'),
    reasoning: z
      .array(exerciseMarkdown(EXERCISE_REASONING_PROMPT_MAX_LENGTH, 'exercise reasoning prompt'))
      .min(1)
      .max(EXERCISE_REASONING_MAX)
      .optional(),
    hint: exerciseMarkdown(EXERCISE_HELP_MAX_LENGTH, 'exercise hint').optional(),
    worked: exerciseMarkdown(EXERCISE_HELP_MAX_LENGTH, 'exercise worked').optional(),
    scaffold: exerciseMarkdown(EXERCISE_HELP_MAX_LENGTH, 'exercise scaffold').optional(),
    source: exerciseMarkdown(EXERCISE_SOURCE_MAX_LENGTH, 'exercise source').optional(),
  })
  .superRefine((draft, ctx) => {
    for (const issue of exerciseDraftKeyIssues(draft)) {
      ctx.addIssue({ code: 'custom', ...issue });
    }
  });

const exerciseSummaryShape = {
  questionId: exerciseId(),
  questionRevision: exerciseQuestionRevision(),
  conceptId: exerciseId(),
  mode: ExerciseModeSchema,
  format: ExerciseFormatSchema,
  prompt: exerciseMarkdown(EXERCISE_PROMPT_MAX_LENGTH, 'exercise prompt'),
  origin: ExerciseOriginSchema,
  source: exerciseMarkdown(EXERCISE_SOURCE_MAX_LENGTH, 'exercise source').optional(),
  status: ExerciseStatusSchema,
  exposed: z.boolean(),
};

function exerciseSummaryIssues(
  summary: { origin: ExerciseOrigin; source?: string },
  ctx: z.RefinementCtx,
): void {
  if (summary.origin === 'sourced' && summary.source === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['source'],
      message: 'sourced exercise requires a source locator',
    });
  }
}

export const ExerciseSummarySchema: z.ZodType<ExerciseSummary> = z
  .strictObject(exerciseSummaryShape)
  .superRefine((summary, ctx) => {
    exerciseSummaryIssues(summary, ctx);
  });

export const ExercisePreviewSchema: z.ZodType<ExercisePreview> = z
  .strictObject({
    ...exerciseSummaryShape,
    draft: ExerciseDraftSchema,
  })
  .superRefine((preview, ctx) => {
    exerciseSummaryIssues(preview, ctx);
  });

export const ExerciseFeedbackSchema: z.ZodType<ExerciseFeedback> = z
  .strictObject({
    verdict: ExerciseVerdictSchema,
    reference: exerciseMarkdown(
      EXERCISE_REFERENCE_MAX_LENGTH,
      'exercise feedback reference',
    ).optional(),
    detail: exerciseMarkdown(
      EXERCISE_FEEDBACK_DETAIL_MAX_LENGTH,
      'exercise feedback detail',
    ).optional(),
  })
  .superRefine((feedback, ctx) => {
    if (feedback.verdict === 'unavailable' && feedback.reference !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['reference'],
        message: 'unavailable feedback must not include a reference',
      });
    }
  });

function exerciseDocumentResponseKind(document: LearningDocument): string | undefined {
  for (const block of document.blocks) {
    if (
      block.kind === 'choice' ||
      block.kind === 'multiChoice' ||
      block.kind === 'ordering' ||
      block.kind === 'matching'
    ) {
      return block.kind;
    }
  }
  return undefined;
}

function exerciseDocumentIssues(document: LearningDocument): ExerciseIssue[] {
  const issues: ExerciseIssue[] = [];
  const checkMarkdown = (value: string, path: Array<string | number>, detail: string): void => {
    const issue = exerciseMarkdownIssue(value);
    if (issue !== undefined) issues.push({ path, message: `${detail} ${issue}` });
  };
  document.blocks.forEach((block, blockIndex) => {
    if (block.kind === 'markdown' || block.kind === 'example') {
      checkMarkdown(block.text, ['blocks', blockIndex, 'text'], 'exercise document text');
    }
    if (
      block.kind === 'input' ||
      block.kind === 'answer' ||
      block.kind === 'choice' ||
      block.kind === 'multiChoice' ||
      block.kind === 'ordering' ||
      block.kind === 'matching' ||
      block.kind === 'codeTrace'
    ) {
      checkMarkdown(block.label, ['blocks', blockIndex, 'label'], 'exercise document label');
    }
    if ('options' in block) {
      block.options.forEach((option, optionIndex) => {
        checkMarkdown(
          option.label,
          ['blocks', blockIndex, 'options', optionIndex, 'label'],
          'exercise document option label',
        );
      });
    }
    if (block.kind === 'matching') {
      block.targets.forEach((target, targetIndex) => {
        checkMarkdown(
          target.label,
          ['blocks', blockIndex, 'targets', targetIndex, 'label'],
          'exercise document target label',
        );
      });
    }
  });
  return issues;
}

const exerciseSelectionSchema = () =>
  z
    .array(learningOptionId())
    .min(1)
    .max(EXERCISE_OPTIONS_MAX)
    .refine((selection) => new Set(selection).size === selection.length, {
      message: 'selection IDs must be unique',
    });

function exerciseItemSelectionIssues(item: ExerciseItem): ExerciseIssue[] {
  const issues: ExerciseIssue[] = [];
  if (item.format === 'answer') {
    if (item.answer !== undefined && item.answer.length > EXERCISE_ANSWER_MAX_LENGTH) {
      issues.push({ path: ['answer'], message: 'text exercise answer exceeds the answer cap' });
    }
    if (item.selection !== undefined) {
      issues.push({ path: ['selection'], message: 'answer format must not carry a selection' });
    }
    return issues;
  }
  if (item.selection === undefined) return issues;
  if (exerciseDocumentResponseKind(item.document) !== item.format) {
    issues.push({
      path: ['selection'],
      message: 'exercise selection requires a matching document response group',
    });
  }
  const derived = learningAnswer(item.document, item.selection);
  if (derived === undefined) {
    issues.push({
      path: ['selection'],
      message: 'selection is not a valid answer for the document',
    });
  } else if (item.answer !== undefined && item.answer !== derived) {
    issues.push({ path: ['answer'], message: 'exercise answer must match the derived selection' });
  }
  return issues;
}

function exerciseItemIssues(item: ExerciseItem): ExerciseIssue[] {
  const issues: ExerciseIssue[] = [];
  issues.push(...exerciseDocumentIssues(item.document));
  issues.push(...exerciseItemSelectionIssues(item));
  return issues;
}

export const ExerciseItemSchema: z.ZodType<ExerciseItem> = z
  .strictObject({
    questionId: exerciseId(),
    questionRevision: exerciseQuestionRevision(),
    conceptId: exerciseId(),
    conceptVersion: exerciseNonBlank(
      STUDY_STEP_CONCEPT_VERSION_MAX_LENGTH,
      'exercise conceptVersion',
    ),
    title: exerciseNonBlank(EXERCISE_TITLE_MAX_LENGTH, 'exercise title'),
    mode: ExerciseModeSchema,
    format: ExerciseFormatSchema,
    origin: ExerciseOriginSchema,
    source: exerciseMarkdown(EXERCISE_SOURCE_MAX_LENGTH, 'exercise source').optional(),
    repeat: z.boolean(),
    document: LearningDocumentSchema,
    reasoning: z
      .array(exerciseMarkdown(EXERCISE_REASONING_PROMPT_MAX_LENGTH, 'exercise reasoning prompt'))
      .max(EXERCISE_REASONING_MAX),
    answer: z
      .string()
      .max(EXERCISE_DERIVED_ANSWER_MAX_LENGTH)
      .refine((value) => !value.includes('\0'), { message: 'exercise answer must not contain NUL' })
      .optional(),
    selection: exerciseSelectionSchema().optional(),
    reasons: z
      .array(exerciseNonBlank(EXERCISE_REASON_MAX_LENGTH, 'exercise reason'))
      .max(EXERCISE_REASONING_MAX),
    assistance: ExerciseAssistanceSchema,
    feedback: ExerciseFeedbackSchema.optional(),
    rating: ExerciseRatingSchema.optional(),
    dismissed: z.boolean().optional(),
  })
  .superRefine((item, ctx) => {
    for (const issue of exerciseItemIssues(item)) {
      ctx.addIssue({ code: 'custom', ...issue });
    }
  });

export const ExerciseActivitySchema: z.ZodType<ExerciseActivity> = z
  .strictObject({
    kind: ExerciseActivityKindSchema,
    stage: ExerciseStageSchema,
    items: z.array(ExerciseItemSchema).min(EXERCISE_ITEMS_MIN).max(EXERCISE_ITEMS_MAX),
    index: exerciseSafeInteger.min(0),
    part: exerciseSafeInteger.min(0).max(EXERCISE_REASONING_MAX),
    help: exerciseMarkdown(EXERCISE_HELP_MAX_LENGTH, 'exercise help').optional(),
    scaffoldAnswer: exerciseMarkdown(
      EXERCISE_SCAFFOLD_ANSWER_MAX_LENGTH,
      'exercise scaffold answer',
    ).optional(),
    notice: exerciseMarkdown(EXERCISE_NOTICE_MAX_LENGTH, 'exercise notice').optional(),
    modeOwner: learningBoundedId(EXERCISE_MODE_OWNER_MAX_LENGTH, 'exercise mode owner').optional(),
  })
  .superRefine((activity, ctx) => {
    if (activity.index >= activity.items.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['index'],
        message: 'exercise index must refer to an item',
      });
      return;
    }
    if (activity.kind !== 'test') return;
    const active = activity.stage === 'answer' || activity.stage === 'reasoning';
    if (active) {
      if (activity.help !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['help'],
          message: 'test withholds hints until submission',
        });
      }
      if (activity.scaffoldAnswer !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['scaffoldAnswer'],
          message: 'test withholds scaffold answers until submission',
        });
      }
      activity.items.forEach((item, itemIndex) => {
        if (item.feedback !== undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['items', itemIndex, 'feedback'],
            message: 'test withholds feedback until submission',
          });
        }
        if (item.rating !== undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['items', itemIndex, 'rating'],
            message: 'test withholds ratings until submission',
          });
        }
        if (item.assistance !== 'none') {
          ctx.addIssue({
            code: 'custom',
            path: ['items', itemIndex, 'assistance'],
            message: 'test withholds assistance until submission',
          });
        }
      });
    }
    if (activity.stage === 'cancelled') {
      activity.items.forEach((item, itemIndex) => {
        if (item.feedback !== undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['items', itemIndex, 'feedback'],
            message: 'cancelled test must not carry feedback',
          });
        }
        if (item.rating !== undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['items', itemIndex, 'rating'],
            message: 'cancelled test must not carry ratings',
          });
        }
      });
    }
  });

export const ExerciseJobSchema: z.ZodType<ExerciseJob> = z
  .strictObject({
    jobId: exerciseId(),
    status: ExerciseJobStatusSchema,
    pins: z.array(ExercisePinSchema).max(EXERCISE_JOB_PINS_MAX).optional(),
    oneOff: z.boolean(),
    notice: exerciseMarkdown(EXERCISE_NOTICE_MAX_LENGTH, 'exercise job notice').optional(),
  })
  .superRefine((job, ctx) => {
    if (job.oneOff && job.pins !== undefined && job.pins.length > 1) {
      ctx.addIssue({
        code: 'custom',
        path: ['pins'],
        message: 'one-off exercise job can carry at most one pin',
      });
    }
  });

const exerciseActionBase = {
  sessionId: chatId(),
  operationId: studyOperationId(),
};

const exerciseStepBase = {
  ...exerciseActionBase,
  stepId: chatId(),
  revision: studyCounter('step revision'),
};

const exerciseMoveVariants = [
  z.strictObject({
    ...exerciseStepBase,
    kind: z.literal('respond'),
    answer: z
      .string()
      .max(EXERCISE_ANSWER_MAX_LENGTH)
      .refine((value) => !value.includes('\0'), {
        message: 'exercise answer must not contain NUL',
      }),
    selection: exerciseSelectionSchema().optional(),
  }),
  z.strictObject({
    ...exerciseStepBase,
    kind: z.literal('navigate'),
    index: exerciseSafeInteger.min(0).max(EXERCISE_ITEMS_MAX - 1),
  }),
  z.strictObject({
    ...exerciseStepBase,
    kind: z.literal('revise'),
    part: exerciseSafeInteger.min(0).max(EXERCISE_REASONING_MAX - 1),
  }),
  z.strictObject({
    ...exerciseStepBase,
    kind: z.literal('finishTest'),
    acceptGaps: z.boolean().optional(),
  }),
  z.strictObject({
    ...exerciseStepBase,
    kind: z.literal('rate'),
    outcome: ExerciseRatingSchema,
  }),
  z.strictObject({ ...exerciseStepBase, kind: z.literal('guide') }),
  z.strictObject({ ...exerciseStepBase, kind: z.literal('independent') }),
  z.strictObject({ ...exerciseStepBase, kind: z.literal('hint') }),
  z.strictObject({ ...exerciseStepBase, kind: z.literal('reveal') }),
  z.strictObject({ ...exerciseStepBase, kind: z.literal('dispute') }),
  z.strictObject({ ...exerciseStepBase, kind: z.literal('cancel') }),
  z.strictObject({ ...exerciseStepBase, kind: z.literal('review') }),
  z.strictObject({ ...exerciseStepBase, kind: z.literal('dismiss') }),
  z.strictObject({ ...exerciseStepBase, kind: z.literal('transfer') }),
  z.strictObject({ ...exerciseStepBase, kind: z.literal('retry') }),
] as const;

export const ExerciseMoveSchema: z.ZodType<ExerciseMove> = z.discriminatedUnion(
  'kind',
  exerciseMoveVariants,
);

const exerciseBankVariants = [
  z.strictObject({
    ...exerciseActionBase,
    kind: z.literal('list'),
    conceptId: exerciseId().optional(),
    before: exerciseCursor().optional(),
  }),
  z.strictObject({
    ...exerciseActionBase,
    kind: z.literal('inspect'),
    pin: ExercisePinSchema,
  }),
  z.strictObject({
    ...exerciseActionBase,
    kind: z.literal('retire'),
    pin: ExercisePinSchema,
  }),
  z.strictObject({
    ...exerciseActionBase,
    kind: z.literal('approve'),
    pin: ExercisePinSchema,
  }),
  z.strictObject({
    ...exerciseActionBase,
    kind: z.literal('save'),
    draft: ExerciseDraftSchema,
    pin: ExercisePinSchema.optional(),
  }),
  z.strictObject({
    ...exerciseActionBase,
    kind: z.literal('generate'),
    conceptId: exerciseId(),
    mode: ExerciseModeSchema,
    modelId: chatModelId(),
    count: exerciseSafeInteger
      .min(EXERCISE_GENERATION_COUNT_MIN)
      .max(EXERCISE_GENERATION_COUNT_MAX),
    oneOff: z.boolean(),
    consent: z.literal(true),
  }),
  z.strictObject({
    ...exerciseActionBase,
    kind: z.literal('job'),
    jobId: exerciseId(),
  }),
  z.strictObject({
    ...exerciseActionBase,
    kind: z.literal('cancelJob'),
    jobId: exerciseId(),
  }),
  z.strictObject({
    ...exerciseActionBase,
    kind: z.literal('start'),
    conceptId: exerciseId().optional(),
    mode: ExerciseModeSchema.optional(),
    pin: ExercisePinSchema.optional(),
    guided: z.boolean().optional(),
    repeat: z.boolean().optional(),
  }),
  z.strictObject({
    ...exerciseActionBase,
    kind: z.literal('test'),
    count: exerciseSafeInteger.min(EXERCISE_TEST_COUNT_MIN).max(EXERCISE_TEST_COUNT_MAX),
    conceptId: exerciseId().optional(),
    repeat: z.boolean().optional(),
  }),
] as const;

const exerciseActionVariants = [...exerciseBankVariants, ...exerciseMoveVariants] as const;

export const ExerciseActionSchema: z.ZodType<ExerciseAction> = z
  .discriminatedUnion('kind', exerciseActionVariants)
  .superRefine((action, ctx) => {
    if (action.kind === 'generate' && action.oneOff && action.count !== 1) {
      ctx.addIssue({
        code: 'custom',
        path: ['count'],
        message: 'one-off exercise generation requires count 1',
      });
    }
  });

/** Immutable learning card state projected into the chat transcript. */
const StudyStepObjectSchema = z.strictObject({
  id: chatId(),
  sessionId: chatId(),
  conceptId: chatId(),
  conceptVersion: z
    .string()
    .min(1)
    .max(STUDY_STEP_CONCEPT_VERSION_MAX_LENGTH)
    .refine(nonBlank, { message: 'conceptVersion must not be blank' }),
  title: z
    .string()
    .min(1)
    .max(STUDY_STEP_TITLE_MAX_LENGTH)
    .refine(nonBlank, { message: 'study title must not be blank' }),
  topic: z
    .string()
    .min(1)
    .max(STUDY_STEP_TOPIC_MAX_LENGTH)
    .refine(nonBlank, { message: 'study topic must not be blank' }),
  prompt: z
    .string()
    .max(STUDY_STEP_PROMPT_MAX_LENGTH)
    .refine(nonBlank, { message: 'study prompt must not be blank' }),
  mode: StudyModeSchema,
  reason: StudyReasonSchema,
  phase: StudyPhaseSchema,
  revision: studyCounter('step revision'),
  answer: z.string().max(STUDY_STEP_ANSWER_MAX_LENGTH).optional(),
  selection: learningSelectionSchema().optional(),
  revealed: z.boolean(),
  reference: z
    .string()
    .max(STUDY_STEP_REFERENCE_MAX_LENGTH)
    .refine(nonBlank, { message: 'study reference must not be blank' })
    .optional(),
  outcome: StudyOutcomeSchema.optional(),
  syncId: studyCounter('syncId').optional(),
  readOnly: z.boolean().optional(),
  tutorRequest: StudyTutorRequestSchema.optional(),
  exercise: ExerciseActivitySchema.optional(),
});

export const StudyStepSchema = StudyStepObjectSchema.superRefine((step, ctx) => {
  if (step.reference !== undefined && !step.revealed) {
    ctx.addIssue({
      code: 'custom',
      path: ['reference'],
      message: 'reference is only available after reveal',
    });
  }
  if ((step.mode === 'diagnostic') !== (step.reason === 'diagnostic')) {
    ctx.addIssue({
      code: 'custom',
      path: ['reason'],
      message: 'diagnostic mode and diagnostic reason belong together',
    });
  }
  if (step.phase === 'completed') {
    if (step.outcome === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['outcome'],
        message: 'completed study step requires an outcome',
      });
    }
  } else if (step.outcome !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['outcome'],
      message: 'outcome is only recorded for completed study steps',
    });
  }
  if (step.syncId !== undefined && step.phase !== 'completed') {
    ctx.addIssue({
      code: 'custom',
      path: ['syncId'],
      message: 'syncId is only present on completed study steps',
    });
  }
})
  .superRefine((step, ctx) => {
    if (step.selection !== undefined) {
      const document = step.tutorRequest?.document;
      if (document === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['selection'],
          message: 'selection requires a tutor document',
        });
      } else {
        const derived = learningAnswer(document, step.selection);
        if (derived === undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['selection'],
            message: 'selection is not a valid answer for the document',
          });
        } else if (step.answer !== derived) {
          ctx.addIssue({
            code: 'custom',
            path: ['answer'],
            message: 'answer must match the derived selection',
          });
        }
      }
    }
  })
  .superRefine((step, ctx) => {
    if (
      (step.phase === 'explaining' || step.phase === 'awaiting_answer') &&
      step.answer !== undefined
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['answer'],
        message: 'answer is not stored before submission',
      });
    }
    if (step.mode !== 'recall') return;
    if (step.answer !== undefined && !nonBlank(step.answer)) {
      ctx.addIssue({
        code: 'custom',
        path: ['answer'],
        message: 'recall answer must not be blank',
      });
    }
    if (step.exercise !== undefined) return;
    if (
      (step.phase === 'discussing' ||
        step.phase === 'awaiting_assessment' ||
        step.phase === 'completed') &&
      step.answer === undefined
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['answer'],
        message: 'recall answer is required after submission',
      });
    }
  })
  .superRefine((step, ctx) => {
    if (step.exercise === undefined) return;
    if (step.tutorRequest !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['tutorRequest'],
        message: 'exercise step must not carry a tutor request',
      });
    }
    if (step.selection !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['selection'],
        message: 'exercise step must not carry a container selection',
      });
    }
    if (step.reference !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['reference'],
        message: 'exercise step must not carry a container reference',
      });
    }
    const { kind, stage } = step.exercise;
    let expectedPhase: 'awaiting_answer' | 'completed' | 'skipped' = 'awaiting_answer';
    if (stage === 'finished') {
      expectedPhase = kind === 'practice' ? 'completed' : 'skipped';
    } else if (stage === 'cancelled') {
      expectedPhase = 'skipped';
    }
    if (step.phase !== expectedPhase) {
      ctx.addIssue({
        code: 'custom',
        path: ['phase'],
        message: `exercise stage ${stage} requires phase ${expectedPhase}`,
      });
    }
  });

export const TutorProgramEffectSchema = z.strictObject({
  kind: z.literal('program'),
  goal: tutorBoundedText(TUTOR_PROGRAM_GOAL_MAX_LENGTH, 'tutor program goal'),
});

export const TutorPresentEffectSchema = z.strictObject({
  kind: z.literal('present'),
  stepId: chatId(),
  revision: studyCounter('tutor step revision'),
  mode: TutorEffectModeSchema,
  text: tutorBoundedText(TUTOR_EFFECT_TEXT_MAX_LENGTH, 'tutor present text'),
  example: tutorBoundedText(TUTOR_EFFECT_TEXT_MAX_LENGTH, 'tutor present example').optional(),
  question: tutorBoundedText(TUTOR_EFFECT_TEXT_MAX_LENGTH, 'tutor present question').optional(),
  assisted: z.boolean(),
});

export const TutorAssessmentEffectSchema = z.strictObject({
  kind: z.literal('assessment'),
  stepId: chatId(),
  revision: studyCounter('tutor step revision'),
  outcome: StudyOutcomeSchema,
  rationale: tutorBoundedText(TUTOR_ASSESSMENT_RATIONALE_MAX_LENGTH, 'tutor assessment rationale'),
  misconception: tutorBoundedText(
    TUTOR_ASSESSMENT_MISCONCEPTION_MAX_LENGTH,
    'tutor assessment misconception',
  ).optional(),
  assisted: z.boolean(),
});

export const TutorEffectSchema: z.ZodType<TutorEffect> = z.discriminatedUnion('kind', [
  TutorProgramEffectSchema,
  TutorPresentEffectSchema,
  TutorAssessmentEffectSchema,
]);

export const TutorProgramSchema: z.ZodType<TutorProgram> = z.strictObject({
  sessionId: chatId(),
  messageId: chatId(),
  generationId: chatId(),
  status: z.enum(PROGRAM_GENERATION_STATUSES),
  updatedAt: chatTimestamp(),
});

export const TutorReviewTokenSchema = tutorReviewToken();

const tutorProgramActionBase = {
  sessionId: chatId(),
  messageId: chatId(),
};

export const TutorProgramActionSchema: z.ZodType<TutorProgramAction> = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({ ...tutorProgramActionBase, kind: z.literal('generate') }),
    z.strictObject({
      ...tutorProgramActionBase,
      kind: z.literal('review'),
      generationId: chatId(),
    }),
    z.strictObject({
      ...tutorProgramActionBase,
      kind: z.literal('reject'),
      generationId: chatId(),
    }),
    z.strictObject({
      ...tutorProgramActionBase,
      kind: z.literal('cancel'),
      generationId: chatId(),
    }),
    z.strictObject({
      ...tutorProgramActionBase,
      kind: z.literal('apply'),
      generationId: chatId(),
      reviewToken: tutorReviewToken(),
    }),
    z.strictObject({
      ...tutorProgramActionBase,
      kind: z.literal('revise'),
      generationId: chatId(),
      instruction: tutorBoundedText(TUTOR_INSTRUCTION_MAX_LENGTH, 'tutor program instruction'),
      operationId: chatId(),
    }),
    z.strictObject({
      ...tutorProgramActionBase,
      kind: z.literal('retry'),
      generationId: chatId(),
      operationId: chatId(),
    }),
  ],
);

export const TutorAccessSchema: z.ZodType<TutorAccess> = z
  .strictObject({
    enabled: z.boolean(),
    available: z.boolean(),
    reason: z
      .string()
      .min(1)
      .max(LLM_DIAGNOSTIC_MAX_LENGTH)
      .refine(nonBlank, { message: 'tutor access reason must not be blank' })
      .optional(),
    discoverWidgets: z.boolean().optional(),
    widgets: learningWidgetIdsSchema().optional(),
  })
  .superRefine((access, ctx) => {
    if (access.discoverWidgets === true && !access.enabled) {
      ctx.addIssue({
        code: 'custom',
        path: ['discoverWidgets'],
        message: 'discoverWidgets requires enabled tutor access',
      });
    }
    if (access.widgets !== undefined && (!access.enabled || access.discoverWidgets !== true)) {
      ctx.addIssue({
        code: 'custom',
        path: ['widgets'],
        message: 'widgets require enabled tutor access with discovery',
      });
    }
  });

export const GetTutorAccessArgsSchema: z.ZodType<GetTutorAccessArgs> = z.strictObject({
  modelId: chatModelId(),
});

export const SetTutorAccessArgsSchema: z.ZodType<SetTutorAccessArgs> = z
  .strictObject({
    modelId: chatModelId(),
    enabled: z.boolean(),
    discoverWidgets: z.boolean().optional(),
  })
  .superRefine((args, ctx) => {
    if (args.discoverWidgets === true && !args.enabled) {
      ctx.addIssue({
        code: 'custom',
        path: ['discoverWidgets'],
        message: 'discoverWidgets requires enabled tutor access',
      });
    }
  });

export const ChatSessionSummarySchema = z.strictObject({
  id: chatId(),
  title: z
    .string()
    .min(1)
    .max(CHAT_TITLE_MAX_LENGTH)
    .refine(nonBlank, { message: 'chat title must not be blank' }),
  modelId: chatModelId().optional(),
  reasoningLevel: label().refine(nonBlank).optional(),
  goal: chatGoal().optional(),
  contextUsedTokens: z.number().int().nonnegative().optional(),
  activeStepId: chatId().optional(),
  createdAt: chatTimestamp(),
  updatedAt: chatTimestamp(),
  lastActivityAt: chatTimestamp(),
  busy: z.boolean(),
});

const chatMessageText = () =>
  z
    .string()
    .max(CHAT_MESSAGE_MAX_BYTES)
    .refine((value) => utf8ByteLength(value) <= CHAT_MESSAGE_MAX_BYTES, {
      message: `chat message exceeds ${CHAT_MESSAGE_MAX_BYTES} UTF-8 bytes`,
    });

const chatMessageBase = {
  id: chatId(),
  turnId: chatId(),
  seq: z.number().int().nonnegative(),
  text: chatMessageText(),
  createdAt: chatTimestamp(),
  truncated: z.boolean().optional(),
};

const ChatLearnerMessageObjectSchema = z.strictObject({
  ...chatMessageBase,
  role: z.literal('learner'),
});

const ChatAssistantMessageObjectSchema = z.strictObject({
  ...chatMessageBase,
  role: z.literal('assistant'),
  status: z.literal('stopped').optional(),
  tutor: TutorEffectSchema.optional(),
});

const ChatAssistantMessageCheckedSchema = ChatAssistantMessageObjectSchema.superRefine(
  (message, ctx) => {
    if (message.status === 'stopped' && message.tutor !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['tutor'],
        message: 'stopped assistant messages must not carry a tutor effect',
      });
    }
  },
);

const ChatStudyMessageObjectSchema = z.strictObject({
  ...chatMessageBase,
  role: z.literal('study'),
  step: StudyStepSchema,
});

export const ChatTextMessageSchema = z.discriminatedUnion('role', [
  ChatLearnerMessageObjectSchema,
  ChatAssistantMessageCheckedSchema,
]);

export const ChatLearnerMessageSchema = ChatLearnerMessageObjectSchema;
export const ChatAssistantMessageSchema = ChatAssistantMessageCheckedSchema;
export const ChatStudyMessageSchema = ChatStudyMessageObjectSchema.superRefine((message, ctx) => {
  if (message.text !== message.step.title) {
    ctx.addIssue({
      code: 'custom',
      path: ['text'],
      message: 'study message text must equal the step title',
    });
  }
});

export const ChatMessageSchema = z
  .discriminatedUnion('role', [
    ChatLearnerMessageObjectSchema,
    ChatAssistantMessageCheckedSchema,
    ChatStudyMessageObjectSchema,
  ])
  .superRefine((message, ctx) => {
    if (message.role === 'study' && message.text !== message.step.title) {
      ctx.addIssue({
        code: 'custom',
        path: ['text'],
        message: 'study message text must equal the step title',
      });
    }
  });

export const ChatSessionsSnapshotSchema = z
  .strictObject({
    sessions: z.array(ChatSessionSummarySchema).max(CHAT_SESSIONS_PAGE_LIMIT_MAX),
    hasOlder: z.boolean(),
    truncated: z.boolean().optional(),
  })
  .refine(fitsJsonPageBudget, {
    message: `chat sessions page exceeds ${CHAT_PAGE_MAX_BYTES} serialized bytes`,
  });

export const ChatTranscriptSnapshotSchema = z
  .strictObject({
    session: ChatSessionSummarySchema,
    messages: z.array(ChatMessageSchema).max(CHAT_TRANSCRIPT_PAGE_LIMIT_MAX),
    activeStep: StudyStepSchema.optional(),
    program: TutorProgramSchema.optional(),
    hasOlder: z.boolean(),
    truncated: z.boolean().optional(),
  })
  .superRefine((snapshot, ctx) => {
    if (snapshot.program !== undefined && snapshot.program.sessionId !== snapshot.session.id) {
      ctx.addIssue({
        code: 'custom',
        path: ['program', 'sessionId'],
        message: 'tutor program session must match the transcript session',
      });
    }
    for (const [index, message] of snapshot.messages.entries()) {
      if (message.role === 'study' && message.step.sessionId !== snapshot.session.id) {
        ctx.addIssue({
          code: 'custom',
          path: ['messages', index, 'step', 'sessionId'],
          message: 'study step session must match the transcript session',
        });
      }
    }
    if (snapshot.activeStep !== undefined) {
      if (snapshot.activeStep.sessionId !== snapshot.session.id) {
        ctx.addIssue({
          code: 'custom',
          path: ['activeStep', 'sessionId'],
          message: 'active step session must match the transcript session',
        });
      }
      if (STUDY_ACTIVE_PHASES[snapshot.activeStep.phase] !== true) {
        ctx.addIssue({
          code: 'custom',
          path: ['activeStep', 'phase'],
          message: 'active step must be an unfinished phase',
        });
      }
      if (
        snapshot.session.activeStepId !== undefined &&
        snapshot.session.activeStepId !== snapshot.activeStep.id
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['session', 'activeStepId'],
          message: 'session activeStepId must match the active step',
        });
      }
    }
    if (!fitsJsonPageBudget(snapshot)) {
      ctx.addIssue({
        code: 'custom',
        message: `chat transcript page exceeds ${CHAT_PAGE_MAX_BYTES} serialized bytes`,
      });
    }
  });

export const ChatSessionsEventSchema = z
  .discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('upsert'), session: ChatSessionSummarySchema }),
    z.strictObject({ kind: z.literal('remove'), sessionId: chatId() }),
  ])
  .refine(fitsJsonPageBudget, {
    message: `chat sessions event exceeds ${CHAT_PAGE_MAX_BYTES} serialized bytes`,
  });

export const ChatTranscriptEventSchema = z
  .discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('append'),
      session: ChatSessionSummarySchema,
      messages: z.array(ChatTextMessageSchema).min(1).max(2),
    }),
    z.strictObject({
      kind: z.literal('study'),
      session: ChatSessionSummarySchema,
      message: ChatStudyMessageObjectSchema,
    }),
    z.strictObject({
      kind: z.literal('program'),
      session: ChatSessionSummarySchema,
      program: TutorProgramSchema,
    }),
    z.strictObject({ kind: z.literal('remove'), sessionId: chatId() }),
  ])
  .superRefine((event, ctx) => {
    if (event.kind === 'program' && event.program.sessionId !== event.session.id) {
      ctx.addIssue({
        code: 'custom',
        path: ['program', 'sessionId'],
        message: 'tutor program session must match the event session',
      });
    }
    if (event.kind === 'study') {
      const step = event.message.step;
      if (event.message.text !== step.title) {
        ctx.addIssue({
          code: 'custom',
          path: ['message', 'text'],
          message: 'study message text must equal the step title',
        });
      }
      if (step.sessionId !== event.session.id) {
        ctx.addIssue({
          code: 'custom',
          path: ['message', 'step', 'sessionId'],
          message: 'study step session must match the event session',
        });
      }
      if (STUDY_ACTIVE_PHASES[step.phase] === true) {
        if (event.session.activeStepId !== step.id) {
          ctx.addIssue({
            code: 'custom',
            path: ['session', 'activeStepId'],
            message: 'active study event must reference the active step',
          });
        }
      } else if (event.session.activeStepId === step.id) {
        ctx.addIssue({
          code: 'custom',
          path: ['session', 'activeStepId'],
          message: 'completed or skipped study step cannot remain active',
        });
      }
    }
    if (!fitsJsonPageBudget(event)) {
      ctx.addIssue({
        code: 'custom',
        message: `chat transcript event exceeds ${CHAT_PAGE_MAX_BYTES} serialized bytes`,
      });
    }
  });

export const GetActiveStudyStepArgsSchema = z.strictObject({
  sessionId: chatId().optional(),
});

const studyActionBase = {
  sessionId: chatId(),
  operationId: studyOperationId(),
};

const studyStepActionBase = {
  ...studyActionBase,
  stepId: chatId(),
  revision: studyCounter('step revision'),
};

export const StudyActionSchema = z
  .discriminatedUnion('kind', [
    z.strictObject({
      ...studyActionBase,
      kind: z.literal('start'),
      action: StudyStartActionSchema,
      conceptId: chatId().optional(),
      modelId: chatModelId().optional(),
      reasoningLevel: label()
        .refine(nonBlank, { message: 'reasoningLevel must not be blank' })
        .optional(),
    }),
    z.strictObject({
      ...studyStepActionBase,
      kind: z.literal('answer'),
      answer: z.string().max(STUDY_STEP_ANSWER_MAX_LENGTH),
      selection: learningSelectionSchema().optional(),
      reviewModelId: chatModelId().optional(),
    }),
    z.strictObject({
      ...studyStepActionBase,
      kind: z.literal('reveal'),
    }),
    z.strictObject({
      ...studyStepActionBase,
      kind: z.literal('skip'),
    }),
    z.strictObject({
      ...studyStepActionBase,
      kind: z.literal('confirm'),
      outcome: StudyOutcomeSchema,
    }),
    z.strictObject({
      ...studyStepActionBase,
      kind: z.literal('begin'),
    }),
  ])
  .superRefine((action, ctx) => {
    if (action.kind !== 'answer' || action.selection === undefined) return;
    if (action.answer !== '') {
      ctx.addIssue({
        code: 'custom',
        path: ['answer'],
        message: 'selection answers must send an empty answer',
      });
    }
  });

export const ExerciseResultSchema: z.ZodType<ExerciseResult> = z
  .strictObject({
    step: StudyStepSchema.optional(),
    session: ChatSessionSummarySchema.optional(),
    questions: z.array(ExerciseSummarySchema).max(EXERCISE_BANK_LIST_MAX).optional(),
    before: exerciseCursor().optional(),
    preview: ExercisePreviewSchema.optional(),
    notice: exerciseMarkdown(EXERCISE_NOTICE_MAX_LENGTH, 'exercise notice').optional(),
    job: ExerciseJobSchema.optional(),
  })
  .superRefine((result, ctx) => {
    if (
      result.step !== undefined &&
      result.session !== undefined &&
      result.step.sessionId !== result.session.id
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['step', 'sessionId'],
        message: 'exercise result step session must match the result session',
      });
    }
  });

export const StudyResultSchema = z
  .strictObject({
    step: StudyStepSchema.optional(),
    session: ChatSessionSummarySchema.optional(),
    empty: StudyEmptyReasonSchema.optional(),
  })
  .superRefine((result, ctx) => {
    if (result.empty !== undefined && result.step !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['empty'],
        message: 'empty study result must not include a step',
      });
    }
    if (
      result.step !== undefined &&
      result.session !== undefined &&
      result.step.sessionId !== result.session.id
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['step', 'sessionId'],
        message: 'study step session must match the result session',
      });
    }
  });

export const ChatSessionsSyncArgsSchema = z.strictObject({});
export const ChatTranscriptSyncArgsSchema = z.strictObject({ sessionId: chatId() });

function chatPageRequestSchema(maxLimit: number): z.ZodType<SyncPageRequest> {
  return z
    .strictObject({
      direction: z.enum(['tail', 'after', 'before']),
      cursor: z.number().int().nonnegative().optional(),
      limit: z.number().int().positive().max(maxLimit).optional(),
    })
    .refine((page) => page.direction !== 'before' || page.cursor !== undefined, {
      message: 'before pages require a numeric cursor',
    });
}

export const ChatSessionsPageRequestSchema = chatPageRequestSchema(CHAT_SESSIONS_PAGE_LIMIT_MAX);
export const ChatTranscriptPageRequestSchema = chatPageRequestSchema(
  CHAT_TRANSCRIPT_PAGE_LIMIT_MAX,
);

export const ChatSessionUpdateSchema = z.strictObject({
  sessionId: chatId(),
  modelId: chatModelId(),
  reasoningLevel: label().refine(nonBlank).optional(),
  goal: chatGoal().nullable().optional(),
});

export const ChatSessionForkSchema = z.strictObject({
  sessionId: chatId(),
  messageId: chatId(),
});

export const ChatSessionDeleteSchema = z.strictObject({ sessionId: chatId() });

export const ChatSessionDeleteResultSchema = z.strictObject({ sessionId: chatId() });

export const PermissionSourceSchema = z.enum(['builtin-web', 'core', 'plugin', 'mcp', 'harness']);

export const PermissionRequestSchema = z.object({
  id: PermissionRequestIdSchema,
  taskId: TaskIdSchema,
  callerId: z.string().min(1).max(LLM_CALLER_ID_MAX_LENGTH).optional(),
  source: PermissionSourceSchema,
  tool: ToolRefSchema,
  wireName: z.string().min(1).max(LLM_TOOL_NAME_MAX_LENGTH).optional(),
  category: ToolCategorySchema.optional(),
  argumentsPreview: z.string().max(LLM_PERMISSION_PREVIEW_MAX_LENGTH).optional(),
  argumentsTruncated: z.boolean().optional(),
  actions: z
    .array(PermissionActionSchema)
    .min(1)
    .max(PERMISSION_ACTIONS.length)
    .refine((actions) => new Set(actions).size === actions.length, {
      message: 'actions must be unique',
    }),
  createdAt: timestamp(),
  expiresAt: timestamp(),
});

export const PermissionResponseSchema = z.object({
  requestId: PermissionRequestIdSchema,
  decision: PermissionActionSchema,
  message: z
    .string()
    .max(LLM_PERMISSION_MESSAGE_MAX_LENGTH)
    .refine(nonBlank, { message: 'message must not be blank' })
    .optional(),
  scope: z.enum(['once', 'task', 'route']).optional(),
});

export const PermissionResolutionSchema = z.object({
  requestId: PermissionRequestIdSchema,
  taskId: TaskIdSchema,
  decision: PermissionActionSchema,
  message: z
    .string()
    .max(LLM_PERMISSION_MESSAGE_MAX_LENGTH)
    .refine(nonBlank, { message: 'message must not be blank' })
    .optional(),
  resolvedAt: timestamp(),
});

export const ToolGroupsSettingsSchema = z.object({
  enabled: z.boolean(),
  groups: z.object({
    web: z.boolean(),
    core: z.boolean(),
    plugin: z.boolean(),
    mcp: z.boolean(),
  }),
});

export const ToolGroupStateSchema = z.object({
  group: ToolGroupSchema,
  enabled: z.boolean(),
  toolCount: z.number().int().nonnegative(),
});

export const ToolGroupsMetaSchema = z.object({ enabled: z.boolean() });
export const PermissionSyncMetaSchema = z.object({ pendingCount: z.number().int().nonnegative() });
export const SetToolsEnabledRequestSchema = z.object({ enabled: z.boolean() });
export const SetToolGroupRequestSchema = z.object({
  group: ToolGroupSchema,
  enabled: z.boolean(),
});

export const McpToolFilterSchema = z.object({
  allow: z
    .array(z.string().min(1).max(LLM_TOOL_NAME_MAX_LENGTH))
    .max(LLM_MCP_TOOLS_MAX_COUNT)
    .optional(),
  deny: z
    .array(z.string().min(1).max(LLM_TOOL_NAME_MAX_LENGTH))
    .max(LLM_MCP_TOOLS_MAX_COUNT)
    .optional(),
});

const mcpBase = {
  id: McpServerIdSchema,
  label: label(),
  enabled: z.boolean(),
  filter: McpToolFilterSchema.optional(),
};

export const McpServerConfigSchema = z.discriminatedUnion('transport', [
  z.object({
    ...mcpBase,
    transport: z.literal('stdio'),
    command: z.string().min(1).max(LLM_SETTINGS_STRING_MAX_LENGTH),
    args: z.array(z.string().max(LLM_SETTINGS_STRING_MAX_LENGTH)).max(LLM_MCP_ARGS_MAX_COUNT),
    cwd: z.string().max(LLM_SETTINGS_STRING_MAX_LENGTH).optional(),
    envKeys: z.array(z.string().min(1).max(LLM_KEY_MAX_LENGTH)).max(LLM_MCP_ENV_KEYS_MAX_COUNT),
  }),
  z.object({
    ...mcpBase,
    transport: z.literal('http'),
    url: httpUrl(),
    headerNames: z.array(z.string().min(1).max(LLM_KEY_MAX_LENGTH)).max(LLM_MCP_ENV_KEYS_MAX_COUNT),
  }),
]);

export const McpServerMutationSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('upsert'),
    server: McpServerConfigSchema,
    secretValues: z
      .record(
        z.string().min(1).max(LLM_KEY_MAX_LENGTH),
        z.string().max(LLM_SECRET_VALUE_MAX_LENGTH),
      )
      .refine((value) => Object.keys(value).length <= LLM_MCP_SECRETS_MAX_KEYS, {
        message: `at most ${LLM_MCP_SECRETS_MAX_KEYS} secret values`,
      })
      .optional(),
  }),
  z.object({ action: z.literal('remove'), serverId: McpServerIdSchema }),
  z.object({
    action: z.literal('set-secret'),
    serverId: McpServerIdSchema,
    key: z.string().min(1).max(LLM_KEY_MAX_LENGTH),
    value: z.string().max(LLM_SECRET_VALUE_MAX_LENGTH),
  }),
  z.object({
    action: z.literal('clear-secret'),
    serverId: McpServerIdSchema,
    key: z.string().min(1).max(LLM_KEY_MAX_LENGTH),
  }),
]);

export const McpToolInfoSchema = z.object({
  name: z.string().min(1).max(LLM_TOOL_NAME_MAX_LENGTH),
  title: z.string().min(1).max(LLM_LABEL_MAX_LENGTH).optional(),
  description: z.string().max(LLM_TOOL_DESCRIPTION_MAX_LENGTH),
  inputSchema: JsonSchemaSchema,
});

export const McpServerCatalogSchema = z.object({
  serverId: McpServerIdSchema,
  tools: z.array(McpToolInfoSchema).max(LLM_MCP_TOOLS_MAX_COUNT),
  refreshedAt: timestamp(),
  stale: z.boolean(),
});

const mcpSnapshotBase = {
  ...mcpBase,
  status: McpServerStatusSchema,
  diagnostic: z.string().max(LLM_DIAGNOSTIC_MAX_LENGTH).optional(),
  catalogStale: z.boolean(),
  tools: z.array(McpToolInfoSchema).max(LLM_MCP_TOOLS_MAX_COUNT),
  secretPresence: secretPresenceSchema,
};

export const McpServerSnapshotSchema = z.discriminatedUnion('transport', [
  z.object({
    ...mcpSnapshotBase,
    transport: z.literal('stdio'),
    command: z.string().min(1).max(LLM_SETTINGS_STRING_MAX_LENGTH),
    args: z.array(z.string().max(LLM_SETTINGS_STRING_MAX_LENGTH)).max(LLM_MCP_ARGS_MAX_COUNT),
    cwd: z.string().max(LLM_SETTINGS_STRING_MAX_LENGTH).optional(),
    envKeys: z.array(z.string().min(1).max(LLM_KEY_MAX_LENGTH)).max(LLM_MCP_ENV_KEYS_MAX_COUNT),
  }),
  z.object({
    ...mcpSnapshotBase,
    transport: z.literal('http'),
    url: httpUrl(),
    headerNames: z.array(z.string().min(1).max(LLM_KEY_MAX_LENGTH)).max(LLM_MCP_ENV_KEYS_MAX_COUNT),
  }),
]);

export const WebSearchBackendSchema = z.object({
  endpoint: httpUrl(),
  method: z.enum(['GET', 'POST']).optional(),
  resultsPath: z.string().max(LLM_SETTINGS_STRING_MAX_LENGTH).optional(),
  apiKeyHeader: z.string().min(1).max(LLM_KEY_MAX_LENGTH).optional(),
});

export const WebConfigUpdateSchema = z.object({
  allowPrivateNetwork: z.boolean().optional(),
  search: WebSearchBackendSchema.nullable().optional(),
  searchSecret: z.string().max(LLM_SECRET_VALUE_MAX_LENGTH).nullable().optional(),
});

export const WebConfigSnapshotSchema = z.object({
  allowPrivateNetwork: z.boolean(),
  search: WebSearchBackendSchema.nullable(),
  secretPresent: z.boolean(),
  maxResultBytes: z.number().int().positive().optional(),
  maxRedirects: z.number().int().nonnegative().optional(),
  timeoutMs: z.number().int().positive().optional(),
});

export const WebToolSourceSnapshotSchema = z.object({
  id: z.literal('web'),
  kind: z.literal('builtin-web'),
  config: WebConfigSnapshotSchema,
});

export const McpToolSourceSnapshotSchema = z.object({
  id: id(),
  kind: z.literal('mcp'),
  server: McpServerSnapshotSchema,
});

export const CatalogToolSourceSnapshotSchema = z.object({
  id: id(),
  kind: z.enum(['core', 'plugin']),
  pluginId: id().optional(),
  enabled: z.boolean(),
  tools: z.array(ToolDefinitionSchema).max(LLM_TOOL_DEFINITIONS_MAX_COUNT),
});

export const ToolSourceSnapshotSchema = z.union([
  WebToolSourceSnapshotSchema,
  McpToolSourceSnapshotSchema,
  CatalogToolSourceSnapshotSchema,
]);

export const LlmSyncArgsSchema = z.object({ callerId: id().optional() });

export const LlmProvidersSchemas = defineSyncCollectionSchemas({
  resource: llmSyncResources.providers,
  args: LlmSyncArgsSchema,
  item: ProviderConfigSnapshotSchema,
});

export const LlmToolSourcesSchemas = defineSyncCollectionSchemas({
  resource: llmSyncResources.toolSources,
  args: LlmSyncArgsSchema,
  item: ToolSourceSnapshotSchema,
});

export const LlmToolGroupsSchemas = defineSyncCollectionSchemas({
  resource: llmSyncResources.toolGroups,
  args: LlmSyncArgsSchema,
  item: ToolGroupStateSchema,
  meta: ToolGroupsMetaSchema,
});

export const LlmPermissionsSchemas = defineSyncCollectionSchemas({
  resource: llmSyncResources.permissions,
  args: LlmSyncArgsSchema,
  item: PermissionRequestSchema,
  meta: PermissionSyncMetaSchema,
});

export const LlmRoutingSchemas = defineSyncCollectionSchemas({
  resource: llmSyncResources.routing,
  args: LlmSyncArgsSchema,
  item: RoutingConfigSchema,
});

export const LlmRecoveryStatusSchema = z.object({
  state: z.enum(['ready', 'degraded']),
  admissionPaused: z.boolean(),
  reason: z.string().min(1).max(LLM_DIAGNOSTIC_MAX_LENGTH).optional(),
  operation: z.string().min(1).max(LLM_KEY_MAX_LENGTH).optional(),
  taskId: TaskIdSchema.optional(),
  pendingTransitions: z.number().int().nonnegative(),
  pendingPermissionWrites: z.number().int().nonnegative(),
  pendingUsageSettlements: z.number().int().nonnegative().optional(),
  updatedAt: timestamp(),
});

export const LlmRecoverySchemas = defineSyncCollectionSchemas({
  resource: llmSyncResources.recovery,
  args: LlmSyncArgsSchema,
  item: LlmRecoveryStatusSchema,
});

export const LlmTaskContentSchemas = defineSyncStreamSchemas({
  resource: llmSyncResources.taskContent,
  args: TaskContentSyncArgsSchema,
  snapshot: TaskContentSnapshotSchema,
  delta: TaskContentDeltaSchema,
  live: TaskContentDeltaSchema,
});

export const LlmChatSessionsSchemas = defineSyncStreamSchemas({
  resource: llmSyncResources.chatSessions,
  args: ChatSessionsSyncArgsSchema,
  snapshot: ChatSessionsSnapshotSchema,
  delta: ChatSessionsEventSchema,
  live: ChatSessionsEventSchema,
  page: ChatSessionsPageRequestSchema,
});

export const LlmChatTranscriptSchemas = defineSyncStreamSchemas({
  resource: llmSyncResources.chatTranscript,
  args: ChatTranscriptSyncArgsSchema,
  snapshot: ChatTranscriptSnapshotSchema,
  delta: ChatTranscriptEventSchema,
  live: ChatTranscriptEventSchema,
  page: ChatTranscriptPageRequestSchema,
});

function collectionPayloadSchemas<TItem extends z.ZodType, TMeta extends z.ZodType>(
  item: TItem,
  meta: TMeta,
) {
  const items = z.array(versionedItemSchema(item));
  return {
    snapshot: z.object({ items, meta }),
    delta: z.object({
      upserts: items,
      removals: z.array(VersionedRemovalSchema),
      meta: meta.optional(),
    }),
  };
}

const providerPayloads = collectionPayloadSchemas(ProviderConfigSnapshotSchema, z.null());
const toolSourcePayloads = collectionPayloadSchemas(ToolSourceSnapshotSchema, z.null());
const toolGroupPayloads = collectionPayloadSchemas(ToolGroupStateSchema, ToolGroupsMetaSchema);
const permissionPayloads = collectionPayloadSchemas(
  PermissionRequestSchema,
  PermissionSyncMetaSchema,
);
const routingPayloads = collectionPayloadSchemas(RoutingConfigSchema, z.null());
const recoveryPayloads = collectionPayloadSchemas(LlmRecoveryStatusSchema, z.null());

/** Snapshot and delta payload schemas for each synced LLM resource. */
export const LlmProvidersSnapshotSchema = providerPayloads.snapshot;
export const LlmProvidersDeltaSchema = providerPayloads.delta;
export const LlmToolSourcesSnapshotSchema = toolSourcePayloads.snapshot;
export const LlmToolSourcesDeltaSchema = toolSourcePayloads.delta;
export const LlmToolGroupsSnapshotSchema = toolGroupPayloads.snapshot;
export const LlmToolGroupsDeltaSchema = toolGroupPayloads.delta;
export const LlmPermissionsSnapshotSchema = permissionPayloads.snapshot;
export const LlmPermissionsDeltaSchema = permissionPayloads.delta;
export const LlmRoutingSnapshotSchema = routingPayloads.snapshot;
export const LlmRoutingDeltaSchema = routingPayloads.delta;
export const LlmRecoverySnapshotSchema = recoveryPayloads.snapshot;
export const LlmRecoveryDeltaSchema = recoveryPayloads.delta;
