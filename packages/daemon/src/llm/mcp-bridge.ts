// Per-task harness MCP bridge. A bridge is bound to one task and one bearer token, connects
// to the daemon task endpoint or an injected stdio/in-memory transport, exposes only the
// granted task tools and revokes its token/connection when the task ends.

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type Tool as SdkTool,
} from '@modelcontextprotocol/sdk/types.js';
import {
  LLM_TOOL_NAME_MAX_LENGTH,
  LLM_TOOL_RESULT_MAX_LENGTH,
  type JsonObject,
  type JsonValue,
  type McpToolInfo,
  type ToolErrorCode,
  type ToolResult,
} from '@ophinion/protocol/llm';
import { mapMcpCallResult, McpOperationError, type McpFetch, type McpTimerPort } from './mcp.js';

export interface TaskMcpBridgeTransportRequest {
  taskId: string;
  token: string;
  endpointUrl?: string;
  fetch?: McpFetch;
}

export type TaskMcpBridgeTransportFactory = (
  request: TaskMcpBridgeTransportRequest,
) => Transport | Promise<Transport>;

export interface TaskMcpBridgeOptions {
  taskId: string;
  /** Per-task bearer token. Kept in memory only; never serialized or put in argv. */
  token: string;
  /** Internal daemon MCP endpoint URL used by the default Streamable HTTP transport. */
  endpointUrl?: string;
  /** Override transport creation (for a stdio bridge or deterministic tests). */
  transportFactory?: TaskMcpBridgeTransportFactory;
  fetch?: McpFetch;
  callTimeoutMs?: number;
  maxResultBytes?: number;
  /** Optional local wire-name allowlist. When present it narrows the endpoint catalog too. */
  grantedTools?: readonly string[];
  /** Invoked once when the bridge ends; the daemon revokes the per-task token here. */
  onRevoke?: (taskId: string, token: string) => void | Promise<void>;
  reportError?: (error: unknown, context: string) => void;
  timers?: McpTimerPort;
}

export interface TaskMcpBridgeListOptions {
  taskId?: string;
  signal?: AbortSignal;
  refresh?: boolean;
}

export interface TaskMcpBridgeCallOptions {
  taskId?: string;
  signal?: AbortSignal;
  callId?: string;
  timeoutMs?: number;
}

export interface TaskMcpBridgeState {
  taskId: string;
  ended: boolean;
  connected: boolean;
  cachedToolCount: number;
}

export interface TaskMcpBridgeServerOptions {
  bridge: TaskMcpBridge;
  transport?: Transport;
  reportError?: (error: unknown, context: string) => void;
}

export interface StdioTaskMcpBridge {
  bridge: TaskMcpBridge;
  server: TaskMcpBridgeServer;
  start(): Promise<void>;
  end(): Promise<void>;
}

interface BridgeConnection {
  client: Client;
  transport: Transport;
  closed: boolean;
}

const DEFAULT_BRIDGE_TIMEOUT_MS = 15_000;
const MAX_BRIDGE_TOOLS = 256;
const MAX_BRIDGE_PAGES = 16;
const MAX_TOOL_NAME_LENGTH = LLM_TOOL_NAME_MAX_LENGTH;

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const rounded = Math.trunc(value);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

function defaultTimers(): McpTimerPort {
  return {
    setTimeout: (handler, timeoutMs) => setTimeout(handler, timeoutMs),
    clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toJsonValue(value: unknown, depth = 0, counter = { nodes: 0 }): JsonValue {
  counter.nodes += 1;
  if (depth > 16 || counter.nodes > 2048) return null;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) {
    return value.slice(0, 256).map((entry) => toJsonValue(entry, depth + 1, counter));
  }
  if (isPlainObject(value)) {
    const result: JsonObject = {};
    let count = 0;
    for (const [key, entry] of Object.entries(value)) {
      if (count >= 256) break;
      result[key] = toJsonValue(entry, depth + 1, counter);
      count += 1;
    }
    return result;
  }
  return null;
}

function cloneToolInfo(tool: McpToolInfo): McpToolInfo {
  const schema = toJsonValue(tool.inputSchema);
  return {
    name: tool.name,
    ...(tool.title !== undefined ? { title: tool.title } : {}),
    description: tool.description,
    inputSchema:
      schema !== null && typeof schema === 'object' && !Array.isArray(schema)
        ? schema
        : { type: 'object', properties: {} },
  };
}

function bridgeErrorResult(callId: string, code: ToolErrorCode, message: string): ToolResult {
  return {
    callId,
    content: `${code}: ${message}`,
    isError: true,
    errorCode: code,
  };
}

function isTimeoutLike(error: unknown): boolean {
  if (error instanceof McpOperationError) return error.code === 'tool_timeout';
  if (error instanceof McpError && error.code === ErrorCode.RequestTimeout) return true;
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return true;
  }
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return error.code === ErrorCode.RequestTimeout;
  }
  return false;
}

