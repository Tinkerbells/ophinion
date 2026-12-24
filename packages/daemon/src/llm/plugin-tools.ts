// In-process plugin tool registration and authorization seam. The plugin host is a
// separate change; this module registers plugin-owned tools into the canonical
// ToolRegistry and enforces plugin id, explicit task grants and caller/task ownership.
// Default deny: without a matching task grant and matching ownership, no tool runs.

import {
  LLM_ID_MAX_LENGTH,
  LLM_TOOL_LIST_MAX_COUNT,
  type JsonSchema,
  type ToolCategory,
  type ToolGrants,
} from '@ophinion/protocol/llm';
import {
  ToolRegistryError,
  checkPluginToolGrant,
  type PluginGrantDenialReason,
  type ToolHandler,
  type ToolOwner,
  type ToolRegistration,
  type ToolRegistry,
} from './tools.js';

export const DEFAULT_MAX_PLUGINS = 64;
export const DEFAULT_MAX_TOOLS_PER_PLUGIN = 64;
const PLUGIN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;

export interface PluginToolSpec {
  name: string;
  title?: string;
  description: string;
  scope: string;
  category: ToolCategory;
  /** Plugin tools always use the plugin grant kind. */
  requiredGrant?: 'plugin';
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
  execute: ToolHandler;
}

export interface PluginRegistrationOptions {
  /** Optional caller allowlist; omitted allows any caller with an explicit task grant. */
  allowedCallers?: readonly string[];
}

export interface PluginToolRegistration {
  readonly pluginId: string;
  readonly toolNames: readonly string[];
  readonly allowedCallers: readonly string[] | undefined;
  unregister(): boolean;
}

export interface PluginToolRegistrarOptions {
  maxPlugins?: number;
  maxToolsPerPlugin?: number;
}

export interface PluginToolOwnership {
  taskId: string;
  callerId: string;
}

export interface PluginToolAuthorizationInput {
  pluginId: string;
  toolName: string;
  grants: ToolGrants;
  /** Task/caller scope the grant was resolved for. */
  owner: PluginToolOwnership;
  /** Execution context presented to the plugin seam. */
  context: PluginToolOwnership;
}

export type PluginToolDenialReason =
  | PluginGrantDenialReason
  | 'unknown_plugin'
  | 'unknown_tool'
  | 'ownership_mismatch'
  | 'caller_not_allowed';

export type PluginToolAuthorization =
  { allowed: true } | { allowed: false; reason: PluginToolDenialReason };

interface PluginRecord {
  readonly pluginId: string;
  readonly toolNames: readonly string[];
  readonly allowedCallers: readonly string[] | undefined;
  readonly owner: ToolOwner;
}

function validPluginId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= LLM_ID_MAX_LENGTH &&
    PLUGIN_ID_PATTERN.test(value)
  );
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
    if (
      typeof callerId !== 'string' ||
      callerId.length < 1 ||
      callerId.length > LLM_ID_MAX_LENGTH
    ) {
      throw new ToolRegistryError('invalid_request', 'allowedCallers contains an invalid caller');
    }
    if (!seen.has(callerId)) {
      seen.add(callerId);
      result.push(callerId);
    }
  }
  return result;
}

function validatePluginRegistration(
  pluginId: string,
  tools: readonly PluginToolSpec[],
  maxToolsPerPlugin: number,
): string[] {
  if (!Array.isArray(tools) || tools.length > maxToolsPerPlugin) {
    throw new ToolRegistryError('too_large', 'Plugin tool registration exceeds its bound');
  }
  const seenNames = new Set<string>();
  for (const spec of tools) {
    if (!spec || typeof spec !== 'object' || typeof spec.name !== 'string') {
      throw new ToolRegistryError('invalid_request', 'Plugin tool specification is invalid');
    }
    if (seenNames.has(spec.name)) {
      throw new ToolRegistryError(
        'conflict',
        `Plugin "${pluginId}" registers tool "${spec.name}" more than once`,
      );
    }
    if (spec.requiredGrant !== undefined && spec.requiredGrant !== 'plugin') {
      throw new ToolRegistryError('invalid_request', 'Plugin tools must use the plugin grant');
    }
    seenNames.add(spec.name);
  }
  return [...seenNames];
}

function toPluginRegistration(
  spec: PluginToolSpec,
  owner: ToolOwner,
  allowedCallers: readonly string[] | undefined,
): ToolRegistration {
  return {
    owner,
    name: spec.name,
    ...(spec.title !== undefined ? { title: spec.title } : {}),
    description: spec.description,
    group: 'plugin',
    scope: spec.scope,
    category: spec.category,
    requiredGrant: 'plugin',
    inputSchema: spec.inputSchema,
    ...(spec.outputSchema !== undefined ? { outputSchema: spec.outputSchema } : {}),
    ...(allowedCallers !== undefined ? { allowedCallers } : {}),
    execute: spec.execute,
  };
}

