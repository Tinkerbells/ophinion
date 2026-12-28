// Daemon-owned per-task internal MCP endpoint. A request presents a per-task bearer token;
// the endpoint resolves the task and its filtered toolkit server-side, serves only
// tools/list and tools/call, validates arguments, applies permission policy and deadline
// callbacks, and maps bounded failures to tool results or JSON-RPC errors.

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  LATEST_PROTOCOL_VERSION,
  ListToolsRequestSchema,
  McpError,
  SUPPORTED_PROTOCOL_VERSIONS,
  type CallToolResult,
  type Implementation,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import {
  LLM_ID_MAX_LENGTH,
  LLM_JSON_MAX_DEPTH,
  LLM_TOOL_RESULT_MAX_LENGTH,
  isToolErrorCode,
  type JsonValue,
  type ToolCategory,
  type ToolDefinition,
  type ToolErrorCode,
  type ToolGrantKind,
  type ToolGroup,
  type ToolResult,
  type ToolSourceRef,
} from '@ophinion/protocol/llm';
import type { TaskMcpTokenRegistry } from './token-registry.js';
import {
  ToolRegistryError,
  boundToolMessage,
  createToolErrorResult,
  policyPreapprovesTool,
  truncateToolText,
  type TaskToolkit,
  type TaskToolkitEntry,
} from './tools.js';

const MAX_SESSIONS = 64_000;
const DEFAULT_MAX_SESSIONS = 4_096;
const MAX_JSON_ARGUMENT_NODES = 2_048;
const MAX_JSON_ARGUMENT_KEYS = 256;
const MAX_JSON_ARGUMENT_STRING_LENGTH = 64 * 1024;

export interface TaskMcpPermissionRequest {
  taskId: string;
  callerId: string;
  callId: string;
  wireName: string;
  tool: ToolDefinition;
  source: ToolSourceRef;
  group: ToolGroup;
  category: ToolCategory;
  requiredGrant: ToolGrantKind;
  arguments: JsonValue;
}

export interface TaskMcpPermissionContext {
  signal: AbortSignal;
  deadlineAt?: number;
}

export type ToolPermissionDecision =
  { allow: true } | { allow: false; message?: string; errorCode?: ToolErrorCode };

export type ToolPermissionRequester = (
  request: TaskMcpPermissionRequest,
  context: TaskMcpPermissionContext,
) => Promise<ToolPermissionDecision> | ToolPermissionDecision;

export interface TaskMcpSessionRegistration {
  taskId: string;
  toolkit: TaskToolkit;
  signal: AbortSignal;
  deadlineAt?: number;
  requestPermission?: ToolPermissionRequester;
}

export interface RegisteredTaskMcpSession {
  taskId: string;
  token: string;
}

export interface TaskMcpEndpointOptions {
  tokenRegistry: TaskMcpTokenRegistry;
  maxSessions?: number;
  clock?: () => number;
  onError?: (report: TaskMcpErrorReport) => void;
}

export interface TaskMcpErrorReport {
  taskId?: string;
  operation: string;
  error: unknown;
}

export type McpJsonRpcId = string | number | null;

export interface McpJsonRpcSuccess {
  jsonrpc: '2.0';
  id: McpJsonRpcId;
  result: unknown;
}

