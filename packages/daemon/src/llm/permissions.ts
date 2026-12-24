// ToolPolicy permission engine: preapproval matching, ask/deny unmatched handling, bounded
// pending requests, awaiting_permission pause/resume, timeouts, cancellation and restart safety.

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  HARNESS_PERMISSION_TIERS,
  LLM_ID_MAX_LENGTH,
  LLM_PERMISSION_MESSAGE_MAX_LENGTH,
  LLM_PERMISSION_PREVIEW_MAX_LENGTH,
  LLM_TOOL_DENY_MESSAGE_MAX_LENGTH,
  LLM_TOOL_LIST_MAX_COUNT,
  LLM_TOOL_NAME_MAX_LENGTH,
  LLM_TOOL_PREAPPROVED_MAX_COUNT,
  PERMISSION_ACTIONS,
  type PermissionAction,
  type PermissionRequest,
  type PermissionResolution,
  type PermissionResponse,
  type ToolCategory,
  type ToolPolicy,
  type ToolRef,
  type ToolSourceRef,
} from '@ophinion/protocol/llm';

export type PermissionSource = ToolSourceRef['kind'];
export type PermissionScope = 'once' | 'task' | 'route';

export type PermissionDenyReason =
  'policy' | 'user' | 'unattended' | 'permission_timeout' | 'deadline' | 'cancelled' | 'limit';

export interface PermissionAllow {
  decision: 'allow';
  message?: string;
  scope: PermissionScope;
  via: 'preapproved' | 'task_preapproval' | 'route_preapproval' | 'user';
}

export interface PermissionDeny {
  decision: 'deny';
  message: string;
  reason: PermissionDenyReason;
  scope?: PermissionScope;
}

export type PermissionDecision = PermissionAllow | PermissionDeny;

export interface PermissionContext {
  taskId: string;
  callerId?: string | undefined;
  routeKey?: string | undefined;
  source: ToolSourceRef;
  tool: ToolRef;
  wireName?: string | undefined;
  category?: ToolCategory | undefined;
  arguments?: unknown;
  policy: ToolPolicy;
  /** Task wall-clock deadline in epoch milliseconds. */
  deadlineAtMs?: number | undefined;
  /** Unattended tasks treat unmatched `ask` as `deny`. */
  unattended?: boolean | undefined;
  signal?: AbortSignal | undefined;
}

export interface PermissionLogEntry {
  event:
    | 'permission_requested'
    | 'permission_allowed'
    | 'permission_denied'
    | 'permission_timeout'
    | 'permission_cancelled'
    | 'permission_interrupted';
  requestId?: string;
  taskId?: string;
  tool?: string;
  source?: PermissionSource;
  category?: ToolCategory;
  decision?: PermissionAction;
  reason?: PermissionDenyReason;
  durationMs?: number;
  at: string;
}

export type PermissionEvent =
  | { kind: 'request_created'; request: PermissionRequest; pendingCount: number }
  | {
      kind: 'request_resolved';
      request: PermissionRequest;
      resolution: PermissionResolution;
      decision: PermissionDecision;
      pendingCount: number;
    }
  | { kind: 'task_state'; taskId: string; state: 'awaiting_permission' | 'running' }
  | { kind: 'request_interrupted'; request: PermissionRequest }
  | { kind: 'log'; entry: PermissionLogEntry };

export interface PersistedPermissionState {
  version: 1;
  pending: PermissionRequest[];
  routePreapprovals: Record<string, ToolRef[]>;
  updatedAt?: string;
}

export interface PermissionPersistencePort {
  load(): Promise<PersistedPermissionState | undefined>;
  save(state: PersistedPermissionState): Promise<void>;
}