export class PluginToolRegistrar {
  private readonly registry: ToolRegistry;
  private readonly maxPlugins: number;
  private readonly maxToolsPerPlugin: number;
  private readonly records = new Map<string, PluginRecord>();

  constructor(registry: ToolRegistry, options: PluginToolRegistrarOptions = {}) {
    const maxPlugins = options.maxPlugins ?? DEFAULT_MAX_PLUGINS;
    if (!Number.isSafeInteger(maxPlugins) || maxPlugins < 1 || maxPlugins > 1_000) {
      throw new RangeError('maxPlugins must be a positive bounded integer');
    }
    const maxToolsPerPlugin = options.maxToolsPerPlugin ?? DEFAULT_MAX_TOOLS_PER_PLUGIN;
    if (
      !Number.isSafeInteger(maxToolsPerPlugin) ||
      maxToolsPerPlugin < 1 ||
      maxToolsPerPlugin > 1_000
    ) {
      throw new RangeError('maxToolsPerPlugin must be a positive bounded integer');
    }
    this.registry = registry;
    this.maxPlugins = maxPlugins;
    this.maxToolsPerPlugin = maxToolsPerPlugin;
  }

  get pluginCount(): number {
    return this.records.size;
  }

  register(
    pluginId: string,
    tools: readonly PluginToolSpec[],
    options: PluginRegistrationOptions = {},
  ): PluginToolRegistration {
    if (!validPluginId(pluginId)) {
      throw new ToolRegistryError('invalid_request', 'Plugin id is invalid');
    }
    if (this.records.has(pluginId)) {
      throw new ToolRegistryError('conflict', `Plugin "${pluginId}" is already registered`);
    }
    if (this.records.size >= this.maxPlugins) {
      throw new ToolRegistryError('too_large', 'Plugin registration capacity reached');
    }
    const toolNames = validatePluginRegistration(pluginId, tools, this.maxToolsPerPlugin);
    const allowedCallers = normalizeAllowedCallers(options.allowedCallers);
    const owner: ToolOwner = { kind: 'plugin', pluginId };
    const registeredNames: string[] = [];
    try {
      for (const spec of tools) {
        this.registry.register(toPluginRegistration(spec, owner, allowedCallers));
        registeredNames.push(spec.name);
      }
    } catch (error) {
      for (const name of registeredNames) {
        this.registry.unregister(owner, 'plugin', name);
      }
      throw error;
    }

    const record: PluginRecord = {
      pluginId,
      toolNames,
      allowedCallers,
      owner,
    };
    this.records.set(pluginId, record);
    const unregister = (): boolean => this.unregisterRecord(record);
    return {
      pluginId,
      toolNames: [...record.toolNames],
      allowedCallers: record.allowedCallers,
      unregister,
    };
  }

  private unregisterRecord(record: PluginRecord): boolean {
    if (this.records.get(record.pluginId) !== record) return false;
    for (const name of record.toolNames) {
      this.registry.unregister(record.owner, 'plugin', name);
    }
    this.records.delete(record.pluginId);
    return true;
  }

  unregister(pluginId: string): boolean {
    const record = this.records.get(pluginId);
    if (!record) return false;
    return this.unregisterRecord(record);
  }

  pluginIds(): string[] {
    return [...this.records.keys()];
  }

  toolNames(pluginId: string): readonly string[] | null {
    const record = this.records.get(pluginId);
    return record ? [...record.toolNames] : null;
  }

  authorize(input: PluginToolAuthorizationInput): PluginToolAuthorization {
    const record = this.records.get(input.pluginId);
    if (!record) return { allowed: false, reason: 'unknown_plugin' };
    if (!record.toolNames.includes(input.toolName)) {
      return { allowed: false, reason: 'unknown_tool' };
    }
    if (
      input.owner.taskId !== input.context.taskId ||
      input.owner.callerId !== input.context.callerId
    ) {
      return { allowed: false, reason: 'ownership_mismatch' };
    }
    if (record.allowedCallers !== undefined) {
      if (!record.allowedCallers.includes(input.owner.callerId)) {
        return { allowed: false, reason: 'caller_not_allowed' };
      }
    }
    const grant = checkPluginToolGrant(input.grants, input.pluginId, input.toolName);
    if (!grant.allowed) return { allowed: false, reason: grant.reason };
    return { allowed: true };
  }

  assertAuthorized(input: PluginToolAuthorizationInput): void {
    const result = this.authorize(input);
    if (!result.allowed) {
      throw new ToolRegistryError(
        'unauthorized',
        `Plugin tool is not authorized for this task and caller (${result.reason})`,
      );
    }
  }
}

export function createPluginToolRegistrar(
  registry: ToolRegistry,
  options: PluginToolRegistrarOptions = {},
): PluginToolRegistrar {
  return new PluginToolRegistrar(registry, options);
}
