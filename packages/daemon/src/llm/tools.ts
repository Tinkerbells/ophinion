// Canonical tool registration seam and task-scoped tool catalog. Core, built-in web,
// plugin and MCP contributors register through one bounded registry; every task builds
// its own filtered toolkit with unique wire-safe aliases and reverse mappings.

import { Ajv, type ValidateFunction } from 'ajv';
import {
  LLM_CALLER_ID_MAX_LENGTH,
  LLM_ID_MAX_LENGTH,
  LLM_IMAGE_BASE64_MAX_LENGTH,
  LLM_KEY_MAX_LENGTH,
  LLM_LABEL_MAX_LENGTH,
  LLM_MAX_JSON_SCHEMA_NODES,
  LLM_JSON_MAX_DEPTH,
  LLM_TOOL_DEFINITIONS_MAX_COUNT,
  LLM_TOOL_DESCRIPTION_MAX_LENGTH,
  LLM_TOOL_LIST_MAX_COUNT,
  LLM_TOOL_NAME_MAX_LENGTH,
  LLM_TOOL_RESULT_MAX_LENGTH,
  LLM_WORKSPACE_ID_MAX_LENGTH,
  TOOL_CATEGORIES,
  TOOL_GRANT_KINDS,
  TOOL_GROUPS,
  isToolErrorCode,
  type CallerGrant,
  type CallerGrants,
  type JsonObject,
  type JsonSchema,
  type JsonValue,
  type ProviderCapabilities,
  type ProviderToolPolicy,
  type TaskToolRequirements,
  type ToolCall,
  type ToolCategory,
  type ToolDefinition,
  type ToolErrorCode,
  type ToolGrantKind,
  type ToolGrants,
  type ToolGroup,
  type ToolGroupsSettings,
  type ToolPolicy,
  type ToolRef,
  type ToolResult,
  type ToolResultImage,
  type ToolSourceGrant,
  type ToolSourceRef,
} from '@ophinion/protocol/llm';

export const DEFAULT_TOOL_REGISTRY_MAX_TOOLS = 256;
export const DEFAULT_TOOLKIT_MAX_TOOLS = LLM_TOOL_DEFINITIONS_MAX_COUNT;
export const DEFAULT_TOOL_RESULT_CAP_BYTES = LLM_TOOL_RESULT_MAX_LENGTH;
export const DEFAULT_TOOL_TIMEOUT_MS = 15_000;
export const MAX_TOOL_SCHEMA_BYTES = 32 * 1024;
export const MAX_TOOL_SCHEMA_KEYS = 256;
export const TOOL_WIRE_NAME_MAX_LENGTH = LLM_TOOL_NAME_MAX_LENGTH;
export const TOOL_ERROR_MESSAGE_MAX_BYTES = 1024;

const TOOL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;
const PLUGIN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;
const WIRE_SEGMENT_PATTERN = /[A-Za-z0-9_-]/;
const TOOL_GROUP_SET = new Set<string>(TOOL_GROUPS);
const TOOL_CATEGORY_SET = new Set<string>(TOOL_CATEGORIES);
const TOOL_GRANT_SET = new Set<string>(TOOL_GRANT_KINDS);

export type ToolOwner =
  | { kind: 'core' }
  | { kind: 'builtin-web' }
  | { kind: 'plugin'; pluginId: string }
  | { kind: 'mcp'; serverId: string };

export type ToolOperationErrorCode = ToolErrorCode | 'conflict';

export class ToolRegistryError extends Error {
  readonly code: ToolOperationErrorCode;

  constructor(code: ToolOperationErrorCode, message: string) {
    super(message);
    this.name = 'ToolRegistryError';
    this.code = code;
  }
}

export interface ToolProgressUpdate {
  message?: string;
  completed?: number;
  total?: number;
}

export type ToolProgressReporter = (update: ToolProgressUpdate) => void;

export interface ToolExecutionContext {
  taskId: string;
  callId?: string;
  callerId: string;
  workspaceId: string | null;
  signal: AbortSignal;
  progress: ToolProgressReporter;
}

export interface ToolExecutionOutput {
  content: string;
  isError?: boolean;
  errorCode?: ToolErrorCode;
  image?: ToolResultImage;
}

export type ToolHandler = (
  input: JsonValue,
  context: ToolExecutionContext,
) => Promise<ToolExecutionOutput> | ToolExecutionOutput;

export interface ToolRegistration {
  owner: ToolOwner;
  name: string;
  title?: string;
  description: string;
  group: ToolGroup;
  scope: string;
  category: ToolCategory;
  requiredGrant: ToolGrantKind;
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
  /** Optional caller allowlist for plugin tools; omitted allows any caller with a grant. */
  allowedCallers?: readonly string[];
  execute: ToolHandler;
}

export interface ToolArgumentValidation {
  valid: boolean;
  message?: string;
}

export interface RegisteredTool {
  readonly owner: ToolOwner;
  readonly source: ToolSourceRef;
  readonly name: string;
  readonly title?: string;
  readonly description: string;
  readonly group: ToolGroup;
  readonly scope: string;
  readonly category: ToolCategory;
  readonly requiredGrant: ToolGrantKind;
  readonly inputSchema: JsonSchema;
  readonly outputSchema?: JsonSchema;
  readonly allowedCallers?: readonly string[];
  readonly execute: ToolHandler;
  validateArguments(input: JsonValue): ToolArgumentValidation;
}

export interface ToolSchemaBounds {
  maxDepth: number;
  maxNodes: number;
  maxBytes: number;
}

export interface ToolRegistryOptions {
  maxTools?: number;
  schemaBounds?: Partial<ToolSchemaBounds>;
}

export interface ToolFailureReport {
  taskId: string;
  callerId: string;
  toolName: string;
  errorCode: ToolErrorCode;
  error: unknown;
}

export interface TaskToolkitOptions {
  registry: ToolRegistry;
  taskId: string;
  callerId: string;
  workspaceId?: string | null;
  signal: AbortSignal;
  progress?: ToolProgressReporter;
  /** Caller grants; `llm.tools` is required. Missing grants deny all tools. */
  callerGrants?: CallerGrants | readonly CallerGrant[];
  grants: ToolGrants;
  toolGroups: ToolGroupsSettings;
  providerToolPolicy?: ProviderToolPolicy;
  toolPolicy?: ToolPolicy;
  taskRequirements?: TaskToolRequirements;
  providerCapabilities?: Pick<ProviderCapabilities, 'toolCategories'> & { webTools?: boolean };
  /** Optional live authorization checked at discovery and every invocation. */
  authorizationCheck?: () => boolean;
  maxTools?: number;
  resultCapBytes?: number;
  toolTimeoutMs?: number;
  onError?: (report: ToolFailureReport) => void;
}