export interface PermissionTimers {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface PermissionEngineOptions {
  dataDir?: string | undefined;
  store?: PermissionPersistencePort | undefined;
  clock?: (() => number) | undefined;
  timers?: PermissionTimers | undefined;
  idFactory?: (() => string) | undefined;
  permissionTimeoutMs?: number | undefined;
  maxPendingGlobal?: number | undefined;
  maxPendingPerTask?: number | undefined;
  maxConcurrentPerTask?: number | undefined;
  maxRoutePreapprovals?: number | undefined;
  onEvent?: ((event: PermissionEvent) => void) | undefined;
  onError?: ((error: unknown) => void) | undefined;
}

export interface PermissionRespondFailure {
  ok: false;
  code: 'not_found' | 'unauthorized' | 'invalid_request';
  message: string;
}

export type PermissionRespondResult =
  | {
      ok: true;
      resolution: PermissionResolution;
      decision: PermissionAction;
      scope: PermissionScope;
      message?: string;
    }
  | PermissionRespondFailure;

const DEFAULT_PERMISSION_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_PENDING_GLOBAL = 256;
const DEFAULT_MAX_PENDING_PER_TASK = 4;
const HARD_MAX_CONCURRENT_PER_TASK = 4;
const DEFAULT_MAX_ROUTE_PREAPPROVALS = 256;
const MAX_PREVIEW_DEPTH = 8;
const MAX_PREVIEW_KEYS = 64;
const MAX_PREVIEW_STRING = 512;
const SENSITIVE_KEY_PARTS = [
  'password',
  'passwd',
  'secret',
  'token',
  'apikey',
  'authorization',
  'cookie',
  'credential',
  'privatekey',
  'accesskey',
  'sessionid',
  'signature',
];
const TOOL_SOURCE_KINDS = new Set<PermissionSource>([
  'builtin-web',
  'core',
  'plugin',
  'mcp',
  'harness',
]);
const SCOPE_SET = new Set<PermissionScope>(['once', 'task', 'route']);
const DECISION_SET = new Set<PermissionAction>(PERMISSION_ACTIONS);
const DEFAULT_DENY_MESSAGE = 'Tool call denied by policy';

interface PendingEntry {
  request: PermissionRequest;
  resolve: (decision: PermissionDecision) => void;
  timer: unknown;
  timerActive: boolean;
  createdAtMs: number;
  expiryReason: 'permission_timeout' | 'deadline';
  routeKey?: string;
  abortCleanup?: () => void;
}

const defaultTimers: PermissionTimers = {
  setTimeout(callback, delayMs) {
    const handle = setTimeout(callback, delayMs);
    if (typeof handle === 'object' && handle !== null && 'unref' in handle) {
      (handle as { unref?: () => void }).unref?.();
    }
    return handle;
  },
  clearTimeout(handle) {
    clearTimeout(handle as NodeJS.Timeout);
  },
};

export function toolRefKey(ref: ToolRef): string {
  return ref.kind === 'mcp' ? `mcp:${ref.server}\u0000${ref.tool}` : `tool:${ref.name}`;
}

export function isValidToolRef(value: unknown): value is ToolRef {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  // Narrow the opaque value once before reading the discriminated fields.
  const record = value as Record<string, unknown>;
  if (record.kind === 'tool') {
    const name = record.name;
    return (
      typeof name === 'string' && name.trim().length > 0 && name.length <= LLM_TOOL_NAME_MAX_LENGTH
    );
  }
  if (record.kind === 'mcp') {
    const server = record.server;
    const tool = record.tool;
    return (
      typeof server === 'string' &&
      server.trim().length > 0 &&
      server.length <= LLM_ID_MAX_LENGTH &&
      typeof tool === 'string' &&
      tool.trim().length > 0 &&
      tool.length <= LLM_TOOL_NAME_MAX_LENGTH
    );
  }
  return false;
}

function isValidStringList(value: unknown, maxItems: number, maxLength: number): boolean {
  if (!Array.isArray(value)) return false;
  if (value.length > maxItems) return false;
  return value.every(
    (item) => typeof item === 'string' && item.trim().length > 0 && item.length <= maxLength,
  );
}

function isValidMcpToolEntry(entry: unknown): boolean {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return false;
  const entryRecord = entry as Record<string, unknown>;
  const server = entryRecord.server;
  const tool = entryRecord.tool;
  if (typeof server !== 'string' || typeof tool !== 'string') return false;
  if (server.length === 0 || server.length > LLM_ID_MAX_LENGTH) return false;
  return tool.length > 0 && tool.length <= LLM_TOOL_NAME_MAX_LENGTH;
}

function isValidMcpTools(value: unknown): boolean {
  if (!Array.isArray(value) || value.length > LLM_TOOL_LIST_MAX_COUNT) return false;
  return value.every((entry) => isValidMcpToolEntry(entry));
}

function isValidHarnessTierValue(value: unknown): boolean {
  if (value === undefined) return true;
  if (typeof value !== 'string') return false;
  return (HARNESS_PERMISSION_TIERS as readonly string[]).includes(value);
}

function isValidOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === 'boolean';
}

function isValidPreapprovedList(value: unknown): boolean {
  if (!Array.isArray(value) || value.length > LLM_TOOL_PREAPPROVED_MAX_COUNT) return false;
  return value.every((ref) => isValidToolRef(ref));
}

function isValidDenyMessage(value: unknown): boolean {
  if (value === undefined) return true;
  if (typeof value !== 'string') return false;
  return value.length <= LLM_TOOL_DENY_MESSAGE_MAX_LENGTH;
}

function isValidOptionalStringList(value: unknown, maxLength: number): boolean {
  if (value === undefined) return true;
  return isValidStringList(value, LLM_TOOL_LIST_MAX_COUNT, maxLength);
}

function isValidCoreToolsField(value: unknown): boolean {
  if (value === undefined || typeof value === 'boolean') return true;
  return isValidStringList(value, LLM_TOOL_LIST_MAX_COUNT, LLM_TOOL_NAME_MAX_LENGTH);
}

/** Structural validity of a ToolPolicy before it is accepted into route validation or execution. */
export function isValidToolPolicyShape(policy: unknown): policy is ToolPolicy {
  if (typeof policy !== 'object' || policy === null || Array.isArray(policy)) return false;
  const value = policy as Record<string, unknown>;
  if (value.unmatched !== 'ask' && value.unmatched !== 'deny') return false;
  if (!isValidPreapprovedList(value.preapproved)) return false;
  if (!isValidDenyMessage(value.denyMessage)) return false;
  if (!isValidOptionalBoolean(value.web) || !isValidOptionalBoolean(value.network)) return false;
  if (!isValidOptionalStringList(value.mcpServers, LLM_ID_MAX_LENGTH)) return false;
  if (value.mcpTools !== undefined && !isValidMcpTools(value.mcpTools)) return false;
  if (!isValidCoreToolsField(value.coreTools)) return false;
  if (!isValidOptionalStringList(value.pluginTools, LLM_ID_MAX_LENGTH)) return false;
  return isValidHarnessTierValue(value.harnessTier);
}

