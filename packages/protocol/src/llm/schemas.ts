import { z } from 'zod';
import type { SyncPageRequest } from '../sync/descriptor.js';
import {
  VersionedRemovalSchema,
  defineSyncCollectionSchemas,
  defineSyncStreamSchemas,
  versionedItemSchema,
} from '../sync/schemas.js';
import type { JsonObject, JsonValue, Route } from './descriptor.js';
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
  TASK_CONTENT_KINDS,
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

function decodeEncodedRouteId(value: string): { configId: string; model: string } | null {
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

export const ChatTurnSchema = z
  .strictObject({
    sessionId: chatId(),
    turnId: chatId(),
    learnerMessageId: chatId(),
    assistantMessageId: chatId(),
    modelId: chatModelId(),
    create: z.boolean(),
    goal: chatGoal().optional(),
  })
  .refine((turn) => turn.learnerMessageId !== turn.assistantMessageId, {
    message: 'learner and assistant message ids must differ',
    path: ['assistantMessageId'],
  });

export const TaskRequestSchema = z.object({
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
});

export const TaskSubmitRequestSchema = TaskRequestSchema.extend({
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

export const ChatSessionSummarySchema = z.strictObject({
  id: chatId(),
  title: z
    .string()
    .min(1)
    .max(CHAT_TITLE_MAX_LENGTH)
    .refine(nonBlank, { message: 'chat title must not be blank' }),
  modelId: chatModelId(),
  reasoningLevel: label().refine(nonBlank).optional(),
  goal: chatGoal().optional(),
  contextUsedTokens: z.number().int().nonnegative().optional(),
  createdAt: chatTimestamp(),
  updatedAt: chatTimestamp(),
  lastActivityAt: chatTimestamp(),
  busy: z.boolean(),
});

export const ChatMessageSchema = z
  .strictObject({
    id: chatId(),
    turnId: chatId(),
    seq: z.number().int().nonnegative(),
    role: z.enum(['learner', 'assistant']),
    text: z
      .string()
      .max(CHAT_MESSAGE_MAX_BYTES)
      .refine((value) => utf8ByteLength(value) <= CHAT_MESSAGE_MAX_BYTES, {
        message: `chat message exceeds ${CHAT_MESSAGE_MAX_BYTES} UTF-8 bytes`,
      }),
    status: z.literal('stopped').optional(),
    createdAt: chatTimestamp(),
    truncated: z.boolean().optional(),
  })
  .refine((message) => message.role !== 'learner' || message.status === undefined, {
    message: 'learner messages cannot be stopped',
    path: ['status'],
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
    hasOlder: z.boolean(),
    truncated: z.boolean().optional(),
  })
  .refine(fitsJsonPageBudget, {
    message: `chat transcript page exceeds ${CHAT_PAGE_MAX_BYTES} serialized bytes`,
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
      messages: z.array(ChatMessageSchema).min(1).max(2),
    }),
    z.strictObject({ kind: z.literal('remove'), sessionId: chatId() }),
  ])
  .refine(fitsJsonPageBudget, {
    message: `chat transcript event exceeds ${CHAT_PAGE_MAX_BYTES} serialized bytes`,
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