export interface TaskToolkitEntry {
  wireName: string;
  tool: RegisteredTool;
  definition: ToolDefinition;
}

export interface ToolCallExecutionOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface ToolContentTruncation {
  content: string;
  truncated: boolean;
}

export type PluginGrantDenialReason = 'not_granted' | 'disabled' | 'denied' | 'not_allowed';

export type PluginGrantCheck =
  { allowed: true } | { allowed: false; reason: PluginGrantDenialReason };

const DEFAULT_SCHEMA_BOUNDS: ToolSchemaBounds = {
  maxDepth: LLM_JSON_MAX_DEPTH,
  maxNodes: LLM_MAX_JSON_SCHEMA_NODES,
  maxBytes: MAX_TOOL_SCHEMA_BYTES,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isJsonPrimitive(value: unknown): value is string | number | boolean | null {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  return typeof value === 'number' && Number.isFinite(value);
}

function boundString(value: string, maxBytes: number): string {
  const result = truncateToolText(value, maxBytes);
  return result.content;
}

function validIdentifier(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= maxLength;
}

function validToolName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= LLM_TOOL_NAME_MAX_LENGTH &&
    TOOL_NAME_PATTERN.test(value)
  );
}

function validPluginId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= LLM_ID_MAX_LENGTH &&
    PLUGIN_ID_PATTERN.test(value)
  );
}

function normalizeOwner(owner: ToolOwner): { owner: ToolOwner; source: ToolSourceRef } {
  if (!isRecord(owner)) {
    throw new ToolRegistryError('invalid_request', 'Tool owner must be an object');
  }
  switch (owner.kind) {
    case 'core':
      return { owner: { kind: 'core' }, source: { kind: 'core' } };
    case 'builtin-web':
      return { owner: { kind: 'builtin-web' }, source: { kind: 'builtin-web' } };
    case 'plugin': {
      if (!validPluginId(owner.pluginId)) {
        throw new ToolRegistryError('invalid_request', 'Plugin owner requires a valid pluginId');
      }
      return {
        owner: { kind: 'plugin', pluginId: owner.pluginId },
        source: { kind: 'plugin', pluginId: owner.pluginId },
      };
    }
    case 'mcp': {
      if (!validPluginId(owner.serverId)) {
        throw new ToolRegistryError('invalid_request', 'MCP owner requires a valid serverId');
      }
      return {
        owner: { kind: 'mcp', serverId: owner.serverId },
        source: { kind: 'mcp', serverId: owner.serverId },
      };
    }
    default:
      throw new ToolRegistryError('invalid_request', 'Unsupported tool owner kind');
  }
}

function assertOwnerGroupAndGrant(
  owner: ToolOwner,
  group: ToolGroup,
  requiredGrant: ToolGrantKind,
): void {
  switch (owner.kind) {
    case 'core':
      if (group !== 'core' || requiredGrant !== 'core') {
        throw new ToolRegistryError(
          'invalid_request',
          'Core tools must use group "core" and grant "core"',
        );
      }
      return;
    case 'builtin-web':
      if (group !== 'web' || (requiredGrant !== 'web' && requiredGrant !== 'network')) {
        throw new ToolRegistryError(
          'invalid_request',
          'Built-in web tools must use group "web" and grant "web" or "network"',
        );
      }
      return;
    case 'plugin':
      if (group !== 'plugin' || requiredGrant !== 'plugin') {
        throw new ToolRegistryError(
          'invalid_request',
          'Plugin tools must use group "plugin" and grant "plugin"',
        );
      }
      return;
    case 'mcp':
      if (group !== 'mcp' || requiredGrant !== 'mcp') {
        throw new ToolRegistryError(
          'invalid_request',
          'MCP tools must use group "mcp" and grant "mcp"',
        );
      }
      return;
  }
}

function cloneBoundedJsonValue(
  value: unknown,
  label: string,
  bounds: ToolSchemaBounds,
  depth: number,
  counter: { nodes: number },
): JsonValue {
  counter.nodes += 1;
  if (counter.nodes > bounds.maxNodes) {
    throw new ToolRegistryError('too_large', `${label} exceeds the maximum node count`);
  }
  if (depth > bounds.maxDepth) {
    throw new ToolRegistryError('too_large', `${label} exceeds the maximum depth`);
  }
  if (isJsonPrimitive(value)) return value;
  if (Array.isArray(value)) {
    const result: JsonValue[] = [];
    for (const entry of value) {
      result.push(cloneBoundedJsonValue(entry, label, bounds, depth + 1, counter));
    }
    return result;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value);
    if (keys.length > MAX_TOOL_SCHEMA_KEYS) {
      throw new ToolRegistryError('too_large', `${label} exceeds the maximum key count`);
    }
    const result: JsonObject = {};
    for (const key of keys) {
      if (key.length === 0 || key.length > MAX_TOOL_SCHEMA_KEYS) {
        throw new ToolRegistryError('invalid_request', `${label} contains an invalid key`);
      }
      result[key] = cloneBoundedJsonValue(value[key], label, bounds, depth + 1, counter);
    }
    return result;
  }
  throw new ToolRegistryError('invalid_request', `${label} must be valid JSON`);
}

function normalizeSchema(
  schema: JsonSchema,
  label: string,
  bounds: ToolSchemaBounds,
  requireObject: boolean,
): JsonSchema {
  if (!isRecord(schema)) {
    throw new ToolRegistryError('invalid_request', `${label} must be a JSON object`);
  }
  const cloned = cloneBoundedJsonValue(schema, label, bounds, 0, { nodes: 0 });
  if (!isRecord(cloned)) {
    throw new ToolRegistryError('invalid_request', `${label} must be a JSON object`);
  }
  if (cloned.type !== undefined && cloned.type !== 'object') {
    if (requireObject) {
      throw new ToolRegistryError('invalid_request', `${label} must describe an object`);
    }
  }
  if (requireObject && cloned.type === undefined) {
    cloned.type = 'object';
  }
  const bytes = Buffer.byteLength(JSON.stringify(cloned), 'utf8');
  if (bytes > bounds.maxBytes) {
    throw new ToolRegistryError('too_large', `${label} exceeds the maximum byte size`);
  }
  return cloned;
}