function toBridgeOperationError(error: unknown, fallbackMessage: string): McpOperationError {
  if (error instanceof McpOperationError) return error;
  if (isTimeoutLike(error)) {
    return new McpOperationError('tool_timeout', 'MCP bridge request timed out.');
  }
  if (error instanceof McpError) {
    if (error.code === ErrorCode.InvalidParams) {
      return new McpOperationError('invalid_request', 'MCP bridge request was invalid.');
    }
    if (error.code === ErrorCode.MethodNotFound) {
      return new McpOperationError('unsupported', 'MCP bridge method is not supported.');
    }
    return new McpOperationError('tool_unavailable', fallbackMessage);
  }
  return new McpOperationError('tool_unavailable', fallbackMessage);
}

function parseEndpointUrl(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new McpOperationError('invalid_request', 'MCP bridge endpoint URL is invalid.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new McpOperationError('invalid_request', 'MCP bridge endpoint must use http or https.');
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new McpOperationError(
      'invalid_request',
      'MCP bridge endpoint credentials are not allowed.',
    );
  }
  return url;
}

async function runBridgeTimed<T>(
  task: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
  timers: McpTimerPort,
  externalSignal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  let timer: unknown;
  let rejectTimeout: ((error: McpOperationError) => void) | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    rejectTimeout = reject;
    timer = timers.setTimeout(() => {
      const failure = new McpOperationError('tool_timeout', timeoutMessage);
      controller.abort(failure);
      reject(failure);
    }, timeoutMs);
  });
  const onExternalAbort = (): void => {
    const failure = new McpOperationError('tool_timeout', timeoutMessage);
    controller.abort(failure);
    rejectTimeout?.(failure);
  };
  if (externalSignal !== undefined) {
    if (externalSignal.aborted) onExternalAbort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  try {
    return await Promise.race([task(controller.signal), timeoutPromise]);
  } finally {
    timers.clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

function extractMetaTaskId(value: unknown): string | undefined {
  if (!isPlainObject(value)) return undefined;
  const params = isPlainObject(value.params) ? value.params : value;
  let meta: Record<string, unknown> | undefined;
  if (isPlainObject(params._meta)) meta = params._meta;
  else if (isPlainObject(value._meta)) meta = value._meta;
  if (meta !== undefined) {
    const metaTaskId = meta.taskId;
    if (typeof metaTaskId === 'string') return metaTaskId;
  }
  const directTaskId = value.taskId;
  return typeof directTaskId === 'string' ? directTaskId : undefined;
}

function isSdkToolSchema(schema: JsonObject): boolean {
  return schema.type === 'object';
}

function toSdkTool(tool: McpToolInfo): SdkTool {
  const inputSchema = (isSdkToolSchema(tool.inputSchema)
    ? tool.inputSchema
    : { ...tool.inputSchema, type: 'object' }) as unknown as SdkTool['inputSchema'];
  return {
    name: tool.name,
    ...(tool.title !== undefined ? { title: tool.title } : {}),
    description: tool.description,
    inputSchema,
  };
}

export class TaskMcpBridge {
  readonly taskId: string;
  private token: string | null;
  private readonly endpointUrl: string | undefined;
  private readonly transportFactory: TaskMcpBridgeTransportFactory | undefined;
  private readonly fetchPort: McpFetch | undefined;
  private readonly callTimeoutMs: number;
  private readonly maxResultBytes: number;
  private readonly grantedTools: Set<string> | null;
  private readonly onRevoke: ((taskId: string, token: string) => void | Promise<void>) | undefined;
  private readonly reportError: ((error: unknown, context: string) => void) | undefined;
  private readonly timers: McpTimerPort;
  private connection: BridgeConnection | null = null;
  private connecting: Promise<BridgeConnection> | null = null;
  private cachedTools: McpToolInfo[] | null = null;
  private ended = false;

  constructor(options: TaskMcpBridgeOptions) {
    if (options.taskId.length === 0) {
      throw new RangeError('taskId is required for an MCP bridge');
    }
    if (options.token.length === 0) {
      throw new RangeError('token is required for an MCP bridge');
    }
    this.taskId = options.taskId;
    this.token = options.token;
    this.endpointUrl = options.endpointUrl;
    this.transportFactory = options.transportFactory;
    this.fetchPort = options.fetch;
    this.callTimeoutMs = clampInt(options.callTimeoutMs, DEFAULT_BRIDGE_TIMEOUT_MS, 1, 120_000);
    this.maxResultBytes = clampInt(
      options.maxResultBytes,
      LLM_TOOL_RESULT_MAX_LENGTH,
      1,
      1_000_000,
    );
    this.grantedTools =
      options.grantedTools === undefined
        ? null
        : new Set(options.grantedTools.slice(0, MAX_BRIDGE_TOOLS));
    this.onRevoke = options.onRevoke;
    this.reportError = options.reportError;
    this.timers = options.timers ?? defaultTimers();
  }

  get isEnded(): boolean {
    return this.ended;
  }

  get state(): TaskMcpBridgeState {
    return {
      taskId: this.taskId,
      ended: this.ended,
      connected: this.connection !== null && !this.connection.closed,
      cachedToolCount: this.cachedTools?.length ?? 0,
    };
  }

  /** Lists the tools granted to this task. Throws an unauthorized error after end or for a
   * mismatched task id. */
  // eslint-disable-next-line sonarjs/cognitive-complexity
  async listTools(options: TaskMcpBridgeListOptions = {}): Promise<McpToolInfo[]> {
    this.assertAccess(options.taskId);
    if (!options.refresh && this.cachedTools !== null) {
      return this.cachedTools.map((tool) => cloneToolInfo(tool));
    }
    const connection = await this.ensureConnection(options.signal);
    const tools: McpToolInfo[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      if (pages >= MAX_BRIDGE_PAGES) break;
      const currentCursor = cursor;
      const page = await runBridgeTimed(
        (signal) =>
          connection.client.listTools(
            currentCursor === undefined ? undefined : { cursor: currentCursor },
            {
              signal,
              timeout: this.callTimeoutMs,
              maxTotalTimeout: this.callTimeoutMs,
            },
          ),
        this.callTimeoutMs,
        'MCP bridge tool discovery timed out.',
        this.timers,
        options.signal,
      );
      pages += 1;
      for (const raw of page.tools) {
        if (tools.length >= MAX_BRIDGE_TOOLS) break;
        const name = typeof raw.name === 'string' ? raw.name : '';
        if (name.length === 0 || name.length > MAX_TOOL_NAME_LENGTH) continue;
        if (seen.has(name)) continue;
        if (this.grantedTools !== null && !this.grantedTools.has(name)) continue;
        const schemaValue = toJsonValue(raw.inputSchema ?? {});
        const inputSchema =
          schemaValue !== null && typeof schemaValue === 'object' && !Array.isArray(schemaValue)
            ? schemaValue
            : { type: 'object', properties: {} };
        seen.add(name);
        tools.push({
          name,
          ...(typeof raw.title === 'string' && raw.title.length > 0
            ? { title: raw.title.slice(0, 128) }
            : {}),
          description: typeof raw.description === 'string' ? raw.description.slice(0, 2048) : '',
          inputSchema,
        });
      }
      const nextCursor = page.nextCursor;
      if (typeof nextCursor !== 'string' || nextCursor.length === 0 || nextCursor === cursor) {
        break;
      }
      if (nextCursor.length > 2048) break;
      cursor = nextCursor;
    }
    this.cachedTools = tools;
    return tools.map((tool) => cloneToolInfo(tool));
  }

  /** Calls one tool for this task. Cross-task requests, revoked bridges, ungranted tools and
   * invalid arguments return bounded error results without calling the endpoint. */
  async callTool(
    name: string,
    args: JsonValue,
    options: TaskMcpBridgeCallOptions = {},
  ): Promise<ToolResult> {
    const callId = options.callId ?? '';
    const fail = (code: ToolErrorCode, message: string): ToolResult =>
      bridgeErrorResult(callId, code, message);
    if (this.ended || this.token === null) {
      return fail('unauthorized', 'MCP bridge token was revoked.');
    }
    if (options.taskId !== undefined && options.taskId !== this.taskId) {
      return fail('unauthorized', 'MCP bridge cannot access another task.');
    }
    if (options.signal?.aborted) {
      return fail('tool_timeout', 'MCP bridge request was cancelled.');
    }
    if (name.length === 0 || name.length > MAX_TOOL_NAME_LENGTH) {
      return fail('invalid_request', 'MCP tool name is invalid.');
    }
    if (this.grantedTools !== null && !this.grantedTools.has(name)) {
      return fail('permission_denied', 'Tool is not granted to this task.');
    }
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      return fail('invalid_request', 'MCP tool arguments must be an object.');
    }
    try {
      const connection = await this.ensureConnection(options.signal);
      const timeoutMs = clampInt(options.timeoutMs, this.callTimeoutMs, 1, 120_000);
      const rawResult = await runBridgeTimed(
        (signal) =>
          connection.client.callTool({ name, arguments: args }, undefined, {
            signal,
            timeout: timeoutMs,
            maxTotalTimeout: timeoutMs,
          }),
        timeoutMs,
        'MCP bridge tool call timed out.',
        this.timers,
        options.signal,
      );
      return mapMcpCallResult(rawResult, {
        callId,
        maxResultBytes: this.maxResultBytes,
      });
    } catch (error) {
      if (isTimeoutLike(error)) {
        await this.closeConnection();
        return fail('tool_timeout', 'MCP bridge tool call timed out.');
      }
      const failure = toBridgeOperationError(error, 'MCP bridge tool call failed.');
      if (failure.code === 'tool_unavailable') await this.closeConnection();
      return fail(failure.code, failure.message);
    }
  }

  /** Revokes this task's token, closes the endpoint connection and clears cached tools.
   * Idempotent; cleanup and revocation errors are reported through the injected reporter. */
  async end(): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    const token = this.token;
    this.token = null;
    this.cachedTools = null;
    await this.closeConnection();
    if (token !== null && this.onRevoke !== undefined) {
      try {
        await this.onRevoke(this.taskId, token);
      } catch (error) {
        this.reportError?.(error, `mcp-bridge:revoke:${this.taskId}`);
      }
    }
  }

  private assertAccess(requestedTaskId: string | undefined): void {
    if (this.ended || this.token === null) {
      throw new McpOperationError('unauthorized', 'MCP bridge token was revoked.');
    }
    if (requestedTaskId !== undefined && requestedTaskId !== this.taskId) {
      throw new McpOperationError('unauthorized', 'MCP bridge cannot access another task.');
    }
  }

  private async ensureConnection(signal: AbortSignal | undefined): Promise<BridgeConnection> {
    this.assertAccess(undefined);
    if (this.connection !== null && !this.connection.closed) return this.connection;
    if (this.connection !== null && this.connection.closed) this.connection = null;
    if (this.connecting !== null) return this.connecting;
    const promise = this.createConnection(signal);
    this.connecting = promise;
    try {
      const connection = await promise;
      if (this.ended) {
        await this.closeClientConnection(connection);
        throw new McpOperationError('unauthorized', 'MCP bridge token was revoked.');
      }
      this.connection = connection;
      return connection;
    } finally {
      if (this.connecting === promise) this.connecting = null;
    }
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity
  private async createConnection(signal: AbortSignal | undefined): Promise<BridgeConnection> {
    const token = this.token;
    if (token === null) {
      throw new McpOperationError('unauthorized', 'MCP bridge token was revoked.');
    }
    const request: TaskMcpBridgeTransportRequest = {
      taskId: this.taskId,
      token,
      ...(this.endpointUrl !== undefined ? { endpointUrl: this.endpointUrl } : {}),
      ...(this.fetchPort !== undefined ? { fetch: this.fetchPort } : {}),
    };
    let transport: Transport | undefined;
    let client: Client | undefined;
    try {
      const activeTransport =
        this.transportFactory !== undefined
          ? await this.transportFactory(request)
          : this.createDefaultTransport(request);
      transport = activeTransport;
      const activeClient = new Client(
        { name: 'ophinion-task-mcp-bridge', version: '0.1.0' },
        { capabilities: {} },
      );
      client = activeClient;
      const connection: BridgeConnection = {
        client: activeClient,
        transport: activeTransport,
        closed: false,
      };
      activeClient.onclose = () => {
        connection.closed = true;
        if (this.connection === connection) {
          this.connection = null;
          this.cachedTools = null;
        }
      };
      await runBridgeTimed(
        (connectSignal) =>
          activeClient.connect(activeTransport, {
            signal: connectSignal,
            timeout: this.callTimeoutMs,
            maxTotalTimeout: this.callTimeoutMs,
          }),
        this.callTimeoutMs,
        'MCP bridge connection timed out.',
        this.timers,
        signal,
      );
      return connection;
    } catch (error) {
      const failedClient = client;
      const failedTransport = transport;
      if (failedClient !== undefined) {
        try {
          await runBridgeTimed(
            () => failedClient.close(),
            Math.min(this.callTimeoutMs, 5000),
            'MCP bridge close timed out.',
            this.timers,
          );
        } catch (closeError) {
          this.reportError?.(closeError, `mcp-bridge:close-failed:${this.taskId}`);
          if (failedTransport !== undefined) {
            try {
              await runBridgeTimed(
                () => failedTransport.close(),
                Math.min(this.callTimeoutMs, 5000),
                'MCP bridge transport close timed out.',
                this.timers,
              );
            } catch (transportCloseError) {
              this.reportError?.(
                transportCloseError,
                `mcp-bridge:transport-close-failed:${this.taskId}`,
              );
            }
          }
        }
      } else if (failedTransport !== undefined) {
        try {
          await runBridgeTimed(
            () => failedTransport.close(),
            Math.min(this.callTimeoutMs, 5000),
            'MCP bridge transport close timed out.',
            this.timers,
          );
        } catch (closeError) {
          this.reportError?.(closeError, `mcp-bridge:transport-close-failed:${this.taskId}`);
        }
      }
      throw toBridgeOperationError(error, 'MCP bridge connection failed.');
    }
  }

  private createDefaultTransport(request: TaskMcpBridgeTransportRequest): Transport {
    if (request.endpointUrl === undefined) {
      throw new McpOperationError('invalid_request', 'MCP bridge endpoint URL is required.');
    }
    const url = parseEndpointUrl(request.endpointUrl);
    return new StreamableHTTPClientTransport(url, {
      requestInit: {
        headers: { Authorization: `Bearer ${request.token}` },
      },
      ...(request.fetch !== undefined ? { fetch: request.fetch } : {}),
    });
  }

  private async closeConnection(): Promise<void> {
    const pending = this.connecting;
    const connection = this.connection;
    this.connection = null;
    this.cachedTools = null;
    if (pending !== null) {
      try {
        const created = await pending;
        await this.closeClientConnection(created);
      } catch (error) {
        this.reportError?.(error, `mcp-bridge:connect-during-end:${this.taskId}`);
      }
    }
    if (connection !== null) {
      await this.closeClientConnection(connection);
    }
  }

  private async closeClientConnection(connection: BridgeConnection): Promise<void> {
    if (connection.closed) return;
    connection.closed = true;
    try {
      await runBridgeTimed(
        () => connection.client.close(),
        Math.min(this.callTimeoutMs, 5000),
        'MCP bridge close timed out.',
        this.timers,
      );
    } catch (error) {
      this.reportError?.(error, `mcp-bridge:close:${this.taskId}`);
      try {
        await runBridgeTimed(
          () => connection.transport.close(),
          Math.min(this.callTimeoutMs, 5000),
          'MCP bridge transport close timed out.',
          this.timers,
        );
      } catch (closeError) {
        this.reportError?.(closeError, `mcp-bridge:transport-close:${this.taskId}`);
      }
    }
  }
}

/** Creates a per-task bridge connected to the daemon internal endpoint or an injected transport. */
export function createTaskMcpBridge(options: TaskMcpBridgeOptions): TaskMcpBridge {
  return new TaskMcpBridge(options);
}

/** MCP server side of the stdio/host bridge. Exposes only the bound bridge's task tools. */
export class TaskMcpBridgeServer {
  private readonly server: Server;
  private readonly bridge: TaskMcpBridge;
  private readonly transport: Transport;
  private readonly reportError: ((error: unknown, context: string) => void) | undefined;
  private started = false;
  private closed = false;

  constructor(options: TaskMcpBridgeServerOptions) {
    this.bridge = options.bridge;
    this.transport = options.transport ?? new StdioServerTransport();
    this.reportError = options.reportError;
    this.server = new Server(
      { name: 'ophinion-task-mcp-bridge', version: '0.1.0' },
      { capabilities: { tools: {} } },
    );
    this.registerHandlers();
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    await this.server.connect(this.transport);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (!this.started) return;
    try {
      await this.server.close();
    } catch (error) {
      this.reportError?.(error, `mcp-bridge:server-close:${this.bridge.taskId}`);
      try {
        await this.transport.close();
      } catch (closeError) {
        this.reportError?.(closeError, `mcp-bridge:server-transport-close:${this.bridge.taskId}`);
      }
    }
  }

  private registerHandlers(): void {
    this.server.setRequestHandler(ListToolsRequestSchema, async (request, extra) => {
      this.assertRequestTask(request, extra._meta);
      try {
        const tools = await this.bridge.listTools({ signal: extra.signal });
        return { tools: tools.map((tool) => toSdkTool(tool)) };
      } catch (error) {
        throw this.mapHandlerError(error, 'list');
      }
    });
    this.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      this.assertRequestTask(request, extra._meta);
      try {
        const args = toJsonValue(request.params.arguments ?? {});
        const result = await this.bridge.callTool(request.params.name, args, {
          callId: String(extra.requestId ?? ''),
          signal: extra.signal,
        });
        return {
          content: [{ type: 'text' as const, text: result.content }],
          ...(result.isError ? { isError: true } : {}),
        };
      } catch (error) {
        throw this.mapHandlerError(error, 'call');
      }
    });
  }

  private assertRequestTask(request: unknown, extraMeta: unknown): void {
    if (this.bridge.state.ended) {
      throw new McpError(ErrorCode.InvalidRequest, 'unauthorized: MCP bridge token was revoked.');
    }
    const requestedTaskId = extractMetaTaskId(request) ?? extractMetaTaskId(extraMeta);
    if (requestedTaskId !== undefined && requestedTaskId !== this.bridge.taskId) {
      throw new McpError(ErrorCode.InvalidParams, 'unauthorized: cross-task MCP bridge call.');
    }
  }

  private mapHandlerError(error: unknown, operation: string): McpError {
    if (error instanceof McpError) return error;
    if (error instanceof McpOperationError) {
      if (error.code === 'unauthorized') {
        return new McpError(ErrorCode.InvalidRequest, 'unauthorized: MCP bridge access denied.');
      }
      if (error.code === 'invalid_request') {
        return new McpError(ErrorCode.InvalidParams, 'MCP bridge request was invalid.');
      }
      if (error.code === 'tool_timeout') {
        return new McpError(ErrorCode.RequestTimeout, 'MCP bridge request timed out.');
      }
      return new McpError(ErrorCode.InternalError, 'MCP bridge request failed.');
    }
    this.reportError?.(error, `mcp-bridge:handler:${this.bridge.taskId}:${operation}`);
    return new McpError(ErrorCode.InternalError, 'MCP bridge request failed.');
  }
}

/** Creates a per-task bridge plus the stdio/host MCP server that exposes its granted tools. */
export function createStdioTaskMcpBridge(
  options: TaskMcpBridgeOptions & {
    serverTransport?: Transport;
    reportError?: (error: unknown, context: string) => void;
  },
): StdioTaskMcpBridge {
  const bridge = new TaskMcpBridge(options);
  const server = new TaskMcpBridgeServer({
    bridge,
    ...(options.serverTransport !== undefined ? { transport: options.serverTransport } : {}),
    ...(options.reportError !== undefined ? { reportError: options.reportError } : {}),
  });
  return {
    bridge,
    server,
    start: () => server.start(),
    end: async () => {
      await server.close();
      await bridge.end();
    },
  };
}