export interface McpJsonRpcError {
  jsonrpc: '2.0';
  id: McpJsonRpcId;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export type McpJsonRpcResponse = McpJsonRpcSuccess | McpJsonRpcError;

export interface McpHttpRequest {
  authorization?: string | null;
  body: unknown;
  signal?: AbortSignal;
}

export interface McpHttpResponse {
  status: number;
  body: McpJsonRpcResponse;
}

export interface InProcessMcpClient {
  client: Client;
  close(): Promise<void>;
}

interface SessionState {
  readonly taskId: string;
  readonly toolkit: TaskToolkit;
  readonly parentSignal: AbortSignal;
  readonly deadlineAt: number | undefined;
  readonly requestPermission: ToolPermissionRequester | undefined;
  readonly controller: AbortController;
  readonly abortListener: () => void;
  timer: ReturnType<typeof setTimeout> | undefined;
  ended: boolean;
  deadlineExceeded: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function timeoutError(message = 'Task deadline exceeded'): Error {
  const error = new Error(message);
  error.name = 'TimeoutError';
  return error;
}

function requestBoundMessage(message: string): string {
  return boundToolMessage(message, 512);
}

function jsonRpcError(id: McpJsonRpcId, code: number, message: string): McpJsonRpcError {
  return {
    jsonrpc: '2.0',
    id,
    error: { code, message: requestBoundMessage(message) },
  };
}

function jsonRpcSuccess(id: McpJsonRpcId, result: unknown): McpJsonRpcSuccess {
  return { jsonrpc: '2.0', id, result };
}

function linkSignals(signals: readonly (AbortSignal | undefined)[]): {
  signal: AbortSignal;
  cleanup(): void;
} {
  const controller = new AbortController();
  const listeners: Array<{ signal: AbortSignal; listener: () => void }> = [];
  for (const source of signals) {
    if (!source) continue;
    if (source.aborted) {
      controller.abort(source.reason);
      break;
    }
    const listener = (): void => {
      if (!controller.signal.aborted) controller.abort(source.reason);
    };
    source.addEventListener('abort', listener, { once: true });
    listeners.push({ signal: source, listener });
  }
  return {
    signal: controller.signal,
    cleanup(): void {
      for (const { signal, listener } of listeners) signal.removeEventListener('abort', listener);
      listeners.length = 0;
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
    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort);
    };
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
        cleanup();
        resolve({ aborted: false, value });
      },
      (error: unknown) => {
        if (settled) {
          onLateError(error);
          return;
        }
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

type JsonValueConversion = { ok: true; value: JsonValue } | { ok: false };

function convertJsonArray(
  value: unknown[],
  depth: number,
  counter: { nodes: number },
): JsonValueConversion {
  const result: JsonValue[] = [];
  for (const entry of value) {
    const converted = convertJsonValue(entry, depth + 1, counter);
    if (!converted.ok) return { ok: false };
    result.push(converted.value);
  }
  return { ok: true, value: result };
}

function convertJsonObject(
  value: Record<string, unknown>,
  depth: number,
  counter: { nodes: number },
): JsonValueConversion {
  const keys = Object.keys(value);
  if (keys.length > MAX_JSON_ARGUMENT_KEYS) return { ok: false };
  const result: Record<string, JsonValue> = {};
  for (const key of keys) {
    if (key.length === 0 || key.length > MAX_JSON_ARGUMENT_KEYS) return { ok: false };
    const converted = convertJsonValue(value[key], depth + 1, counter);
    if (!converted.ok) return { ok: false };
    result[key] = converted.value;
  }
  return { ok: true, value: result };
}

function convertJsonValue(
  value: unknown,
  depth: number,
  counter: { nodes: number },
): JsonValueConversion {
  counter.nodes += 1;
  if (counter.nodes > MAX_JSON_ARGUMENT_NODES || depth > LLM_JSON_MAX_DEPTH) return { ok: false };
  if (value === null || typeof value === 'boolean') return { ok: true, value };
  if (typeof value === 'string') {
    return value.length <= MAX_JSON_ARGUMENT_STRING_LENGTH ? { ok: true, value } : { ok: false };
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? { ok: true, value } : { ok: false };
  }
  if (Array.isArray(value)) return convertJsonArray(value, depth, counter);
  if (isRecord(value)) return convertJsonObject(value, depth, counter);
  return { ok: false };
}

interface ParsedJsonRpcRequest {
  id: McpJsonRpcId;
  method: string;
  params: Record<string, unknown> | undefined;
  notification?: true;
}

type ParseResult =
  { ok: true; request: ParsedJsonRpcRequest } | { ok: false; code: number; message: string };

function parseJsonRpcBody(body: unknown): ParseResult {
  let parsed: unknown = body;
  if (typeof body === 'string') {
    try {
      parsed = JSON.parse(body) as unknown;
    } catch {
      return { ok: false, code: ErrorCode.ParseError, message: 'Parse error' };
    }
  }
  if (!isRecord(parsed)) {
    return { ok: false, code: ErrorCode.InvalidRequest, message: 'Invalid Request' };
  }
  if (parsed.jsonrpc !== '2.0') {
    return { ok: false, code: ErrorCode.InvalidRequest, message: 'Invalid Request' };
  }
  if (
    typeof parsed.method !== 'string' ||
    parsed.method.length < 1 ||
    parsed.method.length > LLM_ID_MAX_LENGTH
  ) {
    return { ok: false, code: ErrorCode.InvalidRequest, message: 'Invalid Request' };
  }
  const notification = parsed.id === undefined && parsed.method.startsWith('notifications/');
  const id = parsed.id;
  if (
    !notification &&
    ((typeof id !== 'string' && typeof id !== 'number') ||
      (typeof id === 'number' && !Number.isFinite(id)) ||
      (typeof id === 'string' && id.length > LLM_ID_MAX_LENGTH))
  ) {
    return { ok: false, code: ErrorCode.InvalidRequest, message: 'Invalid Request' };
  }
  const params = parsed.params;
  if (params !== undefined && !isRecord(params)) {
    return { ok: false, code: ErrorCode.InvalidRequest, message: 'Invalid Request' };
  }
  return {
    ok: true,
    request: {
      id: notification ? null : (id as string | number),
      method: parsed.method,
      params: params as Record<string, unknown> | undefined,
      ...(notification ? { notification: true as const } : {}),
    },
  };
}

function validateSessionRegistration(
  options: TaskMcpSessionRegistration,
  sessions: Map<string, SessionState>,
  maxSessions: number,
): void {
  if (
    typeof options.taskId !== 'string' ||
    options.taskId.length < 1 ||
    options.taskId.length > LLM_ID_MAX_LENGTH
  ) {
    throw new ToolRegistryError('invalid_request', 'Task id is invalid');
  }
  if (options.toolkit.taskId !== options.taskId) {
    throw new ToolRegistryError('invalid_request', 'Toolkit does not belong to this task');
  }
  if (!(options.signal instanceof AbortSignal)) {
    throw new ToolRegistryError('invalid_request', 'Task signal is required');
  }
  if (options.signal.aborted) {
    throw new ToolRegistryError('invalid_request', 'Task signal is already aborted');
  }
  if (sessions.has(options.taskId)) {
    throw new ToolRegistryError('conflict', 'A task MCP session is already registered');
  }
  if (sessions.size >= maxSessions) {
    throw new ToolRegistryError('too_large', 'Task MCP session capacity reached');
  }
  if (
    options.deadlineAt !== undefined &&
    (typeof options.deadlineAt !== 'number' || !Number.isFinite(options.deadlineAt))
  ) {
    throw new ToolRegistryError('invalid_request', 'Task deadline is invalid');
  }
  if (options.requestPermission !== undefined && typeof options.requestPermission !== 'function') {
    throw new ToolRegistryError('invalid_request', 'Permission requester must be a function');
  }
}

function createSessionState(
  options: TaskMcpSessionRegistration,
  abortListener: () => void,
): SessionState {
  return {
    taskId: options.taskId,
    toolkit: options.toolkit,
    parentSignal: options.signal,
    deadlineAt: options.deadlineAt,
    requestPermission: options.requestPermission,
    controller: new AbortController(),
    abortListener,
    timer: undefined,
    ended: false,
    deadlineExceeded: false,
  };
}

function scheduleSessionDeadline(
  session: SessionState,
  deadlineAt: number | undefined,
  clock: () => number,
): void {
  if (deadlineAt === undefined) return;
  const remaining = deadlineAt - clock();
  if (!Number.isFinite(remaining)) return;
  if (remaining <= 0) {
    session.deadlineExceeded = true;
    session.controller.abort(timeoutError());
    return;
  }
  const delay = Math.min(remaining, 2_147_483_647);
  session.timer = setTimeout(() => {
    session.deadlineExceeded = true;
    if (!session.controller.signal.aborted) session.controller.abort(timeoutError());
  }, delay);
}

function timeoutToolResult(callId: string, deadlineExceeded: boolean): ToolResult {
  return createToolErrorResult(
    callId,
    'tool_timeout',
    deadlineExceeded ? 'Tool call timed out' : 'Tool call aborted',
  );
}

function isPermissionAllowed(decision: unknown): decision is { allow: true } {
  return isRecord(decision) && decision.allow === true;
}

function permissionDecisionResult(callId: string, decision: unknown): ToolResult {
  const rawMessage =
    isRecord(decision) && typeof decision.message === 'string' ? decision.message : '';
  const message = rawMessage.trim().length > 0 ? rawMessage : 'Tool call denied';
  const rawCode = isRecord(decision) ? decision.errorCode : undefined;
  const errorCode: ToolErrorCode =
    typeof rawCode === 'string' && isToolErrorCode(rawCode) ? rawCode : 'permission_denied';
  return createToolErrorResult(callId, errorCode, message);
}

type ParsedToolCallParams = { ok: true; name: string; argumentsValue: JsonValue } | { ok: false };

function parseToolCallParams(params: Record<string, unknown> | undefined): ParsedToolCallParams {
  if (!isRecord(params)) return { ok: false };
  const name = params.name;
  if (typeof name !== 'string' || name.length < 1 || name.length > LLM_ID_MAX_LENGTH) {
    return { ok: false };
  }
  const rawArguments = params.arguments;
  if (rawArguments === undefined) return { ok: true, name, argumentsValue: {} };
  if (!isRecord(rawArguments)) return { ok: false };
  const converted = convertJsonValue(rawArguments, 0, { nodes: 0 });
  if (!converted.ok) return { ok: false };
  return { ok: true, name, argumentsValue: converted.value };
}

export class TaskMcpEndpoint {
  private readonly tokens: TaskMcpTokenRegistry;
  private readonly maxSessions: number;
  private readonly clock: () => number;
  private readonly onError: ((report: TaskMcpErrorReport) => void) | undefined;
  private readonly sessions = new Map<string, SessionState>();

  constructor(options: TaskMcpEndpointOptions) {
    const maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
    if (!Number.isSafeInteger(maxSessions) || maxSessions < 1 || maxSessions > MAX_SESSIONS) {
      throw new RangeError('maxSessions must be a positive bounded integer');
    }
    this.tokens = options.tokenRegistry;
    this.maxSessions = maxSessions;
    this.clock = options.clock ?? (() => Date.now());
    this.onError = options.onError;
  }

  get activeCount(): number {
    return this.sessions.size;
  }

  hasTask(taskId: string): boolean {
    const session = this.sessions.get(taskId);
    return session !== undefined && !session.ended;
  }

  private report(operation: string, error: unknown, taskId?: string): void {
    if (!this.onError) return;
    this.onError({
      ...(taskId !== undefined ? { taskId } : {}),
      operation,
      error,
    });
  }

  registerTask(options: TaskMcpSessionRegistration): RegisteredTaskMcpSession {
    validateSessionRegistration(options, this.sessions, this.maxSessions);
    const issued = this.tokens.issue(options.taskId);
    const abortListener = (): void => {
      this.endTask(options.taskId);
    };
    const session = createSessionState(options, abortListener);
    this.sessions.set(options.taskId, session);
    options.signal.addEventListener('abort', abortListener, { once: true });
    scheduleSessionDeadline(session, options.deadlineAt, this.clock);
    return { taskId: options.taskId, token: issued.token };
  }

  endTask(taskId: string): boolean {
    const session = this.sessions.get(taskId);
    if (!session) {
      this.tokens.revoke(taskId);
      return false;
    }
    session.ended = true;
    this.sessions.delete(taskId);
    if (session.timer !== undefined) {
      clearTimeout(session.timer);
      session.timer = undefined;
    }
    session.parentSignal.removeEventListener('abort', session.abortListener);
    this.tokens.revoke(taskId);
    session.toolkit.clear();
    if (!session.controller.signal.aborted) {
      const endedError = new Error('Task MCP session ended');
      endedError.name = 'AbortError';
      session.controller.abort(endedError);
    }
    return true;
  }

  endAll(): void {
    for (const taskId of [...this.sessions.keys()]) {
      this.endTask(taskId);
    }
  }

  private authenticate(
    authorization: string | null | undefined,
    expectedTaskId?: string,
  ): SessionState | null {
    if (typeof authorization !== 'string') return null;
    const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
    if (!match) return null;
    const token = match[1];
    if (token === undefined) return null;
    const taskId = this.tokens.resolve(token);
    if (taskId === null) return null;
    if (expectedTaskId !== undefined && taskId !== expectedTaskId) return null;
    const session = this.sessions.get(taskId);
    if (!session || session.ended) return null;
    return session;
  }

  private deadlineExpired(session: SessionState): boolean {
    if (session.deadlineExceeded) return true;
    if (session.deadlineAt === undefined) return false;
    if (this.clock() < session.deadlineAt) return false;
    session.deadlineExceeded = true;
    if (!session.controller.signal.aborted) session.controller.abort(timeoutError());
    return true;
  }

  private requireActiveSession(taskId: string): SessionState {
    const session = this.sessions.get(taskId);
    if (!session || session.ended) {
      throw new McpError(ErrorCode.InvalidRequest, 'Task tool session is not active');
    }
    return session;
  }

  private toMcpTool(entry: TaskToolkitEntry): Tool {
    const definition = entry.definition;
    const inputSchema = {
      ...definition.inputSchema,
      type: 'object',
    } as unknown as Tool['inputSchema'];
    const outputSchema =
      definition.outputSchema !== undefined && definition.outputSchema.type === 'object'
        ? ({ ...definition.outputSchema, type: 'object' } as unknown as NonNullable<
            Tool['outputSchema']
          >)
        : undefined;
    return {
      name: entry.wireName,
      ...(entry.tool.title !== undefined ? { title: entry.tool.title } : {}),
      description: definition.description,
      inputSchema,
      ...(outputSchema !== undefined ? { outputSchema } : {}),
      _meta: {
        ophinion: {
          source: definition.source,
          group: definition.group,
          category: definition.category,
          requiredGrant: definition.requiredGrant,
        },
      },
    };
  }

  private listTools(session: SessionState): Tool[] {
    if (session.ended) return [];
    return session.toolkit.entries().map((entry) => this.toMcpTool(entry));
  }

  private toCallToolResult(result: ToolResult): CallToolResult {
    const rawText =
      result.isError && result.errorCode !== undefined
        ? `[${result.errorCode}] ${result.content}`
        : result.content;
    const bounded = truncateToolText(rawText, LLM_TOOL_RESULT_MAX_LENGTH);
    const content: CallToolResult['content'] = [{ type: 'text', text: bounded.content }];
    if (result.image !== undefined) {
      content.push({
        type: 'image',
        data: result.image.dataBase64,
        mimeType: result.image.mimeType,
      });
    }
    const meta: Record<string, unknown> = {};
    if (result.errorCode !== undefined) meta.errorCode = result.errorCode;
    if (result.truncated === true) meta.truncated = true;
    return {
      content,
      isError: result.isError,
      ...(Object.keys(meta).length > 0 ? { _meta: { ophinion: meta } } : {}),
    };
  }

  private async requestPermission(
    session: SessionState,
    entry: TaskToolkitEntry,
    callId: string,
    argumentsValue: JsonValue,
    signal: AbortSignal,
  ): Promise<{ allowed: true } | { allowed: false; result: ToolResult }> {
    if (this.deadlineExpired(session) || signal.aborted) {
      return {
        allowed: false,
        result: timeoutToolResult(callId, session.deadlineExceeded),
      };
    }
    const requester = session.requestPermission;
    if (!requester) {
      return {
        allowed: false,
        result: createToolErrorResult(
          callId,
          'permission_denied',
          'Tool call requires approval but no permission handler is available',
        ),
      };
    }
    const request: TaskMcpPermissionRequest = {
      taskId: session.taskId,
      callerId: session.toolkit.callerId,
      callId,
      wireName: entry.wireName,
      tool: entry.definition,
      source: entry.definition.source,
      group: entry.definition.group,
      category: entry.definition.category,
      requiredGrant: entry.definition.requiredGrant,
      arguments: argumentsValue,
    };
    const context: TaskMcpPermissionContext = {
      signal,
      ...(session.deadlineAt !== undefined ? { deadlineAt: session.deadlineAt } : {}),
    };
    let decision: ToolPermissionDecision;
    try {
      const outcome = await raceWithAbort(
        Promise.resolve().then(() => requester(request, context)),
        signal,
        (error) => this.report('permission', error, session.taskId),
      );
      if (outcome.aborted) {
        return {
          allowed: false,
          result: timeoutToolResult(
            callId,
            session.deadlineExceeded || this.deadlineExpired(session),
          ),
        };
      }
      decision = outcome.value;
    } catch (error) {
      this.report('permission', error, session.taskId);
      return {
        allowed: false,
        result: createToolErrorResult(callId, 'internal', 'Permission check failed'),
      };
    }
    if (isPermissionAllowed(decision)) return { allowed: true };
    return { allowed: false, result: permissionDecisionResult(callId, decision) };
  }

  private async authorizeCall(
    session: SessionState,
    entry: TaskToolkitEntry,
    callId: string,
    argumentsValue: JsonValue,
    signal: AbortSignal,
  ): Promise<{ allowed: true } | { allowed: false; result: ToolResult }> {
    const policy = session.toolkit.toolPolicy;
    if (!policy) return { allowed: true };
    if (policyPreapprovesTool(policy, entry.tool, entry.wireName)) return { allowed: true };
    if (policy.unmatched === 'deny') {
      const message =
        policy.denyMessage !== undefined && policy.denyMessage.trim().length > 0
          ? policy.denyMessage
          : 'Tool call is not preapproved';
      return {
        allowed: false,
        result: createToolErrorResult(callId, 'permission_denied', message),
      };
    }
    return this.requestPermission(session, entry, callId, argumentsValue, signal);
  }

  private remainingTimeoutMs(session: SessionState): number | undefined {
    if (session.deadlineAt === undefined) return undefined;
    return Math.max(0, session.deadlineAt - this.clock());
  }

  private async callToolForSession(
    session: SessionState,
    callId: string,
    name: string,
    argumentsValue: JsonValue,
    requestSignal?: AbortSignal,
  ): Promise<ToolResult> {
    if (session.ended || session.toolkit.isCleared) {
      return createToolErrorResult(
        callId,
        'tool_unavailable',
        'Task tool session is no longer active',
      );
    }
    if (this.deadlineExpired(session)) {
      return timeoutToolResult(callId, true);
    }
    const linked = linkSignals([session.controller.signal, requestSignal]);
    try {
      if (linked.signal.aborted) {
        return timeoutToolResult(callId, session.deadlineExceeded);
      }
      const entry = session.toolkit.entryFor(name);
      if (!entry) {
        return await session.toolkit.execute(
          { id: callId, name, arguments: argumentsValue },
          { signal: linked.signal },
        );
      }
      const permission = await this.authorizeCall(
        session,
        entry,
        callId,
        argumentsValue,
        linked.signal,
      );
      if (!permission.allowed) return permission.result;
      if (this.deadlineExpired(session) || linked.signal.aborted) {
        return timeoutToolResult(callId, session.deadlineExceeded);
      }
      const remaining = this.remainingTimeoutMs(session);
      if (remaining !== undefined && remaining <= 0) {
        return timeoutToolResult(callId, true);
      }
      return await session.toolkit.execute(
        { id: callId, name, arguments: argumentsValue },
        {
          signal: linked.signal,
          ...(remaining !== undefined ? { timeoutMs: remaining } : {}),
        },
      );
    } finally {
      linked.cleanup();
    }
  }

  private handleInitialize(
    id: McpJsonRpcId,
    params: Record<string, unknown> | undefined,
  ): McpHttpResponse {
    const requested = params?.protocolVersion;
    if (requested !== undefined && (typeof requested !== 'string' || requested.length > 64)) {
      return {
        status: 200,
        body: jsonRpcError(id, ErrorCode.InvalidParams, 'Invalid params'),
      };
    }
    const protocolVersion =
      requested !== undefined &&
      (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
        ? requested
        : LATEST_PROTOCOL_VERSION;
    return {
      status: 200,
      body: jsonRpcSuccess(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'ophinion-task-tools', version: '1.0.0' },
      }),
    };
  }

  private handleToolsList(
    session: SessionState,
    id: McpJsonRpcId,
    params: Record<string, unknown> | undefined,
  ): McpHttpResponse {
    const cursor = params?.cursor;
    if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length > LLM_ID_MAX_LENGTH)) {
      return {
        status: 200,
        body: jsonRpcError(id, ErrorCode.InvalidParams, 'Invalid params'),
      };
    }
    return {
      status: 200,
      body: jsonRpcSuccess(id, { tools: this.listTools(session) }),
    };
  }