function normalizeAllowedCallers(
  allowedCallers: readonly string[] | undefined,
): readonly string[] | undefined {
  if (allowedCallers === undefined) return undefined;
  if (!Array.isArray(allowedCallers) || allowedCallers.length > LLM_TOOL_LIST_MAX_COUNT) {
    throw new ToolRegistryError('invalid_request', 'allowedCallers must be a bounded list');
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const callerId of allowedCallers) {
    if (!validIdentifier(callerId, LLM_CALLER_ID_MAX_LENGTH)) {
      throw new ToolRegistryError('invalid_request', 'allowedCallers contains an invalid caller');
    }
    if (!seen.has(callerId)) {
      seen.add(callerId);
      result.push(callerId);
    }
  }
  return result;
}

function normalizeDescription(value: unknown): string {
  if (typeof value !== 'string' || value.length > LLM_TOOL_DESCRIPTION_MAX_LENGTH) {
    throw new ToolRegistryError('invalid_request', 'Tool description is invalid or too long');
  }
  return value;
}

function normalizeTitle(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length < 1 || value.length > LLM_LABEL_MAX_LENGTH) {
    throw new ToolRegistryError('invalid_request', 'Tool title is invalid or too long');
  }
  return value;
}

function normalizeScope(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > LLM_KEY_MAX_LENGTH) {
    throw new ToolRegistryError('invalid_request', 'Tool scope is invalid or too long');
  }
  return value;
}

interface PreparedToolRegistration {
  readonly owner: ToolOwner;
  readonly source: ToolSourceRef;
  readonly name: string;
  readonly title: string | undefined;
  readonly description: string;
  readonly group: ToolGroup;
  readonly scope: string;
  readonly category: ToolCategory;
  readonly requiredGrant: ToolGrantKind;
  readonly inputSchema: JsonSchema;
  readonly outputSchema: JsonSchema | undefined;
  readonly allowedCallers: readonly string[] | undefined;
  readonly execute: ToolRegistration['execute'];
}

function validateRegistrationMetadata(registration: ToolRegistration): {
  owner: ToolOwner;
  source: ToolSourceRef;
} {
  if (!isRecord(registration)) {
    throw new ToolRegistryError('invalid_request', 'Tool registration must be an object');
  }
  const { owner, source } = normalizeOwner(registration.owner);
  if (!validToolName(registration.name)) {
    throw new ToolRegistryError('invalid_request', 'Tool name is invalid');
  }
  if (typeof registration.execute !== 'function') {
    throw new ToolRegistryError('invalid_request', 'Tool execute must be a function');
  }
  if (!TOOL_GROUP_SET.has(registration.group)) {
    throw new ToolRegistryError('invalid_request', 'Unsupported tool group');
  }
  if (!TOOL_CATEGORY_SET.has(registration.category)) {
    throw new ToolRegistryError('invalid_request', 'Unsupported tool category');
  }
  if (!TOOL_GRANT_SET.has(registration.requiredGrant)) {
    throw new ToolRegistryError('invalid_request', 'Unsupported tool grant kind');
  }
  assertOwnerGroupAndGrant(owner, registration.group, registration.requiredGrant);
  return { owner, source };
}

function prepareRegistration(
  registration: ToolRegistration,
  schemaBounds: ToolSchemaBounds,
): PreparedToolRegistration {
  const { owner, source } = validateRegistrationMetadata(registration);
  const inputSchema = normalizeSchema(registration.inputSchema, 'inputSchema', schemaBounds, true);
  const outputSchema =
    registration.outputSchema === undefined
      ? undefined
      : normalizeSchema(registration.outputSchema, 'outputSchema', schemaBounds, false);
  return {
    owner,
    source,
    name: registration.name,
    title: normalizeTitle(registration.title),
    description: normalizeDescription(registration.description),
    group: registration.group,
    scope: normalizeScope(registration.scope),
    category: registration.category,
    requiredGrant: registration.requiredGrant,
    inputSchema,
    outputSchema,
    allowedCallers: normalizeAllowedCallers(registration.allowedCallers),
    execute: registration.execute,
  };
}

function formatAjvError(error: { instancePath?: string; message?: string } | undefined): string {
  if (!error) return 'Invalid arguments';
  const path = error.instancePath && error.instancePath.length > 0 ? error.instancePath : '/';
  const message = error.message ?? 'does not match the schema';
  return boundString(`${path} ${message}`, TOOL_ERROR_MESSAGE_MAX_BYTES);
}

function compileInputValidator(
  schema: JsonSchema,
  label: string,
): (input: JsonValue) => ToolArgumentValidation {
  const ajv = new Ajv({
    strict: false,
    allErrors: false,
    addUsedSchema: false,
    validateFormats: false,
  });
  let validate: ValidateFunction;
  try {
    validate = ajv.compile(schema);
  } catch (error) {
    const reason = error instanceof Error ? boundString(error.message, 256) : 'invalid schema';
    throw new ToolRegistryError(
      'invalid_request',
      `${label} is not a valid JSON Schema: ${reason}`,
    );
  }
  return (input: JsonValue): ToolArgumentValidation => {
    try {
      const ok = validate(input);
      if (ok) return { valid: true };
      return { valid: false, message: formatAjvError(validate.errors?.[0]) };
    } catch {
      return { valid: false, message: 'Invalid arguments' };
    }
  };
}

export class ToolRegistry {
  private readonly maxTools: number;
  private readonly schemaBounds: ToolSchemaBounds;
  private readonly toolsByGroup = new Map<ToolGroup, Map<string, RegisteredTool>>();
  private readonly toolsInOrder: RegisteredTool[] = [];

  constructor(options: ToolRegistryOptions = {}) {
    const maxTools = options.maxTools ?? DEFAULT_TOOL_REGISTRY_MAX_TOOLS;
    if (!Number.isSafeInteger(maxTools) || maxTools < 1 || maxTools > 10_000) {
      throw new RangeError('maxTools must be a positive bounded integer');
    }
    this.maxTools = maxTools;
    const bounds = { ...DEFAULT_SCHEMA_BOUNDS, ...options.schemaBounds };
    if (
      !Number.isSafeInteger(bounds.maxDepth) ||
      bounds.maxDepth < 1 ||
      !Number.isSafeInteger(bounds.maxNodes) ||
      bounds.maxNodes < 1 ||
      !Number.isSafeInteger(bounds.maxBytes) ||
      bounds.maxBytes < 1
    ) {
      throw new RangeError('schema bounds must be positive integers');
    }
    this.schemaBounds = bounds;
  }