function toolLabel(ref: ToolRef): string {
  return ref.kind === 'mcp' ? `mcp:${ref.server}/${ref.tool}` : ref.name;
}

function truncateText(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : value.slice(0, maxLength);
}

function normalizedMessage(value: string | undefined, fallback: string): string {
  const trimmed = value?.trim();
  const message = trimmed !== undefined && trimmed.length > 0 ? trimmed : fallback;
  return truncateText(message, LLM_PERMISSION_MESSAGE_MAX_LENGTH);
}

/** Non-blank policy denial message: configured message when non-blank, otherwise a default. */
export function denyMessageFor(policy: ToolPolicy, ref: ToolRef): string {
  const fallback = `${DEFAULT_DENY_MESSAGE}: ${toolLabel(ref)}`;
  const configured = policy.denyMessage?.trim();
  const message = configured !== undefined && configured.length > 0 ? configured : fallback;
  return truncateText(message, LLM_TOOL_DENY_MESSAGE_MAX_LENGTH);
}

export function policyPreapproves(policy: ToolPolicy, ref: ToolRef): boolean {
  if (!Array.isArray(policy.preapproved)) return false;
  const key = toolRefKey(ref);
  return policy.preapproved.some((entry) => isValidToolRef(entry) && toolRefKey(entry) === key);
}

function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  return SENSITIVE_KEY_PARTS.some((part) => normalized.includes(part));
}

function sanitizeArrayValue(
  value: unknown[],
  depth: number,
  seen: WeakSet<object>,
  state: { truncated: boolean },
): unknown[] {
  if (value.length > MAX_PREVIEW_KEYS) state.truncated = true;
  return value
    .slice(0, MAX_PREVIEW_KEYS)
    .map((item) => sanitizeValue(item, depth + 1, seen, state));
}

function sanitizeObjectValue(
  value: object,
  depth: number,
  seen: WeakSet<object>,
  state: { truncated: boolean },
): Record<string, unknown> {
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > MAX_PREVIEW_KEYS) state.truncated = true;
  const result: Record<string, unknown> = {};
  for (const [key, item] of entries.slice(0, MAX_PREVIEW_KEYS)) {
    result[key] = isSensitiveKey(key) ? '[redacted]' : sanitizeValue(item, depth + 1, seen, state);
  }
  return result;
}

function sanitizeValue(
  value: unknown,
  depth: number,
  seen: WeakSet<object>,
  state: { truncated: boolean },
): unknown {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    if (value.length <= MAX_PREVIEW_STRING) return value;
    state.truncated = true;
    return `${value.slice(0, MAX_PREVIEW_STRING)}[truncated]`;
  }
  if (typeof value !== 'object') {
    state.truncated = true;
    return String(value);
  }
  if (depth >= MAX_PREVIEW_DEPTH) {
    state.truncated = true;
    return '[truncated]';
  }
  if (seen.has(value)) {
    state.truncated = true;
    return '[circular]';
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) return sanitizeArrayValue(value, depth, seen, state);
    return sanitizeObjectValue(value, depth, seen, state);
  } finally {
    seen.delete(value);
  }
}

/**
 * Produces a bounded JSON preview with sensitive keys redacted. Never exposes configured secret
 * values; the caller is responsible for not placing secret values in non-sensitive argument keys.
 */
export function sanitizeArgumentsPreview(
  argumentsValue: unknown,
  maxLength = LLM_PERMISSION_PREVIEW_MAX_LENGTH,
): { preview: string; truncated: boolean } {
  if (argumentsValue === undefined) return { preview: '', truncated: false };
  const state = { truncated: false };
  let sanitized: unknown;
  try {
    sanitized = sanitizeValue(argumentsValue, 0, new WeakSet<object>(), state);
  } catch (error) {
    throw new Error(`Failed to sanitize permission arguments: ${String(error)}`, { cause: error });
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(sanitized ?? null);
  } catch (error) {
    throw new Error(`Failed to serialize permission arguments: ${String(error)}`, { cause: error });
  }
  const bounded = serialized.length > maxLength;
  if (bounded) state.truncated = true;
  return {
    preview: truncateText(serialized, maxLength),
    truncated: state.truncated,
  };
}

function validateRequestRecord(value: unknown): PermissionRequest | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const id = typeof record.id === 'string' ? record.id : undefined;
  const taskId = typeof record.taskId === 'string' ? record.taskId : undefined;
  const createdAt = typeof record.createdAt === 'string' ? record.createdAt : undefined;
  const expiresAt = typeof record.expiresAt === 'string' ? record.expiresAt : undefined;
  const source = record.source;
  if (
    id === undefined ||
    id.length === 0 ||
    id.length > LLM_ID_MAX_LENGTH ||
    taskId === undefined ||
    taskId.length === 0 ||
    taskId.length > LLM_ID_MAX_LENGTH ||
    createdAt === undefined ||
    expiresAt === undefined ||
    typeof source !== 'string' ||
    !TOOL_SOURCE_KINDS.has(source as PermissionSource) ||
    !isValidToolRef(record.tool)
  ) {
    return undefined;
  }
  if (
    !Array.isArray(record.actions) ||
    record.actions.length === 0 ||
    !record.actions.every(
      (action) => typeof action === 'string' && DECISION_SET.has(action as PermissionAction),
    )
  ) {
    return undefined;
  }
  const request: PermissionRequest = {
    id,
    taskId,
    source: source as PermissionSource,
    tool: record.tool,
    actions: record.actions as PermissionAction[],
    createdAt,
    expiresAt,
  };
  if (typeof record.callerId === 'string' && record.callerId.length <= 128) {
    request.callerId = record.callerId;
  }
  if (typeof record.wireName === 'string' && record.wireName.length <= LLM_TOOL_NAME_MAX_LENGTH) {
    request.wireName = record.wireName;
  }
  if (typeof record.category === 'string') request.category = record.category as ToolCategory;
  if (typeof record.argumentsPreview === 'string') {
    request.argumentsPreview = truncateText(
      record.argumentsPreview,
      LLM_PERMISSION_PREVIEW_MAX_LENGTH,
    );
  }
  if (typeof record.argumentsTruncated === 'boolean') {
    request.argumentsTruncated = record.argumentsTruncated;
  }
  return request;
}