  private async handleToolsCall(
    session: SessionState,
    id: McpJsonRpcId,
    params: Record<string, unknown> | undefined,
    signal: AbortSignal | undefined,
  ): Promise<McpHttpResponse> {
    const parsed = parseToolCallParams(params);
    if (!parsed.ok) {
      return {
        status: 200,
        body: jsonRpcError(id, ErrorCode.InvalidParams, 'Invalid params'),
      };
    }
    const callId = `rpc_${String(id)}`.slice(0, LLM_ID_MAX_LENGTH);
    const result = await this.callToolForSession(
      session,
      callId,
      parsed.name,
      parsed.argumentsValue,
      signal,
    );
    return { status: 200, body: jsonRpcSuccess(id, this.toCallToolResult(result)) };
  }

  async handleRequest(
    request: McpHttpRequest,
    options: { expectedTaskId?: string } = {},
  ): Promise<McpHttpResponse> {
    const session = this.authenticate(request.authorization, options.expectedTaskId);
    if (!session) {
      return {
        status: 401,
        body: jsonRpcError(null, ErrorCode.ConnectionClosed, 'Unauthorized'),
      };
    }
    const parsed = parseJsonRpcBody(request.body);
    if (!parsed.ok) {
      return { status: 400, body: jsonRpcError(null, parsed.code, parsed.message) };
    }
    const { id, method, params } = parsed.request;
    if (parsed.request.notification === true) {
      // JSON-RPC notifications such as notifications/initialized need no response body.
      return { status: 202, body: jsonRpcSuccess(null, {}) };
    }
    try {
      if (method === 'initialize') return this.handleInitialize(id, params);
      if (method === 'tools/list') return this.handleToolsList(session, id, params);
      if (method === 'tools/call') {
        return await this.handleToolsCall(session, id, params, request.signal);
      }
      return {
        status: 200,
        body: jsonRpcError(id, ErrorCode.MethodNotFound, 'Method not found'),
      };
    } catch (error) {
      this.report(method, error, session.taskId);
      return {
        status: 500,
        body: jsonRpcError(id, ErrorCode.InternalError, 'Internal error'),
      };
    }
  }