  get size(): number {
    return this.toolsInOrder.length;
  }

  register(registration: ToolRegistration): RegisteredTool {
    const prepared = prepareRegistration(registration, this.schemaBounds);
    const groupMap = this.toolsByGroup.get(prepared.group);
    if (groupMap?.has(prepared.name)) {
      throw new ToolRegistryError(
        'conflict',
        `Tool "${prepared.name}" is already registered in group "${prepared.group}"`,
      );
    }
    if (this.toolsInOrder.length >= this.maxTools) {
      throw new ToolRegistryError('too_large', 'Tool registry capacity reached');
    }
    const validateArguments = compileInputValidator(prepared.inputSchema, 'inputSchema');
    const registered: RegisteredTool = {
      owner: prepared.owner,
      source: prepared.source,
      name: prepared.name,
      ...(prepared.title !== undefined ? { title: prepared.title } : {}),
      description: prepared.description,
      group: prepared.group,
      scope: prepared.scope,
      category: prepared.category,
      requiredGrant: prepared.requiredGrant,
      inputSchema: prepared.inputSchema,
      ...(prepared.outputSchema !== undefined ? { outputSchema: prepared.outputSchema } : {}),
      ...(prepared.allowedCallers !== undefined ? { allowedCallers: prepared.allowedCallers } : {}),
      execute: prepared.execute,
      validateArguments,
    };

    let target = this.toolsByGroup.get(prepared.group);
    if (!target) {
      target = new Map<string, RegisteredTool>();
      this.toolsByGroup.set(prepared.group, target);
    }
    target.set(prepared.name, registered);
    this.toolsInOrder.push(registered);
    return registered;
  }

  unregister(owner: ToolOwner, group: ToolGroup, name: string): boolean {
    const groupMap = this.toolsByGroup.get(group);
    const existing = groupMap?.get(name);
    if (!existing) return false;
    if (!sameOwner(existing.owner, owner)) return false;
    groupMap?.delete(name);
    if (groupMap && groupMap.size === 0) this.toolsByGroup.delete(group);
    const index = this.toolsInOrder.indexOf(existing);
    if (index >= 0) this.toolsInOrder.splice(index, 1);
    return true;
  }

  clear(): void {
    this.toolsByGroup.clear();
    this.toolsInOrder.length = 0;
  }

  get(group: ToolGroup, name: string): RegisteredTool | undefined {
    return this.toolsByGroup.get(group)?.get(name);
  }

  list(): RegisteredTool[] {
    return [...this.toolsInOrder];
  }
}

function sameOwner(left: ToolOwner, right: ToolOwner): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === 'plugin' && right.kind === 'plugin') return left.pluginId === right.pluginId;
  if (left.kind === 'mcp' && right.kind === 'mcp') return left.serverId === right.serverId;
  return true;
}

export function truncateToolText(content: string, maxBytes: number): ToolContentTruncation {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new RangeError('maxBytes must be a positive integer');
  }
  const bytes = Buffer.from(content, 'utf8');
  if (bytes.length <= maxBytes) return { content, truncated: false };
  const marker = `\n[truncated: output exceeded ${maxBytes} bytes]`;
  const markerBytes = Buffer.byteLength(marker, 'utf8');
  if (maxBytes <= markerBytes) {
    const clipped = Buffer.from(marker, 'utf8').subarray(0, maxBytes).toString('utf8');
    return { content: clipped, truncated: true };
  }
  let end = maxBytes - markerBytes;
  while (end > 0) {
    const byte = bytes[end];
    if (byte === undefined) break;
    if ((byte & 0xc0) !== 0x80) break;
    end -= 1;
  }
  const prefix = bytes.subarray(0, end).toString('utf8');
  return { content: `${prefix}${marker}`, truncated: true };
}

function stripControlCharacters(value: string): string {
  let result = '';
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    const isControl =
      (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f;
    result += isControl ? ' ' : character;
  }
  return result;
}

export function boundToolMessage(message: string, maxBytes = TOOL_ERROR_MESSAGE_MAX_BYTES): string {
  const sanitized = stripControlCharacters(message).trim();
  if (sanitized.length === 0) return 'Tool call failed';
  return boundString(sanitized, maxBytes);
}

export function createToolErrorResult(
  callId: string,
  errorCode: ToolErrorCode,
  message: string,
): ToolResult {
  const boundedCallId =
    typeof callId === 'string' && callId.length >= 1 && callId.length <= LLM_ID_MAX_LENGTH
      ? callId
      : 'unknown';
  return {
    callId: boundedCallId,
    content: boundToolMessage(message),
    isError: true,
    errorCode,
  };
}

function sourceGrantAllows(grant: ToolSourceGrant | undefined, toolName: string): boolean {
  if (!grant || grant.enabled !== true) return false;
  if (grant.deniedTools?.includes(toolName)) return false;
  if (grant.allowedTools === undefined) return true;
  return grant.allowedTools.includes(toolName);
}

export function checkPluginToolGrant(
  grants: ToolGrants,
  pluginId: string,
  toolName: string,
): PluginGrantCheck {
  const grant = grants.pluginTools?.[pluginId];
  if (!grant) return { allowed: false, reason: 'not_granted' };
  if (grant.enabled !== true) return { allowed: false, reason: 'disabled' };
  if (grant.deniedTools?.includes(toolName)) return { allowed: false, reason: 'denied' };
  if (grant.allowedTools !== undefined && !grant.allowedTools.includes(toolName)) {
    return { allowed: false, reason: 'not_allowed' };
  }
  return { allowed: true };
}

function callerHasToolsGrant(
  callerGrants: TaskToolkitOptions['callerGrants'],
  callerId: string,
): boolean {
  if (callerGrants === undefined) return false;
  if (Array.isArray(callerGrants)) {
    return (callerGrants as readonly CallerGrant[]).includes('llm.tools');
  }
  if (!isRecord(callerGrants)) return false;
  const objectGrants = callerGrants as CallerGrants;
  if (objectGrants.callerId !== callerId) return false;
  return Array.isArray(objectGrants.grants) && objectGrants.grants.includes('llm.tools');
}