function createFilePermissionStore(options: PermissionEngineOptions): PermissionPersistencePort {
  let writeCounter = 0;
  const filePath = join(String(options.dataDir), 'llm', 'permissions.json');
  const report = (error: unknown): void => {
    if (options.onError) options.onError(error);
  };
  return {
    async load() {
      try {
        const content = await readFile(filePath, 'utf8');
        return JSON.parse(content) as PersistedPermissionState;
      } catch (error) {
        if (
          typeof error === 'object' &&
          error !== null &&
          (error as { code?: unknown }).code === 'ENOENT'
        ) {
          return undefined;
        }
        throw error;
      }
    },
    async save(state) {
      const directory = dirname(filePath);
      const tempPath = `${filePath}.${process.pid}-${writeCounter++}.tmp`;
      await mkdir(directory, { recursive: true, mode: 0o700 });
      try {
        await writeFile(tempPath, `${JSON.stringify(state, null, 2)}\n`, {
          encoding: 'utf8',
          mode: 0o600,
        });
        await rename(tempPath, filePath);
      } catch (error) {
        try {
          await unlink(tempPath);
        } catch (cleanupError) {
          if (!(
            typeof cleanupError === 'object' &&
            cleanupError !== null &&
            (cleanupError as { code?: unknown }).code === 'ENOENT'
          )) {
            report(cleanupError);
          }
        }
        throw error;
      }
    },
  };
}

export class PermissionEngine {
  private readonly store: PermissionPersistencePort | undefined;
  private readonly clock: () => number;
  private readonly timers: PermissionTimers;
  private readonly idFactory: () => string;
  private readonly permissionTimeoutMs: number;
  private readonly maxPendingGlobal: number;
  private readonly maxPendingPerTask: number;
  private readonly maxConcurrentPerTask: number;
  private readonly maxRoutePreapprovals: number;
  private readonly reportError: (error: unknown) => void;
  private readonly pending = new Map<string, PendingEntry>();
  private readonly pendingByTask = new Map<string, Set<string>>();
  private readonly taskPreapprovals = new Map<string, Set<string>>();
  private readonly routePreapprovals = new Map<string, Map<string, ToolRef>>();
  private readonly listeners = new Set<(event: PermissionEvent) => void>();
  private persistChain: Promise<void> = Promise.resolve();

  constructor(options: PermissionEngineOptions = {}) {
    this.clock = options.clock ?? Date.now;
    this.timers = options.timers ?? defaultTimers;
    this.idFactory = options.idFactory ?? randomUUID;
    this.permissionTimeoutMs = Math.max(
      1,
      options.permissionTimeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS,
    );
    this.maxPendingGlobal = Math.max(
      1,
      Math.min(options.maxPendingGlobal ?? DEFAULT_MAX_PENDING_GLOBAL, DEFAULT_MAX_PENDING_GLOBAL),
    );
    this.maxPendingPerTask = Math.max(
      1,
      Math.min(
        options.maxPendingPerTask ?? DEFAULT_MAX_PENDING_PER_TASK,
        DEFAULT_MAX_PENDING_PER_TASK,
      ),
    );
    this.maxConcurrentPerTask = Math.max(
      1,
      Math.min(
        options.maxConcurrentPerTask ?? 1,
        Math.min(this.maxPendingPerTask, HARD_MAX_CONCURRENT_PER_TASK),
      ),
    );
    this.maxRoutePreapprovals = Math.max(
      1,
      options.maxRoutePreapprovals ?? DEFAULT_MAX_ROUTE_PREAPPROVALS,
    );
    this.reportError =
      options.onError ??
      ((error) => {
        process.stderr.write(`[ophinion/daemon] permission engine failure: ${String(error)}\n`);
      });
    if (options.onEvent !== undefined) this.listeners.add(options.onEvent);
    if (options.store !== undefined) this.store = options.store;
    else if (options.dataDir !== undefined) this.store = createFilePermissionStore(options);
    else this.store = undefined;
  }