  createProtocolServer(taskId: string): Server {
    this.requireActiveSession(taskId);
    const server = new Server(
      { name: 'ophinion-task-tools', version: '1.0.0' },
      { capabilities: { tools: { listChanged: false } } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const session = this.requireActiveSession(taskId);
      return { tools: this.listTools(session) };
    });
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const session = this.requireActiveSession(taskId);
      const callId = `sdk_${String(extra.requestId)}`.slice(0, LLM_ID_MAX_LENGTH);
      const converted = convertJsonValue(request.params.arguments ?? {}, 0, { nodes: 0 });
      if (!converted.ok) {
        return this.toCallToolResult(
          createToolErrorResult(callId, 'invalid_request', 'Invalid arguments'),
        );
      }
      const result = await this.callToolForSession(
        session,
        callId,
        request.params.name,
        converted.value,
        extra.signal,
      );
      return this.toCallToolResult(result);
    });
    return server;
  }

  async connectInProcessClient(
    taskId: string,
    options: { clientInfo?: Implementation } = {},
  ): Promise<InProcessMcpClient> {
    const server = this.createProtocolServer(taskId);
    const client = new Client(
      options.clientInfo ?? { name: 'ophinion-internal-mcp', version: '1.0.0' },
      { capabilities: {} },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    try {
      await client.connect(clientTransport);
    } catch (error) {
      await server.close();
      throw error;
    }
    return {
      client,
      async close(): Promise<void> {
        await client.close();
        await server.close();
      },
    };
  }
}

export function createTaskMcpEndpoint(options: TaskMcpEndpointOptions): TaskMcpEndpoint {
  return new TaskMcpEndpoint(options);
}