function policyAllowsCore(policy: ToolPolicy, tool: RegisteredTool): boolean {
  if (policy.coreTools === undefined) return true;
  if (policy.coreTools === false) return false;
  if (Array.isArray(policy.coreTools)) return policy.coreTools.includes(tool.name);
  return true;
}

function policyAllowsPlugin(policy: ToolPolicy, tool: RegisteredTool): boolean {
  if (policy.pluginTools === undefined) return true;
  if (policy.pluginTools.includes(tool.name)) return true;
  return tool.source.kind === 'plugin' && policy.pluginTools.includes(tool.source.pluginId);
}

function policyAllowsMcp(policy: ToolPolicy, tool: RegisteredTool): boolean {
  if (tool.source.kind !== 'mcp') return true;
  const serverId = tool.source.serverId;
  if (policy.mcpServers !== undefined && !policy.mcpServers.includes(serverId)) {
    return false;
  }
  if (policy.mcpTools === undefined) return true;
  return policy.mcpTools.some((ref) => ref.server === serverId && ref.tool === tool.name);
}

function policyAllowsTool(policy: ToolPolicy | undefined, tool: RegisteredTool): boolean {
  if (!policy) return true;
  if (policy.harnessTier === 'no_tools') return false;
  if (tool.group === 'web' && policy.web === false) return false;
  if (tool.requiredGrant === 'network' && policy.network === false) return false;
  if (tool.group === 'core' && !policyAllowsCore(policy, tool)) return false;
  if (tool.group === 'plugin' && !policyAllowsPlugin(policy, tool)) return false;
  return policyAllowsMcp(policy, tool);
}

function matchesPluginSelector(selector: readonly string[], tool: RegisteredTool): boolean {
  if (selector.includes(tool.name)) return true;
  return tool.source.kind === 'plugin' && selector.includes(tool.source.pluginId);
}

function requirementsAllowTool(
  requirements: TaskToolRequirements | undefined,
  tool: RegisteredTool,
): boolean {
  if (!requirements) return true;
  if (requirements.harnessTier === 'no_tools') return false;
  if (tool.group === 'web' && requirements.web === false) return false;
  if (
    (tool.group === 'web' || tool.requiredGrant === 'network') &&
    requirements.network === false
  ) {
    return false;
  }
  if (requirements.categories !== undefined && !requirements.categories.includes(tool.category)) {
    return false;
  }
  if (
    tool.group === 'core' &&
    requirements.coreTools !== undefined &&
    !requirements.coreTools.includes(tool.name)
  ) {
    return false;
  }
  if (
    tool.group === 'plugin' &&
    requirements.pluginTools !== undefined &&
    !matchesPluginSelector(requirements.pluginTools, tool)
  ) {
    return false;
  }
  if (
    tool.source.kind === 'mcp' &&
    requirements.mcpServers !== undefined &&
    !requirements.mcpServers.includes(tool.source.serverId)
  ) {
    return false;
  }
  return true;
}

function grantsAllowTool(grants: ToolGrants, tool: RegisteredTool, callerId: string): boolean {
  if (tool.allowedCallers !== undefined && !tool.allowedCallers.includes(callerId)) return false;
  switch (tool.requiredGrant) {
    case 'web':
      return grants.web === true;
    case 'network':
      return grants.network === true;
    case 'core':
      if (grants.coreTools === true) return true;
      return Array.isArray(grants.coreTools) && grants.coreTools.includes(tool.name);
    case 'plugin':
      if (tool.source.kind !== 'plugin') return false;
      return checkPluginToolGrant(grants, tool.source.pluginId, tool.name).allowed;
    case 'mcp':
      if (tool.source.kind !== 'mcp') return false;
      return sourceGrantAllows(grants.mcpServers?.[tool.source.serverId], tool.name);
    case 'harness':
      return grants.harnessTier === 'workspace' || grants.harnessTier === 'host';
  }
}

function capabilityAllowsTool(
  capabilities: TaskToolkitOptions['providerCapabilities'],
  tool: RegisteredTool,
): boolean {
  if (!capabilities) return true;
  if (capabilities.webTools === false && tool.group === 'web') return false;
  if (
    capabilities.toolCategories !== undefined &&
    !capabilities.toolCategories.includes(tool.category)
  ) {
    return false;
  }
  return true;
}

function providerPolicyAllowsTool(
  policy: ProviderToolPolicy | undefined,
  tool: RegisteredTool,
  disabledTools: ReadonlySet<string>,
): boolean {
  if (!policy) return true;
  if (policy.enabled !== true) return false;
  if (disabledTools.has(tool.name)) return false;
  if (disabledTools.has(`${tool.group}:${tool.name}`)) return false;
  if (disabledTools.has(`${tool.source.kind}:${tool.name}`)) return false;
  if (tool.source.kind === 'plugin') {
    if (
      disabledTools.has(`${tool.source.pluginId}:${tool.name}`) ||
      disabledTools.has(`plugin:${tool.source.pluginId}:${tool.name}`)
    ) {
      return false;
    }
  }
  if (tool.source.kind === 'mcp') {
    if (
      disabledTools.has(`${tool.source.serverId}:${tool.name}`) ||
      disabledTools.has(`mcp:${tool.source.serverId}:${tool.name}`)
    ) {
      return false;
    }
  }
  if (disabledTools.has(baseWireAlias(tool))) return false;
  return true;
}

function sanitizeWireSegment(value: string, maxLength: number): string {
  let result = '';
  for (const character of value) {
    if (!WIRE_SEGMENT_PATTERN.test(character)) {
      if (result.length > 0 && !result.endsWith('_')) result += '_';
      continue;
    }
    if (character === '_' && (result.length === 0 || result.endsWith('_'))) continue;
    result += character;
  }
  while (result.endsWith('_')) result = result.slice(0, -1);
  if (result.length === 0) result = 'tool';
  return result.slice(0, maxLength);
}

function baseWireAlias(tool: RegisteredTool): string {
  const name = sanitizeWireSegment(tool.name, 64);
  switch (tool.source.kind) {
    case 'core':
      return `core_${name}`;
    case 'builtin-web':
      return `web_${name}`;
    case 'plugin':
      return `plugin_${sanitizeWireSegment(tool.source.pluginId, 32)}_${name}`;
    case 'mcp':
      return `mcp_${sanitizeWireSegment(tool.source.serverId, 32)}_${name}`;
    case 'harness':
      return `harness_${name}`;
  }
}