  subscribe(listener: (event: PermissionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  pendingCount(): number {
    return this.pending.size;
  }

  taskPendingCount(taskId: string): number {
    return this.pendingByTask.get(taskId)?.size ?? 0;
  }

  listPending(): PermissionRequest[] {
    return [...this.pending.values()].map((entry) => cloneRequest(entry.request));
  }

  getPending(requestId: string): PermissionRequest | undefined {
    const entry = this.pending.get(requestId);
    return entry === undefined ? undefined : cloneRequest(entry.request);
  }

  isAwaiting(taskId: string): boolean {
    return this.taskPendingCount(taskId) > 0;
  }

  /** Checks preapproval state without creating a pending request. */
  isPreapproved(context: {
    taskId: string;
    routeKey?: string | undefined;
    tool: ToolRef;
    policy: ToolPolicy;
  }): boolean {
    const key = toolRefKey(context.tool);
    if (policyPreapproves(context.policy, context.tool)) return true;
    if (this.taskPreapprovals.get(context.taskId)?.has(key)) return true;
    if (context.routeKey !== undefined) {
      return this.routePreapprovals.get(context.routeKey)?.has(key) ?? false;
    }
    return false;
  }

  /**
   * Applies policy and, for unmatched `ask`, pauses in a pending request until the user answers,
   * the permission timeout or task deadline expires, or the task is cancelled.
   */
  async authorize(context: PermissionContext): Promise<PermissionDecision> {
    if (!isValidToolPolicyShape(context.policy) || !isValidToolRef(context.tool)) {
      return {
        decision: 'deny',
        reason: 'policy',
        message: 'Invalid tool permission policy or tool reference',
      };
    }
    const key = toolRefKey(context.tool);
    if (context.policy.preapproved.some((entry) => toolRefKey(entry) === key)) {
      return { decision: 'allow', scope: 'once', via: 'preapproved' };
    }
    if (this.taskPreapprovals.get(context.taskId)?.has(key)) {
      return { decision: 'allow', scope: 'task', via: 'task_preapproval' };
    }
    if (context.routeKey !== undefined && this.routePreapprovals.get(context.routeKey)?.has(key)) {
      return { decision: 'allow', scope: 'route', via: 'route_preapproval' };
    }
    if (context.policy.unmatched === 'deny') {
      return {
        decision: 'deny',
        reason: 'policy',
        message: denyMessageFor(context.policy, context.tool),
      };
    }
    if (context.unattended === true) {
      const configured = context.policy.denyMessage?.trim();
      const message =
        configured !== undefined && configured.length > 0
          ? truncateText(configured, LLM_TOOL_DENY_MESSAGE_MAX_LENGTH)
          : `Unattended tasks cannot request permission for tool ${toolLabel(context.tool)}`;
      return { decision: 'deny', reason: 'unattended', message };
    }
    return this.requestPermission(context);
  }

  private nextRequestId(): string {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const candidate = this.idFactory();
      if (
        typeof candidate !== 'string' ||
        candidate.length === 0 ||
        candidate.length > LLM_ID_MAX_LENGTH
      ) {
        throw new Error('Permission request id factory returned an invalid id');
      }
      if (!this.pending.has(candidate)) return candidate;
    }
    throw new Error('Permission request id factory produced repeated ids');
  }

  private computeExpiry(
    nowMs: number,
    deadlineAtMs: number | undefined,
  ): { expiryReason: 'permission_timeout' | 'deadline'; expiresAtMs: number } {
    const timeoutAtMs = nowMs + this.permissionTimeoutMs;
    if (
      deadlineAtMs !== undefined &&
      Number.isFinite(deadlineAtMs) &&
      deadlineAtMs <= timeoutAtMs
    ) {
      return { expiryReason: 'deadline', expiresAtMs: deadlineAtMs };
    }
    return { expiryReason: 'permission_timeout', expiresAtMs: timeoutAtMs };
  }

  private buildRequest(
    context: PermissionContext,
    requestId: string,
    nowMs: number,
    expiresAtMs: number,
  ): PermissionRequest {
    const preview = sanitizeArgumentsPreview(context.arguments);
    const request: PermissionRequest = {
      id: requestId,
      taskId: context.taskId,
      source: context.source.kind,
      tool: cloneToolRef(context.tool),
      actions: ['allow', 'deny'],
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
    if (context.callerId !== undefined) request.callerId = context.callerId;
    if (context.wireName !== undefined) request.wireName = context.wireName;
    if (context.category !== undefined) request.category = context.category;
    if (preview.preview.length > 0) request.argumentsPreview = preview.preview;
    if (preview.truncated) request.argumentsTruncated = true;
    return request;
  }

  private attachAbort(
    signal: AbortSignal | undefined,
    requestId: string,
    entry: PendingEntry,
    onAbort: () => void,
  ): void {
    if (signal === undefined) return;
    if (signal.aborted) {
      queueMicrotask(onAbort);
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    entry.abortCleanup = () => {
      signal.removeEventListener('abort', onAbort);
    };
  }

  private registerPending(
    request: PermissionRequest,
    context: PermissionContext,
    nowMs: number,
    expiry: { expiryReason: 'permission_timeout' | 'deadline'; expiresAtMs: number },
    resolve: (decision: PermissionDecision) => void,
  ): void {
    const requestId = request.id;
    const entry: PendingEntry = {
      request,
      resolve,
      timer: undefined,
      timerActive: true,
      createdAtMs: nowMs,
      expiryReason: expiry.expiryReason,
      ...(context.routeKey !== undefined ? { routeKey: context.routeKey } : {}),
    };
    this.pending.set(requestId, entry);
    let taskIds = this.pendingByTask.get(context.taskId);
    if (taskIds === undefined) {
      taskIds = new Set<string>();
      this.pendingByTask.set(context.taskId, taskIds);
    }
    taskIds.add(requestId);
    const delayMs = Math.max(0, expiry.expiresAtMs - nowMs);
    entry.timer = this.timers.setTimeout(() => {
      this.timeoutRequest(requestId);
    }, delayMs);
    this.attachAbort(context.signal, requestId, entry, () => {
      this.cancelRequest(requestId, 'cancelled');
    });
    this.schedulePersist();
    this.emit({ kind: 'task_state', taskId: context.taskId, state: 'awaiting_permission' });
    this.log({
      event: 'permission_requested',
      requestId,
      taskId: context.taskId,
      tool: toolLabel(context.tool),
      source: context.source.kind,
      ...(context.category !== undefined ? { category: context.category } : {}),
      at: request.createdAt,
    });
    this.emit({
      kind: 'request_created',
      request: cloneRequest(request),
      pendingCount: this.pending.size,
    });
  }

  private requestPermission(context: PermissionContext): Promise<PermissionDecision> {
    const nowMs = this.clock();
    if (context.deadlineAtMs !== undefined && context.deadlineAtMs <= nowMs) {
      return Promise.resolve({
        decision: 'deny',
        reason: 'deadline',
        message: 'Task deadline reached before permission could be requested',
      });
    }
    if (
      this.pending.size >= this.maxPendingGlobal ||
      this.taskPendingCount(context.taskId) >= this.maxPendingPerTask ||
      this.taskPendingCount(context.taskId) >= this.maxConcurrentPerTask
    ) {
      return Promise.resolve({
        decision: 'deny',
        reason: 'limit',
        message: 'Too many pending permission requests',
      });
    }
    const requestId = this.nextRequestId();
    const expiry = this.computeExpiry(nowMs, context.deadlineAtMs);
    const request = this.buildRequest(context, requestId, nowMs, expiry.expiresAtMs);
    return new Promise<PermissionDecision>((resolve) => {
      this.registerPending(request, context, nowMs, expiry, resolve);
    });
  }

  /** Answers a pending request. A second response for the same request fails `not_found`. */
  private findRespondable(
    response: PermissionResponse,
    options: { callerId?: string | undefined },
  ): { ok: true; entry: PendingEntry } | PermissionRespondFailure {
    if (typeof response.requestId !== 'string' || response.requestId.length === 0) {
      return { ok: false, code: 'invalid_request', message: 'requestId is required' };
    }
    if (!DECISION_SET.has(response.decision)) {
      return { ok: false, code: 'invalid_request', message: 'decision must be allow or deny' };
    }
    const entry = this.pending.get(response.requestId);
    if (entry === undefined) {
      return { ok: false, code: 'not_found', message: 'Permission request is not pending' };
    }
    const requestCaller = entry.request.callerId;
    if (
      requestCaller !== undefined &&
      options.callerId !== undefined &&
      requestCaller !== options.callerId
    ) {
      return {
        ok: false,
        code: 'unauthorized',
        message: 'Permission request belongs to another caller',
      };
    }
    return { ok: true, entry };
  }

  private prepareResponse(
    response: PermissionResponse,
    scopeRaw: PermissionScope,
    entry: PendingEntry,
  ): { ok: true; scope: PermissionScope; message?: string } | PermissionRespondFailure {
    if (response.decision === 'deny') {
      return {
        ok: true,
        scope: 'once',
        message: normalizedMessage(response.message, 'Permission denied'),
      };
    }
    if (scopeRaw === 'route' && entry.routeKey === undefined) {
      return {
        ok: false,
        code: 'invalid_request',
        message: 'Route preapproval requires a route-scoped task',
      };
    }
    let message: string | undefined;
    if (response.message !== undefined) {
      const trimmed = response.message.trim();
      if (trimmed.length > 0) message = truncateText(trimmed, LLM_PERMISSION_MESSAGE_MAX_LENGTH);
    }
    return { ok: true, scope: scopeRaw, ...(message !== undefined ? { message } : {}) };
  }

  private addTaskPreapproval(taskId: string, ref: ToolRef): void {
    let keys = this.taskPreapprovals.get(taskId);
    if (keys === undefined) {
      keys = new Set<string>();
      this.taskPreapprovals.set(taskId, keys);
    }
    keys.add(toolRefKey(ref));
  }

  private applyAllowScope(entry: PendingEntry, scope: PermissionScope): void {
    if (scope === 'task') this.addTaskPreapproval(entry.request.taskId, entry.request.tool);
    else if (scope === 'route' && entry.routeKey !== undefined) {
      this.addRoutePreapproval(entry.routeKey, entry.request.tool);
    }
  }

  /** Answers a pending request. A second response for the same request fails `not_found`. */
  respond(
    response: PermissionResponse,
    options: { callerId?: string | undefined } = {},
  ): PermissionRespondResult {
    const found = this.findRespondable(response, options);
    if (!found.ok) return found;
    const entry = found.entry;
    const scopeRaw = response.scope ?? 'once';
    if (!SCOPE_SET.has(scopeRaw)) {
      return { ok: false, code: 'invalid_request', message: 'Invalid permission scope' };
    }
    const prepared = this.prepareResponse(response, scopeRaw, entry);
    if (!prepared.ok) return prepared;
    const { scope, message } = prepared;
    if (response.decision === 'allow') this.applyAllowScope(entry, scope);
    const decision: PermissionDecision =
      response.decision === 'allow'
        ? {
            decision: 'allow',
            scope,
            via: 'user',
            ...(message !== undefined ? { message } : {}),
          }
        : {
            decision: 'deny',
            reason: 'user',
            message: message ?? 'Permission denied',
            scope: 'once',
          };
    const resolution = this.settle(entry, decision);
    return {
      ok: true,
      resolution,
      decision: response.decision,
      scope,
      ...(message !== undefined ? { message } : {}),
    };
  }

  /** Cancels every pending request for a task and ends waits with an explicit outcome. */
  cancelTask(taskId: string, reason: 'cancelled' | 'deadline' = 'cancelled'): number {
    const ids = [...(this.pendingByTask.get(taskId) ?? [])];
    let cancelled = 0;
    for (const requestId of ids) {
      if (this.cancelRequest(requestId, reason)) cancelled += 1;
    }
    this.taskPreapprovals.delete(taskId);
    return cancelled;
  }

  /** Cancels a single pending request. */
  cancelRequest(
    requestId: string,
    reason: 'cancelled' | 'deadline' | 'permission_timeout' = 'cancelled',
  ): boolean {
    const entry = this.pending.get(requestId);
    if (entry === undefined) return false;
    const message = cancelMessage(reason);
    const decision: PermissionDecision = { decision: 'deny', reason, message };
    this.settle(entry, decision);
    return true;
  }

  /** Releases a finished task's pending waits and task-scoped preapprovals. */
  releaseTask(taskId: string): void {
    this.cancelTask(taskId, 'cancelled');
    this.taskPreapprovals.delete(taskId);
  }

  /** Cancels all pending waits, clears task preapprovals and persists the cleared state. */
  async shutdown(): Promise<void> {
    for (const requestId of [...this.pending.keys()]) {
      this.cancelRequest(requestId, 'cancelled');
    }
    this.taskPreapprovals.clear();
    await this.flush();
  }

  /**
   * Loads persisted visibility state. Pending requests from a previous process are never resumed:
   * they are reported as interrupted task ids and removed.
   */
  async load(): Promise<{ interruptedTaskIds: string[] }> {
    if (this.store === undefined) return { interruptedTaskIds: [] };
    const loaded = await this.store.load();
    if (loaded === undefined) return { interruptedTaskIds: [] };
    if (typeof loaded !== 'object' || loaded === null) {
      throw new Error('Unsupported permission state file');
    }
    const loadedRecord = loaded as Partial<PersistedPermissionState> & { version?: unknown };
    if (loadedRecord.version !== 1) {
      throw new Error('Unsupported permission state file');
    }
    this.routePreapprovals.clear();
    this.restoreRoutePreapprovals(loadedRecord.routePreapprovals);
    const interrupted = this.extractInterruptedRequests(loadedRecord.pending);
    const interruptedTaskIds = this.reportInterruptedRequests(interrupted);
    if (interrupted.length > 0) {
      await this.flush();
    }
    return { interruptedTaskIds };
  }

  private restoreRoutePreapprovals(routeMap: unknown): void {
    if (routeMap === undefined || typeof routeMap !== 'object' || routeMap === null) return;
    let routeCount = 0;
    for (const [routeKey, refs] of Object.entries(routeMap)) {
      if (routeCount >= this.maxRoutePreapprovals) break;
      const map = parseRoutePreapprovalRefs(refs);
      if (map === undefined) continue;
      if (!isValidRouteKey(routeKey)) continue;
      this.routePreapprovals.set(routeKey, map);
      routeCount += 1;
    }
  }

  private extractInterruptedRequests(rawPending: unknown): PermissionRequest[] {
    if (!Array.isArray(rawPending)) return [];
    const requests: PermissionRequest[] = [];
    for (const item of rawPending.slice(0, this.maxPendingGlobal)) {
      const request = validateRequestRecord(item);
      if (request !== undefined) requests.push(request);
    }
    return requests;
  }

  private reportInterruptedRequests(requests: readonly PermissionRequest[]): string[] {
    const taskIds: string[] = [];
    for (const request of requests) {
      if (!taskIds.includes(request.taskId)) taskIds.push(request.taskId);
      this.emit({ kind: 'request_interrupted', request });
      this.log({
        event: 'permission_interrupted',
        requestId: request.id,
        taskId: request.taskId,
        tool: toolLabel(request.tool),
        source: request.source,
        at: new Date(this.clock()).toISOString(),
      });
    }
    return taskIds;
  }

  async reload(): Promise<{ interruptedTaskIds: string[] }> {
    return this.load();
  }

  async flush(): Promise<void> {
    if (this.store === undefined) return;
    await this.persistChain;
    try {
      await this.store.save(this.serialize());
    } catch (error) {
      this.reportError(error);
      throw error;
    }
  }

  serialize(): PersistedPermissionState {
    const routePreapprovals: Record<string, ToolRef[]> = {};
    for (const routeKey of [...this.routePreapprovals.keys()].sort()) {
      const refs = this.routePreapprovals.get(routeKey);
      if (refs === undefined) continue;
      routePreapprovals[routeKey] = [...refs.values()].map(cloneToolRef);
    }
    return {
      version: 1,
      pending: this.listPending(),
      routePreapprovals,
      updatedAt: new Date(this.clock()).toISOString(),
    };
  }

  // --- internals -----------------------------------------------------------

  private timeoutRequest(requestId: string): void {
    const entry = this.pending.get(requestId);
    if (entry === undefined) return;
    const message =
      entry.expiryReason === 'deadline'
        ? 'Task deadline reached while awaiting permission'
        : 'Permission request timed out';
    const decision: PermissionDecision = {
      decision: 'deny',
      reason: entry.expiryReason,
      message,
    };
    this.settle(entry, decision);
  }

  private addRoutePreapproval(routeKey: string, ref: ToolRef): void {
    let map = this.routePreapprovals.get(routeKey);
    if (map === undefined) {
      if (this.routePreapprovals.size >= this.maxRoutePreapprovals) {
        const oldestKey = this.routePreapprovals.keys().next().value;
        if (oldestKey !== undefined) this.routePreapprovals.delete(oldestKey);
      }
      map = new Map<string, ToolRef>();
      this.routePreapprovals.set(routeKey, map);
    }
    if (map.size >= LLM_TOOL_PREAPPROVED_MAX_COUNT) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(toolRefKey(ref), cloneToolRef(ref));
  }

  private settle(entry: PendingEntry, decision: PermissionDecision): PermissionResolution {
    const requestId = entry.request.id;
    const action: PermissionAction = decision.decision;
    if (!this.pending.has(requestId)) {
      return {
        requestId,
        taskId: entry.request.taskId,
        decision: action,
        resolvedAt: new Date(this.clock()).toISOString(),
      };
    }
    this.pending.delete(requestId);
    const taskIds = this.pendingByTask.get(entry.request.taskId);
    if (taskIds !== undefined) {
      taskIds.delete(requestId);
      if (taskIds.size === 0) this.pendingByTask.delete(entry.request.taskId);
    }
    if (entry.timerActive) {
      entry.timerActive = false;
      this.timers.clearTimeout(entry.timer);
    }
    entry.abortCleanup?.();
    const nowMs = this.clock();
    const resolution: PermissionResolution = {
      requestId,
      taskId: entry.request.taskId,
      decision: action,
      resolvedAt: new Date(nowMs).toISOString(),
    };
    if (decision.message !== undefined) resolution.message = decision.message;
    this.schedulePersist();
    const durationMs = Math.max(0, nowMs - entry.createdAtMs);
    this.log({
      event: logEventForDecision(decision),
      requestId,
      taskId: entry.request.taskId,
      tool: toolLabel(entry.request.tool),
      source: entry.request.source,
      ...(entry.request.category !== undefined ? { category: entry.request.category } : {}),
      decision: action,
      ...(decision.decision === 'deny' ? { reason: decision.reason } : {}),
      durationMs,
      at: resolution.resolvedAt,
    });
    this.emit({ kind: 'task_state', taskId: entry.request.taskId, state: 'running' });
    this.emit({
      kind: 'request_resolved',
      request: cloneRequest(entry.request),
      resolution,
      decision,
      pendingCount: this.pending.size,
    });
    entry.resolve(decision);
    return resolution;
  }

  private log(entry: PermissionLogEntry): void {
    this.emit({ kind: 'log', entry: { ...entry } });
  }

  private emit(event: PermissionEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (error) {
        this.reportError(error);
      }
    }
  }

  private schedulePersist(): void {
    if (this.store === undefined) return;
    const snapshot = this.serialize();
    this.persistChain = this.persistChain.then(async () => {
      try {
        await this.store?.save(snapshot);
      } catch (error) {
        this.reportError(error);
      }
    });
  }
}

function isValidRouteKey(value: string): boolean {
  return value.length > 0 && value.length <= LLM_ID_MAX_LENGTH;
}

function parseRoutePreapprovalRefs(refs: unknown): Map<string, ToolRef> | undefined {
  if (!Array.isArray(refs)) return undefined;
  const map = new Map<string, ToolRef>();
  for (const ref of refs) {
    if (!isValidToolRef(ref)) continue;
    if (map.size >= LLM_TOOL_PREAPPROVED_MAX_COUNT) break;
    map.set(toolRefKey(ref), cloneToolRef(ref));
  }
  return map.size > 0 ? map : undefined;
}

function logEventForDecision(decision: PermissionDecision): PermissionLogEntry['event'] {
  if (decision.decision === 'allow') return 'permission_allowed';
  if (decision.reason === 'permission_timeout' || decision.reason === 'deadline') {
    return 'permission_timeout';
  }
  if (decision.reason === 'cancelled') return 'permission_cancelled';
  return 'permission_denied';
}

function cancelMessage(reason: 'cancelled' | 'deadline' | 'permission_timeout'): string {
  if (reason === 'deadline') return 'Task deadline reached while awaiting permission';
  if (reason === 'permission_timeout') return 'Permission request timed out';
  return 'Task cancelled while awaiting permission';
}

function cloneToolRef(ref: ToolRef): ToolRef {
  return ref.kind === 'mcp'
    ? { kind: 'mcp', server: ref.server, tool: ref.tool }
    : { kind: 'tool', name: ref.name };
}

function cloneRequest(request: PermissionRequest): PermissionRequest {
  const copy: PermissionRequest = {
    ...request,
    tool: cloneToolRef(request.tool),
    actions: [...request.actions],
  };
  return copy;
}