function allocateWireAlias(tool: RegisteredTool, used: Set<string>): string {
  const base = baseWireAlias(tool).slice(0, TOOL_WIRE_NAME_MAX_LENGTH);
  if (!used.has(base)) return base;
  for (let suffix = 2; suffix <= 9999; suffix += 1) {
    const tail = `_${suffix}`;
    const candidate = `${base.slice(0, TOOL_WIRE_NAME_MAX_LENGTH - tail.length)}${tail}`;
    if (!used.has(candidate)) return candidate;
  }
  throw new ToolRegistryError('too_large', 'Unable to allocate a unique wire tool name');
}

export function matchesToolRef(ref: ToolRef, tool: RegisteredTool, wireName: string): boolean {
  if (ref.kind === 'tool') {
    if (ref.name === tool.name || ref.name === wireName) return true;
    if (tool.source.kind === 'plugin') {
      return ref.name === `${tool.source.pluginId}:${tool.name}`;
    }
    return false;
  }
  return (
    tool.source.kind === 'mcp' && tool.source.serverId === ref.server && tool.name === ref.tool
  );
}

export function policyPreapprovesTool(
  policy: ToolPolicy,
  tool: RegisteredTool,
  wireName: string,
): boolean {
  return policy.preapproved.some((ref) => matchesToolRef(ref, tool, wireName));
}

function normalizeToolProgress(update: ToolProgressUpdate): ToolProgressUpdate | null {
  if (!isRecord(update)) return null;
  const result: ToolProgressUpdate = {};
  if (typeof update.message === 'string') {
    result.message = boundString(update.message, 512);
  }
  if (typeof update.completed === 'number' && Number.isFinite(update.completed)) {
    result.completed = Math.max(0, update.completed);
  }
  if (typeof update.total === 'number' && Number.isFinite(update.total)) {
    result.total = Math.max(0, update.total);
  }
  return result;
}

function createExecutionSignal(
  parents: readonly (AbortSignal | undefined)[],
  timeoutMs: number,
): { signal: AbortSignal; cleanup(): void; timedOut(): boolean } {
  const controller = new AbortController();
  let timedOutFlag = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listeners: Array<{ signal: AbortSignal; listener: () => void }> = [];

  const abortFromParent = (parent: AbortSignal): void => {
    if (controller.signal.aborted) return;
    controller.abort(parent.reason);
  };

  for (const parent of parents) {
    if (!parent) continue;
    if (parent.aborted) {
      abortFromParent(parent);
    } else {
      const listener = (): void => abortFromParent(parent);
      parent.addEventListener('abort', listener, { once: true });
      listeners.push({ signal: parent, listener });
    }
  }

  if (!controller.signal.aborted) {
    if (timeoutMs <= 0) {
      timedOutFlag = true;
      const timeoutError = new Error('Tool call timed out');
      timeoutError.name = 'TimeoutError';
      controller.abort(timeoutError);
    } else {
      timer = setTimeout(() => {
        if (controller.signal.aborted) return;
        timedOutFlag = true;
        const timeoutError = new Error('Tool call timed out');
        timeoutError.name = 'TimeoutError';
        controller.abort(timeoutError);
      }, timeoutMs);
    }
  }

  return {
    signal: controller.signal,
    cleanup(): void {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      for (const { signal, listener } of listeners) {
        signal.removeEventListener('abort', listener);
      }
      listeners.length = 0;
    },
    timedOut(): boolean {
      return timedOutFlag;
    },
  };
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  onLateError: (error: unknown) => void,
): Promise<{ aborted: true } | { aborted: false; value: T }> {
  if (signal.aborted) {
    promise.then(undefined, onLateError);
    return Promise.resolve({ aborted: true });
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      resolve({ aborted: true });
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve({ aborted: false, value });
      },
      (error: unknown) => {
        if (settled) {
          onLateError(error);
          return;
        }
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function toToolErrorCode(error: unknown): ToolErrorCode {
  if (error instanceof ToolRegistryError) {
    switch (error.code) {
      case 'conflict':
        return 'invalid_request';
      case 'invalid_request':
      case 'unauthorized':
      case 'permission_denied':
      case 'not_found':
      case 'too_large':
      case 'unsupported':
      case 'tool_unavailable':
      case 'tool_timeout':
      case 'internal':
        return error.code;
    }
  }
  if (error instanceof Error && error.name === 'TimeoutError') return 'tool_timeout';
  if (error instanceof Error && error.name === 'AbortError') return 'tool_timeout';
  return 'internal';
}

function normalizeImage(image: unknown): ToolResultImage | null {
  if (!isRecord(image)) return null;
  const dataBase64 = image.dataBase64;
  const mimeType = image.mimeType;
  if (
    typeof dataBase64 !== 'string' ||
    dataBase64.length === 0 ||
    dataBase64.length > LLM_IMAGE_BASE64_MAX_LENGTH ||
    typeof mimeType !== 'string' ||
    mimeType.length === 0 ||
    mimeType.length > LLM_KEY_MAX_LENGTH
  ) {
    return null;
  }
  return { dataBase64, mimeType };
}

interface ToolkitLimits {
  readonly maxTools: number;
  readonly resultCapBytes: number;
  readonly toolTimeoutMs: number;
}

type ResolvedToolCall = { ok: true; entry: TaskToolkitEntry } | { ok: false; result: ToolResult };

function validateToolkitOptions(options: TaskToolkitOptions): void {
  if (!validIdentifier(options.taskId, LLM_ID_MAX_LENGTH)) {
    throw new ToolRegistryError('invalid_request', 'Task id is invalid');
  }
  if (!validIdentifier(options.callerId, LLM_CALLER_ID_MAX_LENGTH)) {
    throw new ToolRegistryError('invalid_request', 'Caller id is invalid');
  }
  if (
    options.workspaceId !== undefined &&
    options.workspaceId !== null &&
    !validIdentifier(options.workspaceId, LLM_WORKSPACE_ID_MAX_LENGTH)
  ) {
    throw new ToolRegistryError('invalid_request', 'Workspace id is invalid');
  }
  if (!(options.signal instanceof AbortSignal)) {
    throw new ToolRegistryError('invalid_request', 'Task signal is required');
  }
}

function resolveToolkitLimits(options: TaskToolkitOptions): ToolkitLimits {
  const maxTools = options.maxTools ?? DEFAULT_TOOLKIT_MAX_TOOLS;
  if (!Number.isSafeInteger(maxTools) || maxTools < 1 || maxTools > DEFAULT_TOOLKIT_MAX_TOOLS) {
    throw new RangeError('maxTools must be a positive integer within the toolkit bound');
  }
  const resultCapBytes = options.resultCapBytes ?? DEFAULT_TOOL_RESULT_CAP_BYTES;
  if (
    !Number.isSafeInteger(resultCapBytes) ||
    resultCapBytes < 1 ||
    resultCapBytes > LLM_TOOL_RESULT_MAX_LENGTH
  ) {
    throw new RangeError('resultCapBytes must be a positive integer within the result bound');
  }
  const toolTimeoutMs = options.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
  if (!Number.isSafeInteger(toolTimeoutMs) || toolTimeoutMs < 1) {
    throw new RangeError('toolTimeoutMs must be a positive integer');
  }
  return { maxTools, resultCapBytes, toolTimeoutMs };
}

function abortedToolResult(callId: string, timedOut: boolean): ToolResult {
  return createToolErrorResult(
    callId,
    'tool_timeout',
    timedOut ? 'Tool call timed out' : 'Tool call aborted',
  );
}

function toToolDefinition(tool: RegisteredTool, wireName: string): ToolDefinition {
  return {
    name: wireName,
    description: tool.description,
    inputSchema: tool.inputSchema,
    source: tool.source,
    group: tool.group,
    category: tool.category,
    requiredGrant: tool.requiredGrant,
    ...(tool.outputSchema !== undefined ? { outputSchema: tool.outputSchema } : {}),
  };
}

export class TaskToolkit {
  readonly taskId: string;
  readonly callerId: string;
  readonly workspaceId: string | null;
  private readonly registry: ToolRegistry;
  private readonly baseSignal: AbortSignal;
  private readonly progressReporter: ToolProgressReporter | undefined;
  private readonly callerGrants: TaskToolkitOptions['callerGrants'];
  private readonly grants: ToolGrants;
  private readonly toolGroups: ToolGroupsSettings;
  private readonly providerToolPolicy: ProviderToolPolicy | undefined;
  private readonly disabledTools: ReadonlySet<string>;
  private readonly authorizationCheck: (() => boolean) | undefined;
  private readonly policy: ToolPolicy | undefined;
  private readonly requirements: TaskToolRequirements | undefined;
  private readonly capabilities: TaskToolkitOptions['providerCapabilities'];
  private readonly resultCapBytes: number;
  private readonly toolTimeoutMs: number;
  private readonly onError: ((report: ToolFailureReport) => void) | undefined;
  private readonly entriesByWireName = new Map<string, TaskToolkitEntry>();
  private readonly entriesInOrder: TaskToolkitEntry[] = [];
  private cleared = false;

  constructor(options: TaskToolkitOptions) {
    validateToolkitOptions(options);
    const limits = resolveToolkitLimits(options);
    this.registry = options.registry;
    this.taskId = options.taskId;
    this.callerId = options.callerId;
    this.workspaceId = options.workspaceId ?? null;
    this.baseSignal = options.signal;
    this.progressReporter = options.progress;
    this.callerGrants = options.callerGrants;
    this.grants = options.grants;
    this.toolGroups = options.toolGroups;
    this.providerToolPolicy = options.providerToolPolicy;
    this.disabledTools = new Set(options.providerToolPolicy?.disabledTools ?? []);
    this.authorizationCheck = options.authorizationCheck;
    this.policy = options.toolPolicy;
    this.requirements = options.taskRequirements;
    this.capabilities = options.providerCapabilities;
    this.resultCapBytes = limits.resultCapBytes;
    this.toolTimeoutMs = limits.toolTimeoutMs;
    this.onError = options.onError;
    this.buildEntries(limits.maxTools);
  }

  private buildEntries(maxTools: number): void {
    if (
      !callerHasToolsGrant(this.callerGrants, this.callerId) ||
      this.toolGroups.enabled !== true
    ) {
      return;
    }
    const candidates = this.registry.list().filter((tool) => this.isToolAuthorized(tool));
    if (candidates.length > maxTools) {
      throw new ToolRegistryError(
        'too_large',
        `Task tool catalog exceeds the maximum of ${maxTools} tools`,
      );
    }
    const usedWireNames = new Set<string>();
    for (const tool of candidates) {
      const wireName = allocateWireAlias(tool, usedWireNames);
      usedWireNames.add(wireName);
      const entry: TaskToolkitEntry = {
        wireName,
        tool,
        definition: toToolDefinition(tool, wireName),
      };
      this.entriesByWireName.set(wireName, entry);
      this.entriesInOrder.push(entry);
    }
  }

  get size(): number {
    return this.entriesInOrder.length;
  }

  get toolPolicy(): ToolPolicy | undefined {
    return this.policy;
  }

  get isCleared(): boolean {
    return this.cleared;
  }

  private isToolAuthorized(tool: RegisteredTool): boolean {
    if (this.cleared) return false;
    if (this.authorizationCheck !== undefined && !this.authorizationCheck()) return false;
    if (this.toolGroups.enabled !== true) return false;
    if (this.toolGroups.groups[tool.group] !== true) return false;
    if (!callerHasToolsGrant(this.callerGrants, this.callerId)) return false;
    if (!grantsAllowTool(this.grants, tool, this.callerId)) return false;
    if (!policyAllowsTool(this.policy, tool)) return false;
    if (!requirementsAllowTool(this.requirements, tool)) return false;
    if (!capabilityAllowsTool(this.capabilities, tool)) return false;
    if (!providerPolicyAllowsTool(this.providerToolPolicy, tool, this.disabledTools)) return false;
    return true;
  }

  private authorizationActive(): boolean {
    return !this.cleared && (this.authorizationCheck === undefined || this.authorizationCheck());
  }

  entries(): TaskToolkitEntry[] {
    if (!this.authorizationActive()) return [];
    return [...this.entriesInOrder];
  }

  definitions(): ToolDefinition[] {
    if (!this.authorizationActive()) return [];
    return this.entriesInOrder.map((entry) => entry.definition);
  }

  entryFor(wireName: string): TaskToolkitEntry | null {
    if (!this.authorizationActive()) return null;
    return this.entriesByWireName.get(wireName) ?? null;
  }

  resolve(wireName: string): RegisteredTool | null {
    return this.entryFor(wireName)?.tool ?? null;
  }

  has(wireName: string): boolean {
    return this.entryFor(wireName) !== null;
  }

  clear(): void {
    this.cleared = true;
    this.entriesByWireName.clear();
    this.entriesInOrder.length = 0;
  }

  dispose(): void {
    this.clear();
  }

  private reportFailure(toolName: string, error: unknown, errorCode: ToolErrorCode): void {
    if (!this.onError) return;
    this.onError({
      taskId: this.taskId,
      callerId: this.callerId,
      toolName,
      errorCode,
      error,
    });
  }

  private makeProgressReporter(): ToolProgressReporter {
    const base = this.progressReporter;
    return (update: ToolProgressUpdate): void => {
      const normalized = normalizeToolProgress(update);
      if (!normalized || !base || this.cleared) return;
      base(normalized);
    };
  }

  private resolveCall(call: ToolCall, callId: string): ResolvedToolCall {
    if (this.cleared) {
      return {
        ok: false,
        result: createToolErrorResult(
          callId,
          'tool_unavailable',
          'Tool toolkit is no longer active',
        ),
      };
    }
    if (
      !call ||
      typeof call !== 'object' ||
      typeof call.name !== 'string' ||
      call.name.length === 0 ||
      call.name.length > LLM_TOOL_NAME_MAX_LENGTH
    ) {
      return {
        ok: false,
        result: createToolErrorResult(callId, 'invalid_request', 'Malformed tool call'),
      };
    }
    const entry = this.entriesByWireName.get(call.name);
    if (!entry) {
      if (this.isRegisteredToolAlias(call.name)) {
        return {
          ok: false,
          result: createToolErrorResult(
            callId,
            'unauthorized',
            'Tool is not granted for this task or caller',
          ),
        };
      }
      return { ok: false, result: createToolErrorResult(callId, 'not_found', 'Unknown tool') };
    }
    const tool = entry.tool;
    if (this.registry.get(tool.group, tool.name) !== tool) {
      return {
        ok: false,
        result: createToolErrorResult(callId, 'tool_unavailable', 'Tool is no longer registered'),
      };
    }
    if (!this.isToolAuthorized(tool)) {
      return {
        ok: false,
        result: createToolErrorResult(
          callId,
          'unauthorized',
          'Tool is not granted for this task or caller',
        ),
      };
    }
    const validation = tool.validateArguments(call.arguments);
    if (!validation.valid) {
      return {
        ok: false,
        result: createToolErrorResult(
          callId,
          'invalid_request',
          validation.message ?? 'Invalid tool arguments',
        ),
      };
    }
    return { ok: true, entry };
  }

  private isRegisteredToolAlias(wireName: string): boolean {
    for (const tool of this.registry.list()) {
      if (baseWireAlias(tool) === wireName) return true;
    }
    return false;
  }

  private buildContext(signal: AbortSignal, callId: string): ToolExecutionContext {
    return {
      taskId: this.taskId,
      callId,
      callerId: this.callerId,
      workspaceId: this.workspaceId,
      signal,
      progress: this.makeProgressReporter(),
    };
  }

  private normalizeOutput(callId: string, toolName: string, output: unknown): ToolResult {
    if (!isRecord(output) || typeof output.content !== 'string') {
      this.reportFailure(toolName, new Error('Tool returned an invalid result'), 'internal');
      return createToolErrorResult(callId, 'internal', 'Tool execution failed');
    }
    let image: ToolResultImage | undefined;
    if (output.image !== undefined) {
      const normalized = normalizeImage(output.image);
      if (!normalized) {
        return createToolErrorResult(callId, 'too_large', 'Tool image result exceeds its bound');
      }
      image = normalized;
    }
    const isError = output.isError === true;
    let errorCode: ToolErrorCode | undefined;
    if (isError) {
      errorCode =
        typeof output.errorCode === 'string' && isToolErrorCode(output.errorCode)
          ? output.errorCode
          : 'internal';
    }
    const truncation = truncateToolText(output.content, this.resultCapBytes);
    const boundedCallId =
      callId.length >= 1 && callId.length <= LLM_ID_MAX_LENGTH ? callId : 'unknown';
    return {
      callId: boundedCallId,
      content: truncation.content,
      isError,
      ...(truncation.truncated ? { truncated: true } : {}),
      ...(image !== undefined ? { image } : {}),
      ...(errorCode !== undefined ? { errorCode } : {}),
    };
  }

  async execute(call: ToolCall, options: ToolCallExecutionOptions = {}): Promise<ToolResult> {
    const callId = typeof call?.id === 'string' ? call.id : 'unknown';
    const resolved = this.resolveCall(call, callId);
    if (!resolved.ok) return resolved.result;
    const { entry } = resolved;
    const tool = entry.tool;
    const requestedTimeout =
      options.timeoutMs === undefined
        ? this.toolTimeoutMs
        : Math.min(options.timeoutMs, this.toolTimeoutMs);
    const executionSignal = createExecutionSignal(
      [this.baseSignal, options.signal],
      requestedTimeout,
    );
    try {
      if (executionSignal.signal.aborted) {
        return abortedToolResult(callId, executionSignal.timedOut());
      }
      const handlerPromise = Promise.resolve().then(() =>
        tool.execute(call.arguments, this.buildContext(executionSignal.signal, callId)),
      );
      const outcome = await raceWithAbort(handlerPromise, executionSignal.signal, (error) => {
        this.reportFailure(tool.name, error, toToolErrorCode(error));
      });
      if (outcome.aborted) return abortedToolResult(callId, executionSignal.timedOut());
      return this.normalizeOutput(callId, tool.name, outcome.value);
    } catch (error) {
      const code = toToolErrorCode(error);
      this.reportFailure(tool.name, error, code);
      if (error instanceof ToolRegistryError) {
        return createToolErrorResult(callId, code, error.message);
      }
      return createToolErrorResult(callId, code, 'Tool execution failed');
    } finally {
      executionSignal.cleanup();
    }
  }
}

export function createTaskToolkit(options: TaskToolkitOptions): TaskToolkit {
  return new TaskToolkit(options);
}
