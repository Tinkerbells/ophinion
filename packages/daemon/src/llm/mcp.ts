// MCP client manager for user-configured stdio and HTTP servers. Servers start lazily,
// share a bounded connection pool, cache discovered tools with a stale marker, and expose
// namespaced wire-safe names mapped back to their source bindings.

import { createHash } from 'node:crypto';
import { Ajv, type ValidateFunction } from 'ajv';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import {
  LLM_DIAGNOSTIC_MAX_LENGTH,
  LLM_LABEL_MAX_LENGTH,
  LLM_MCP_TOOLS_MAX_COUNT,
  LLM_TOOL_DESCRIPTION_MAX_LENGTH,
  LLM_TOOL_NAME_MAX_LENGTH,
  LLM_TOOL_RESULT_MAX_LENGTH,
  type JsonObject,
  type JsonValue,
  type McpServerCatalog,
  type McpServerConfig,
  type McpServerSnapshot,
  type McpServerStatus,
  type McpToolInfo,
  type ToolDefinition,
  type ToolErrorCode,
  type ToolResult,
} from '@ophinion/protocol/llm';

export type McpFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface McpTimerPort {
  setTimeout(handler: () => void, timeoutMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface McpStdioTransportRequest {
  serverId: string;
  transport: 'stdio';
  command: string;
  args: readonly string[];
  cwd?: string;
  env: Readonly<Record<string, string>>;
}

export interface McpHttpTransportRequest {
  serverId: string;
  transport: 'http';
  url: URL;
  headers: Readonly<Record<string, string>>;
  fetch?: McpFetch;
}

export type McpTransportRequest = McpStdioTransportRequest | McpHttpTransportRequest;

export interface McpTransportHandle {
  transport: Transport;
  /** Bounded, redacted stderr text captured from a stdio server process. */
  getStderrDiagnostic?: () => string | undefined;
}

export type McpTransportFactory = (
  request: McpTransportRequest,
) => Transport | McpTransportHandle | Promise<Transport | McpTransportHandle>;

export interface McpServerEntry {
  config: McpServerConfig;
  /** Secret values keyed by the configured envKeys or headerNames. Other keys are ignored. */
  secrets?: Readonly<Record<string, string>>;
  secretPresence?: Readonly<Record<string, boolean>>;
}

export interface McpManagerOptions {
  transportFactory?: McpTransportFactory;
  fetch?: McpFetch;
  now?: () => number;
  timers?: McpTimerPort;
  reportError?: (error: unknown, context: string) => void;
  /** Maximum concurrently connected MCP servers. Default 8. */
  maxProcesses?: number;
  /** Maximum configured servers. Default 64. */
  maxServers?: number;
  /** Maximum server startup time. Default 10 s. */
  startupTimeoutMs?: number;
  /** Maximum tool discovery or call time. Default 15 s. */
  callTimeoutMs?: number;
  /** Tool catalog cache TTL. Default 5 min. */
  catalogTtlMs?: number;
  /** Maximum cached tools per server. Hard capped at 256. */
  maxToolsPerServer?: number;
  /** Maximum mapped result text bytes. Default 32 KiB. */
  maxResultBytes?: number;
  /** Maximum restarts after the first connection attempt. Default 2. */
  maxRestartAttempts?: number;
  /** Maximum base64 bytes accepted for an image result. Default 2 MiB. */
  maxImageBytes?: number;
  /** Maximum serialized tool argument bytes. Default 64 KiB. */
  maxArgumentBytes?: number;
  /** Maximum discovery pages fetched per refresh. Default 16. */
  maxCatalogPages?: number;
}

export interface McpCallOptions {
  callId?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Whether image content may be returned as a structured image. Default false. */
  vision?: boolean;
}

export interface McpWireToolBinding {
  serverId: string;
  toolName: string;
  wireName: string;
  info: McpToolInfo;
  definition: ToolDefinition;
}

export interface McpServerRuntimeStatus {
  serverId: string;
  status: McpServerStatus;
  diagnostic?: string;
  catalogStale: boolean;
  toolCount: number;
  restartAttempts: number;
  connected: boolean;
}

export interface McpCallResultMappingOptions {
  callId: string;
  maxResultBytes: number;
  vision?: boolean;
  maxImageBytes?: number;
}

/** Operational MCP failure carrying a stable tool error code. */
export class McpOperationError extends Error {
  readonly code: ToolErrorCode;
  readonly retryable: boolean;

  constructor(code: ToolErrorCode, message: string) {
    super(message);
    this.name = 'McpOperationError';
    this.code = code;
    this.retryable = code === 'tool_timeout' || code === 'tool_unavailable';
  }
}

interface ServerConnection {
  client: Client;
  transport: Transport;
  getStderrDiagnostic?: () => string | undefined;
  closed: boolean;
  intentional: boolean;
  inflight: number;
  lastUsedAt: number;
}

interface ToolValidationEntry {
  validate?: ValidateFunction;
  error?: string;
}

interface ServerState {
  config: McpServerConfig;
  secrets: Record<string, string>;
  secretPresence: Record<string, boolean>;
  status: McpServerStatus;
  diagnostic?: string;
  connection: ServerConnection | null;
  connecting: Promise<ServerConnection> | null;
  tools: McpToolInfo[];
  bindingsByWire: Map<string, McpWireToolBinding>;
  bindingsByTool: Map<string, McpWireToolBinding>;
  validatorsByTool: Map<string, ToolValidationEntry>;
  catalogRefreshedAt: string | null;
  catalogRefreshedAtMs: number | null;
  catalogStale: boolean;
  restartAttempts: number;
  startAttempted: boolean;
  lastUsedAt: number;
  catalogPromise: Promise<McpServerCatalog> | null;
}

const DEFAULT_MAX_PROCESSES = 8;
const DEFAULT_MAX_SERVERS = 64;
const DEFAULT_STARTUP_TIMEOUT_MS = 10_000;
const DEFAULT_CALL_TIMEOUT_MS = 15_000;
const DEFAULT_CATALOG_TTL_MS = 5 * 60 * 1000;
const DEFAULT_MAX_RESTART_ATTEMPTS = 2;
const DEFAULT_MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_ARGUMENT_BYTES = 64 * 1024;
const DEFAULT_MAX_CATALOG_PAGES = 16;
const MAX_DIAGNOSTIC_LENGTH = LLM_DIAGNOSTIC_MAX_LENGTH;
const MAX_STDIO_STDERR_BYTES = 2048;
const MAX_STDIO_BUFFER_BYTES = 10 * 1024 * 1024;
const MAX_IMAGE_BASE64_LENGTH = 2_800_000;
const MAX_TOOL_CONTENT_ITEMS = 64;
const MAX_TOOL_NAME_HARD_LENGTH = LLM_TOOL_NAME_MAX_LENGTH;
const MAX_CATALOG_HARD_LIMIT = LLM_MCP_TOOLS_MAX_COUNT;
const TRUNCATION_MARKER = '\n[truncated]';

const SAFE_STDIO_ENV_KEYS: readonly string[] = [
  'PATH',
  'HOME',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LC_ALL',
  'USER',
  'LOGNAME',
  'SHELL',
  'SystemRoot',
  'SystemDrive',
  'PATHEXT',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMFILES',
  'PROCESSOR_ARCHITECTURE',
];

const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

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
  if (depth > 16 || counter.nodes > 4096) return null;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) {
    return value.slice(0, 512).map((entry) => toJsonValue(entry, depth + 1, counter));
  }
  if (isPlainObject(value)) {
    const result: JsonObject = {};
    let count = 0;
    for (const [key, entry] of Object.entries(value)) {
      if (count >= 512) break;
      result[key] = toJsonValue(entry, depth + 1, counter);
      count += 1;
    }
    return result;
  }
  return null;
}

function toJsonObject(value: unknown): JsonObject {
  const converted = toJsonValue(value);
  if (converted !== null && typeof converted === 'object' && !Array.isArray(converted)) {
    return converted;
  }
  return {};
}

function cloneMcpServerConfig(config: McpServerConfig): McpServerConfig {
  if (config.transport === 'stdio') {
    return {
      ...config,
      args: [...config.args],
      envKeys: [...config.envKeys],
      ...(config.filter !== undefined
        ? {
            filter: {
              ...(config.filter.allow !== undefined ? { allow: [...config.filter.allow] } : {}),
              ...(config.filter.deny !== undefined ? { deny: [...config.filter.deny] } : {}),
            },
          }
        : {}),
    };
  }
  return {
    ...config,
    headerNames: [...config.headerNames],
    ...(config.filter !== undefined
      ? {
          filter: {
            ...(config.filter.allow !== undefined ? { allow: [...config.filter.allow] } : {}),
            ...(config.filter.deny !== undefined ? { deny: [...config.filter.deny] } : {}),
          },
        }
      : {}),
  };
}

function configuredSecretKeys(config: McpServerConfig): readonly string[] {
  return config.transport === 'stdio' ? config.envKeys : config.headerNames;
}

/** Selects only this server's declared secrets and drops everything else. */
function isolateSecrets(
  config: McpServerConfig,
  secrets: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const isolated: Record<string, string> = {};
  if (secrets === undefined) return isolated;
  for (const key of configuredSecretKeys(config)) {
    const value = secrets[key];
    if (typeof value === 'string' && value.length > 0) {
      isolated[key] = value;
    }
  }
  return isolated;
}

function deriveSecretPresence(
  config: McpServerConfig,
  secrets: Readonly<Record<string, string>>,
  provided: Readonly<Record<string, boolean>> | undefined,
): Record<string, boolean> {
  const presence: Record<string, boolean> = {};
  let count = 0;
  for (const key of configuredSecretKeys(config)) {
    if (count >= 32) break;
    presence[key] = secrets[key] !== undefined && secrets[key].length > 0;
    if (provided?.[key] === true) presence[key] = true;
    count += 1;
  }
  return presence;
}

/** Builds a cleaned environment for a stdio MCP server. Only allowlisted host variables
 * and this server's declared secret keys are included; no daemon or other server secrets. */
export function buildMcpStdioEnv(
  envKeys: readonly string[],
  secrets: Readonly<Record<string, string>>,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SAFE_STDIO_ENV_KEYS) {
    const value = sourceEnv[key];
    if (typeof value === 'string' && value.length > 0 && !value.startsWith('()')) {
      env[key] = value;
    }
  }
  for (const key of envKeys) {
    const value = secrets[key];
    if (typeof value !== 'string' || value.length === 0) {
      throw new McpOperationError(
        'tool_unavailable',
        'MCP environment secret is missing for a configured key.',
      );
    }
    env[key] = value;
  }
  return env;
}

/** Builds configured HTTP headers from this server's declared secrets only. */
export function buildMcpHttpHeaders(
  headerNames: readonly string[],
  secrets: Readonly<Record<string, string>>,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const name of headerNames) {
    if (!HEADER_NAME_PATTERN.test(name)) {
      throw new McpOperationError('invalid_request', 'MCP server header name is invalid.');
    }
    const value = secrets[name];
    if (typeof value !== 'string' || value.length === 0) {
      throw new McpOperationError('tool_unavailable', 'MCP header secret is missing.');
    }
    if (/[\r\n]/.test(value)) {
      throw new McpOperationError('invalid_request', 'MCP server header secret is invalid.');
    }
    headers[name] = value;
  }
  return headers;
}

function parseMcpHttpUrl(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new McpOperationError('invalid_request', 'MCP server URL is invalid.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new McpOperationError('invalid_request', 'MCP server URL must use http or https.');
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new McpOperationError('invalid_request', 'MCP server URL credentials are not allowed.');
  }
  return url;
}

function redactSecretsInText(text: string, secrets: Readonly<Record<string, string>>): string {
  let result = text;
  for (const value of Object.values(secrets)) {
    if (value.length === 0) continue;
    result = result.split(value).join('[redacted]');
  }
  return result;
}

function boundDiagnostic(text: string, secrets: Readonly<Record<string, string>> = {}): string {
  const clean = redactSecretsInText(text.replace(/\s+/g, ' ').trim(), secrets);
  if (clean.length <= MAX_DIAGNOSTIC_LENGTH) return clean;
  return `${clean.slice(0, MAX_DIAGNOSTIC_LENGTH - 1)}…`;
}

function appendStderrDiagnostic(
  base: string,
  stderr: string | undefined,
  secrets: Readonly<Record<string, string>>,
): string {
  if (stderr === undefined || stderr.trim().length === 0) return boundDiagnostic(base, secrets);
  const safeStderr = boundDiagnostic(stderr, secrets);
  return boundDiagnostic(`${base} ${safeStderr}`, secrets);
}

function sanitizeWirePart(value: string): string {
  const replaced = value.replace(/[^A-Za-z0-9_-]/g, '_');
  return replaced.length > 0 ? replaced : '_';
}

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 8);
}

/** Deterministic namespaced wire-safe name for an MCP server tool. */
export function makeMcpWireName(serverId: string, toolName: string): string {
  const serverPart = sanitizeWirePart(serverId).slice(0, 24);
  const toolPart = sanitizeWirePart(toolName).slice(0, 64);
  const serverHash = shortHash(serverId);
  const identity = `${serverId}\u0000${toolName}`;
  const toolHash = shortHash(identity);
  const candidate = `mcp__${serverPart}_${serverHash}__${toolPart}_${toolHash}`;
  return candidate.length <= MAX_TOOL_NAME_HARD_LENGTH
    ? candidate
    : candidate.slice(0, MAX_TOOL_NAME_HARD_LENGTH);
}

function matchesToolFilter(toolName: string, filter: McpServerConfig['filter']): boolean {
  if (filter === undefined) return true;
  if (filter.deny !== undefined && filter.deny.includes(toolName)) return false;
  if (filter.allow !== undefined && !filter.allow.includes(toolName)) {
    return false;
  }
  return true;
}

function normalizeToolInfo(raw: unknown): McpToolInfo | null {
  if (!isPlainObject(raw)) return null;
  const rawName = raw.name;
  if (
    typeof rawName !== 'string' ||
    rawName.length === 0 ||
    rawName.length > MAX_TOOL_NAME_HARD_LENGTH
  ) {
    return null;
  }
  const description =
    typeof raw.description === 'string'
      ? raw.description.slice(0, LLM_TOOL_DESCRIPTION_MAX_LENGTH)
      : '';
  const title =
    typeof raw.title === 'string' && raw.title.length > 0
      ? raw.title.slice(0, LLM_LABEL_MAX_LENGTH)
      : undefined;
  const inputSchema =
    raw.inputSchema === undefined
      ? ({ type: 'object', properties: {} } as JsonObject)
      : toJsonObject(raw.inputSchema);
  return {
    name: rawName,
    ...(title !== undefined ? { title } : {}),
    description,
    inputSchema,
  };
}

function boundText(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const full = Buffer.from(text, 'utf8');
  if (full.byteLength <= maxBytes) return { text, truncated: false };
  const markerBytes = Buffer.byteLength(TRUNCATION_MARKER, 'utf8');
  const suffix = markerBytes <= maxBytes ? TRUNCATION_MARKER : '';
  const prefixBudget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  let prefix = full.subarray(0, prefixBudget).toString('utf8');
  while (prefix.length > 0 && Buffer.byteLength(prefix + suffix, 'utf8') > maxBytes) {
    prefix = prefix.slice(0, -1);
  }
  return { text: `${prefix}${suffix}`, truncated: true };
}

function toolErrorResult(callId: string, code: ToolErrorCode, message: string): ToolResult {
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

function toMcpOperationError(error: unknown, fallbackMessage: string): McpOperationError {
  if (error instanceof McpOperationError) return error;
  if (isTimeoutLike(error)) {
    return new McpOperationError('tool_timeout', 'MCP operation timed out.');
  }
  if (error instanceof McpError) {
    if (error.code === ErrorCode.InvalidParams) {
      return new McpOperationError('invalid_request', 'MCP request was invalid.');
    }
    if (error.code === ErrorCode.MethodNotFound) {
      return new McpOperationError('unsupported', 'MCP method is not supported.');
    }
    return new McpOperationError('tool_unavailable', fallbackMessage);
  }
  return new McpOperationError('tool_unavailable', fallbackMessage);
}

function isTransportHandle(value: Transport | McpTransportHandle): value is McpTransportHandle {
  return typeof value === 'object' && value !== null && 'transport' in value;
}

function createDefaultTransport(request: McpTransportRequest): McpTransportHandle {
  if (request.transport === 'stdio') {
    const transport = new StdioClientTransport({
      command: request.command,
      args: [...request.args],
      env: { ...request.env },
      ...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
      stderr: 'pipe',
      maxBufferSize: MAX_STDIO_BUFFER_BYTES,
    });
    let stderr = '';
    const stderrStream = transport.stderr;
    if (stderrStream !== null) {
      stderrStream.on('data', (chunk: unknown) => {
        let text: string;
        if (typeof chunk === 'string') text = chunk;
        else if (Buffer.isBuffer(chunk)) text = chunk.toString('utf8');
        else text = String(chunk);
        const next = `${stderr}${text}`;
        stderr = next.length > MAX_STDIO_STDERR_BYTES ? next.slice(-MAX_STDIO_STDERR_BYTES) : next;
      });
    }
    return {
      transport,
      getStderrDiagnostic: () => (stderr.length > 0 ? stderr : undefined),
    };
  }
  const transport = new StreamableHTTPClientTransport(request.url, {
    requestInit: { headers: { ...request.headers } },
    ...(request.fetch !== undefined ? { fetch: request.fetch } : {}),
  });
  return { transport };
}

async function runTimed<T>(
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

function checkJsonArgumentBounds(value: JsonObject, maxBytes: number): McpOperationError | null {
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return new McpOperationError('invalid_request', 'MCP tool arguments are not valid JSON.');
  }
  if (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
    return new McpOperationError('too_large', 'MCP tool arguments exceed the size limit.');
  }
  const counter = { nodes: 0 };
  const bounded = (() => {
    const visit = (entry: unknown, depth: number): boolean => {
      counter.nodes += 1;
      if (depth > 16 || counter.nodes > 2048) return false;
      if (Array.isArray(entry)) return entry.every((child) => visit(child, depth + 1));
      if (isPlainObject(entry)) {
        return Object.values(entry).every((child) => visit(child, depth + 1));
      }
      return true;
    };
    return visit(value, 0);
  })();
  if (!bounded) {
    return new McpOperationError('invalid_request', 'MCP tool arguments exceed the depth limit.');
  }
  return null;
}

function firstValidationMessage(validate: ValidateFunction): string {
  const first = validate.errors?.[0];
  if (first === undefined) return 'arguments do not match the tool schema';
  const path = first.instancePath.length > 0 ? first.instancePath.slice(0, 128) : '/';
  const message = first.message?.slice(0, 128) ?? 'schema mismatch';
  return `${path}: ${message}`;
}

/** Maps an MCP tools/call result into a bounded protocol ToolResult. */
// eslint-disable-next-line sonarjs/cognitive-complexity
export function mapMcpCallResult(
  rawResult: unknown,
  options: McpCallResultMappingOptions,
): ToolResult {
  if (!isPlainObject(rawResult) || !Array.isArray(rawResult.content)) {
    return toolErrorResult(options.callId, 'internal', 'MCP server returned a malformed result.');
  }
  const maxResultBytes = Math.max(1, options.maxResultBytes);
  const maxImageBytes = Math.min(
    Math.max(1, options.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES),
    MAX_IMAGE_BASE64_LENGTH,
  );
  const pieces: string[] = [];
  let image: ToolResult['image'];
  let truncated = false;
  let processed = 0;
  for (const item of rawResult.content) {
    processed += 1;
    if (processed > MAX_TOOL_CONTENT_ITEMS) {
      truncated = true;
      break;
    }
    if (!isPlainObject(item)) {
      pieces.push('[unsupported content item]');
      truncated = true;
      continue;
    }
    const itemType = typeof item.type === 'string' ? item.type.slice(0, 64) : 'unknown';
    if (itemType === 'text') {
      const text = typeof item.text === 'string' ? item.text : '';
      if (Buffer.byteLength(text, 'utf8') > maxResultBytes) {
        truncated = true;
        pieces.push(text.slice(0, maxResultBytes + 1));
      } else {
        pieces.push(text);
      }
    } else if (itemType === 'image') {
      const data = typeof item.data === 'string' ? item.data : '';
      const mimeType = typeof item.mimeType === 'string' ? item.mimeType.slice(0, 128) : 'image/*';
      if (options.vision === true && image === undefined && data.length <= maxImageBytes) {
        image = { dataBase64: data, mimeType };
      } else {
        pieces.push(`[image: ${mimeType}, ${data.length} base64 chars]`);
      }
    } else if (itemType === 'audio') {
      const data = typeof item.data === 'string' ? item.data : '';
      const mimeType = typeof item.mimeType === 'string' ? item.mimeType.slice(0, 128) : 'audio/*';
      pieces.push(`[audio: ${mimeType}, ${data.length} base64 chars]`);
    } else if (itemType === 'resource') {
      const resource = isPlainObject(item.resource) ? item.resource : {};
      const uri = typeof resource.uri === 'string' ? resource.uri.slice(0, 512) : 'unknown';
      const mimeType = typeof resource.mimeType === 'string' ? resource.mimeType.slice(0, 128) : '';
      if (typeof resource.text === 'string') {
        let text = resource.text;
        if (Buffer.byteLength(text, 'utf8') > maxResultBytes) {
          truncated = true;
          text = text.slice(0, maxResultBytes + 1);
        }
        const mimeSuffix = mimeType.length > 0 ? ` ${mimeType}` : '';
        pieces.push(`[resource ${uri}${mimeSuffix}]\n${text}`);
      } else if (typeof resource.blob === 'string') {
        pieces.push(
          `[resource ${uri}: ${mimeType || 'binary'}, ${resource.blob.length} base64 chars]`,
        );
      } else {
        pieces.push(`[resource ${uri}: ${mimeType || 'unknown'}]`);
      }
    } else if (itemType === 'resource_link') {
      const uri = typeof item.uri === 'string' ? item.uri.slice(0, 512) : 'unknown';
      const name = typeof item.name === 'string' ? item.name.slice(0, 128) : 'resource';
      pieces.push(`[resource link: ${name} ${uri}]`);
    } else {
      pieces.push(`[unsupported content: ${itemType}]`);
    }
  }
  let text = pieces.join('\n\n');
  if (text.length === 0 && rawResult.structuredContent !== undefined) {
    try {
      text = JSON.stringify(rawResult.structuredContent);
    } catch {
      return toolErrorResult(
        options.callId,
        'internal',
        'MCP server returned invalid structured content.',
      );
    }
  }
  const bounded = boundText(text, maxResultBytes);
  if (bounded.truncated) truncated = true;
  const isError = rawResult.isError === true;
  return {
    callId: options.callId,
    content: bounded.text,
    isError,
    ...(truncated ? { truncated: true } : {}),
    ...(image !== undefined ? { image } : {}),
  };
}

export class McpManager {
  private readonly servers = new Map<string, ServerState>();
  private readonly wireBindings = new Map<string, McpWireToolBinding>();
  private readonly ajv: Ajv;
  private readonly transportFactory: McpTransportFactory;
  private readonly fetchPort: McpFetch | undefined;
  private readonly now: () => number;
  private readonly timers: McpTimerPort;
  private readonly reportError: ((error: unknown, context: string) => void) | undefined;
  private readonly maxProcesses: number;
  private readonly maxServers: number;
  private readonly startupTimeoutMs: number;
  private readonly callTimeoutMs: number;
  private readonly catalogTtlMs: number;
  private readonly maxToolsPerServer: number;
  private readonly maxResultBytes: number;
  private readonly maxRestartAttempts: number;
  private readonly maxImageBytes: number;
  private readonly maxArgumentBytes: number;
  private readonly maxCatalogPages: number;
  private shuttingDown = false;

  constructor(options: McpManagerOptions = {}) {
    this.maxProcesses = clampInt(options.maxProcesses, DEFAULT_MAX_PROCESSES, 1, 64);
    this.maxServers = clampInt(options.maxServers, DEFAULT_MAX_SERVERS, 1, 256);
    this.startupTimeoutMs = clampInt(
      options.startupTimeoutMs,
      DEFAULT_STARTUP_TIMEOUT_MS,
      1,
      120_000,
    );
    this.callTimeoutMs = clampInt(options.callTimeoutMs, DEFAULT_CALL_TIMEOUT_MS, 1, 120_000);
    this.catalogTtlMs = clampInt(options.catalogTtlMs, DEFAULT_CATALOG_TTL_MS, 0, 86_400_000);
    this.maxToolsPerServer = clampInt(
      options.maxToolsPerServer,
      MAX_CATALOG_HARD_LIMIT,
      1,
      MAX_CATALOG_HARD_LIMIT,
    );
    this.maxResultBytes = clampInt(
      options.maxResultBytes,
      LLM_TOOL_RESULT_MAX_LENGTH,
      1,
      1_000_000,
    );
    this.maxRestartAttempts = clampInt(
      options.maxRestartAttempts,
      DEFAULT_MAX_RESTART_ATTEMPTS,
      0,
      10,
    );
    this.maxImageBytes = clampInt(
      options.maxImageBytes,
      DEFAULT_MAX_IMAGE_BYTES,
      1,
      MAX_IMAGE_BASE64_LENGTH,
    );
    this.maxArgumentBytes = clampInt(
      options.maxArgumentBytes,
      DEFAULT_MAX_ARGUMENT_BYTES,
      1,
      1_000_000,
    );
    this.maxCatalogPages = clampInt(options.maxCatalogPages, DEFAULT_MAX_CATALOG_PAGES, 1, 64);
    this.fetchPort = options.fetch;
    this.now = options.now ?? (() => Date.now());
    this.timers = options.timers ?? defaultTimers();
    this.reportError = options.reportError;
    this.transportFactory =
      options.transportFactory ?? ((request) => createDefaultTransport(request));
    this.ajv = new Ajv({
      allErrors: false,
      strict: false,
      validateFormats: false,
      validateSchema: false,
      logger: false,
    });
  }

  /** Adds or replaces a server configuration. Replacing a server closes its connection and
   * resets its catalog/restart counters. */
  async upsertServer(entry: McpServerEntry): Promise<void> {
    if (this.shuttingDown) {
      throw new McpOperationError('tool_unavailable', 'MCP manager is shut down.');
    }
    const config = cloneMcpServerConfig(entry.config);
    if (config.id.length === 0) {
      throw new McpOperationError('invalid_request', 'MCP server id is required.');
    }
    const existing = this.servers.get(config.id);
    if (existing === undefined && this.servers.size >= this.maxServers) {
      throw new McpOperationError('too_large', 'MCP server limit reached.');
    }
    if (existing !== undefined) {
      this.removeBindingsFor(existing);
      await this.closeConnection(existing, true);
    }
    const secrets = isolateSecrets(config, entry.secrets);
    const state: ServerState = {
      config,
      secrets,
      secretPresence: deriveSecretPresence(config, secrets, entry.secretPresence),
      status: config.enabled ? 'unknown' : 'disabled',
      connection: null,
      connecting: null,
      tools: [],
      bindingsByWire: new Map(),
      bindingsByTool: new Map(),
      validatorsByTool: new Map(),
      catalogRefreshedAt: null,
      catalogRefreshedAtMs: null,
      catalogStale: false,
      restartAttempts: 0,
      startAttempted: false,
      lastUsedAt: this.now(),
      catalogPromise: null,
    };
    this.servers.set(config.id, state);
  }

  /** Removes a server, closes its connection and drops its cached catalog. */
  async removeServer(serverId: string): Promise<void> {
    const state = this.servers.get(serverId);
    if (state === undefined) return;
    this.removeBindingsFor(state);
    this.servers.delete(serverId);
    await this.closeConnection(state, true);
    state.tools = [];
    state.catalogStale = false;
    state.catalogRefreshedAt = null;
    state.catalogRefreshedAtMs = null;
  }

  /** Closes all server connections and clears cached server state. Idempotent. */
  async shutdown(): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    const states = [...this.servers.values()];
    this.servers.clear();
    this.wireBindings.clear();
    await Promise.all(states.map((state) => this.closeConnection(state, true)));
  }

  /** Returns a non-secret runtime status snapshot for one server. */
  getStatus(serverId: string): McpServerRuntimeStatus | undefined {
    const state = this.servers.get(serverId);
    if (state === undefined) return undefined;
    return {
      serverId,
      status: state.status,
      ...(state.diagnostic !== undefined ? { diagnostic: state.diagnostic } : {}),
      catalogStale: state.catalogStale,
      toolCount: state.tools.length,
      restartAttempts: state.restartAttempts,
      connected: state.connection !== null && !state.connection.closed,
    };
  }

  /** Returns a non-secret settings snapshot for one server. */
  getSnapshot(serverId: string): McpServerSnapshot | undefined {
    const state = this.servers.get(serverId);
    if (state === undefined) return undefined;
    const config = state.config;
    const base = {
      id: config.id,
      label: config.label,
      enabled: config.enabled,
      ...(config.filter !== undefined
        ? {
            filter: {
              ...(config.filter.allow !== undefined ? { allow: [...config.filter.allow] } : {}),
              ...(config.filter.deny !== undefined ? { deny: [...config.filter.deny] } : {}),
            },
          }
        : {}),
      status: state.status,
      ...(state.diagnostic !== undefined ? { diagnostic: state.diagnostic } : {}),
      catalogStale: state.catalogStale,
      tools: state.tools.map((tool) => ({
        ...tool,
        ...(tool.title !== undefined ? { title: tool.title } : {}),
        inputSchema: toJsonObject(tool.inputSchema),
      })),
      secretPresence: { ...state.secretPresence },
    };
    if (config.transport === 'stdio') {
      return {
        ...base,
        transport: 'stdio',
        command: config.command,
        args: [...config.args],
        ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
        envKeys: [...config.envKeys],
      };
    }
    return {
      ...base,
      transport: 'http',
      url: config.url,
      headerNames: [...config.headerNames],
    };
  }

  /** Returns settings snapshots for all configured servers in insertion order. */
  listSnapshots(): McpServerSnapshot[] {
    return [...this.servers.keys()]
      .map((serverId) => this.getSnapshot(serverId))
      .filter((snapshot): snapshot is McpServerSnapshot => snapshot !== undefined);
  }

  /** Refreshes or reads a server's tool catalog. On refresh failure the last known catalog is
   * preserved and marked stale; an unknown server throws not_found. */
  async getCatalog(
    serverId: string,
    options: { refresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<McpServerCatalog> {
    const state = this.requireServer(serverId);
    if (!state.config.enabled) {
      return this.disabledCatalog(state);
    }
    if (options.refresh === true) return this.refreshCatalog(serverId, options);
    const nowMs = this.now();
    if (
      state.catalogRefreshedAtMs !== null &&
      !state.catalogStale &&
      nowMs - state.catalogRefreshedAtMs < this.catalogTtlMs
    ) {
      return {
        serverId,
        tools: this.copyTools(state.tools),
        refreshedAt: state.catalogRefreshedAt ?? new Date(nowMs).toISOString(),
        stale: false,
      };
    }
    return this.refreshCatalog(serverId, options);
  }

  /** Refreshes the tool catalog. A failed refresh keeps the old tools with stale=true. */
  async refreshCatalog(
    serverId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<McpServerCatalog> {
    const state = this.requireServer(serverId);
    if (!state.config.enabled) {
      state.status = 'disabled';
      return this.disabledCatalog(state);
    }
    if (state.catalogPromise !== null) return state.catalogPromise;
    const promise = this.refreshCatalogInternal(state, options.signal);
    state.catalogPromise = promise;
    try {
      return await promise;
    } finally {
      if (state.catalogPromise === promise) state.catalogPromise = null;
    }
  }

  /** Returns the filtered/capped tool list for a server. */
  async listTools(
    serverId: string,
    options: { refresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<McpToolInfo[]> {
    const state = this.requireServer(serverId);
    if (!state.config.enabled) return [];
    const catalog = await this.getCatalog(serverId, options);
    return catalog.tools;
  }

  /** Returns MCP wire tool bindings for a server after ensuring its catalog is available. */
  async discoverWireTools(
    serverId: string,
    options: { refresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<McpWireToolBinding[]> {
    const state = this.requireServer(serverId);
    if (!state.config.enabled) return [];
    await this.getCatalog(serverId, options);
    return [...state.bindingsByWire.values()];
  }

  /** Returns wire bindings for all servers (or a subset) in insertion order. */
  async listWireTools(
    serverIds?: readonly string[],
    options: { refresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<McpWireToolBinding[]> {
    const ids = serverIds === undefined ? [...this.servers.keys()] : [...serverIds];
    const result: McpWireToolBinding[] = [];
    for (const serverId of ids) {
      const state = this.servers.get(serverId);
      if (state === undefined || !state.config.enabled) continue;
      const bindings = await this.discoverWireTools(serverId, options);
      result.push(...bindings);
    }
    return result;
  }

  /** Resolves a namespaced wire name to its source server tool binding. */
  resolveWireName(wireName: string): McpWireToolBinding | undefined {
    return this.wireBindings.get(wireName);
  }

  /** Calls a tool by its namespaced wire name using the reverse binding map. */
  async callWireTool(
    wireName: string,
    args: JsonValue,
    options: McpCallOptions = {},
  ): Promise<ToolResult> {
    const binding = this.wireBindings.get(wireName);
    if (binding === undefined) {
      return toolErrorResult(options.callId ?? '', 'not_found', 'MCP tool was not found.');
    }
    return this.callTool(binding.serverId, binding.toolName, args, options);
  }

  /** Discovers (if needed), validates arguments and calls a tool, returning a bounded ToolResult. */
  // eslint-disable-next-line sonarjs/cognitive-complexity
  async callTool(
    serverId: string,
    toolName: string,
    args: JsonValue,
    options: McpCallOptions = {},
  ): Promise<ToolResult> {
    const callId = options.callId ?? '';
    const fail = (code: ToolErrorCode, message: string): ToolResult =>
      toolErrorResult(callId, code, message);
    try {
      const state = this.requireServer(serverId);
      if (!state.config.enabled) return fail('tool_unavailable', 'MCP server is disabled.');
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        return fail('invalid_request', 'MCP tool arguments must be an object.');
      }
      const argsError = checkJsonArgumentBounds(args, this.maxArgumentBytes);
      if (argsError !== null) return fail(argsError.code, argsError.message);
      const existing = state.bindingsByTool.get(toolName);
      const mustRefresh =
        existing === undefined ||
        state.catalogStale ||
        state.catalogRefreshedAtMs === null ||
        this.now() - state.catalogRefreshedAtMs >= this.catalogTtlMs;
      if (mustRefresh) {
        await this.refreshCatalog(serverId, {
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
        });
        const refreshed = state.bindingsByTool.get(toolName);
        if (refreshed === undefined && !(existing !== undefined && state.catalogStale)) {
          return fail('not_found', 'MCP tool was not found.');
        }
      }
      const validationError = this.validateArguments(state, toolName, args);
      if (validationError !== null) return fail('invalid_request', validationError);
      const connection = await this.ensureConnection(state);
      const timeoutMs = clampInt(options.timeoutMs, this.callTimeoutMs, 1, 120_000);
      connection.inflight += 1;
      connection.lastUsedAt = this.now();
      state.lastUsedAt = connection.lastUsedAt;
      try {
        const rawResult = await runTimed(
          (signal) =>
            connection.client.callTool({ name: toolName, arguments: args }, undefined, {
              signal,
              timeout: timeoutMs,
              maxTotalTimeout: timeoutMs,
            }),
          timeoutMs,
          'MCP tool call timed out.',
          this.timers,
          options.signal,
        );
        return mapMcpCallResult(rawResult, {
          callId,
          maxResultBytes: this.maxResultBytes,
          ...(options.vision !== undefined ? { vision: options.vision } : {}),
          maxImageBytes: this.maxImageBytes,
        });
      } catch (error) {
        if (isTimeoutLike(error)) {
          state.status = 'failed';
          state.diagnostic = boundDiagnostic('MCP tool call timed out.', state.secrets);
          await this.closeConnection(state, true);
          return fail('tool_timeout', 'MCP tool call timed out.');
        }
        const failure = toMcpOperationError(error, 'MCP tool call failed.');
        state.status = 'failed';
        state.diagnostic = appendStderrDiagnostic(
          failure.message,
          connection.getStderrDiagnostic?.(),
          state.secrets,
        );
        await this.closeConnection(state, true);
        if (failure.code === 'invalid_request') return fail('invalid_request', failure.message);
        if (failure.code === 'unsupported') return fail('unsupported', failure.message);
        return fail(failure.code, failure.message);
      } finally {
        connection.inflight = Math.max(0, connection.inflight - 1);
        connection.lastUsedAt = this.now();
      }
    } catch (error) {
      if (error instanceof McpOperationError) return fail(error.code, error.message);
      this.reportError?.(error, `mcp:call:${serverId}`);
      return fail('internal', 'MCP tool call failed.');
    }
  }

  private requireServer(serverId: string): ServerState {
    if (this.shuttingDown) {
      throw new McpOperationError('tool_unavailable', 'MCP manager is shut down.');
    }
    const state = this.servers.get(serverId);
    if (state === undefined) {
      throw new McpOperationError('not_found', 'MCP server was not found.');
    }
    return state;
  }

  private copyTools(tools: readonly McpToolInfo[]): McpToolInfo[] {
    return tools.map((tool) => ({
      ...tool,
      ...(tool.title !== undefined ? { title: tool.title } : {}),
      inputSchema: toJsonObject(tool.inputSchema),
    }));
  }

  private disabledCatalog(state: ServerState): McpServerCatalog {
    return {
      serverId: state.config.id,
      tools: [],
      refreshedAt: state.catalogRefreshedAt ?? new Date(this.now()).toISOString(),
      stale: state.catalogStale,
    };
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity
  private async refreshCatalogInternal(
    state: ServerState,
    signal: AbortSignal | undefined,
  ): Promise<McpServerCatalog> {
    try {
      const connection = await this.ensureConnection(state);
      const tools: McpToolInfo[] = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      let pages = 0;
      let truncated = false;
      for (;;) {
        if (pages >= this.maxCatalogPages) {
          if (cursor !== undefined) truncated = true;
          break;
        }
        const currentCursor = cursor;
        const page = await runTimed(
          (requestSignal) =>
            connection.client.listTools(
              currentCursor === undefined ? undefined : { cursor: currentCursor },
              {
                signal: requestSignal,
                timeout: this.callTimeoutMs,
                maxTotalTimeout: this.callTimeoutMs,
              },
            ),
          this.callTimeoutMs,
          'MCP tool discovery timed out.',
          this.timers,
          signal,
        );
        pages += 1;
        for (const raw of page.tools) {
          if (tools.length >= this.maxToolsPerServer) {
            truncated = true;
            break;
          }
          const info = normalizeToolInfo(raw);
          if (info === null) continue;
          if (!matchesToolFilter(info.name, state.config.filter)) continue;
          if (seen.has(info.name)) continue;
          seen.add(info.name);
          tools.push(info);
        }
        const nextCursor = page.nextCursor;
        if (typeof nextCursor !== 'string' || nextCursor.length === 0 || nextCursor === cursor) {
          break;
        }
        if (nextCursor.length > 2048) {
          truncated = true;
          break;
        }
        cursor = nextCursor;
      }
      const refreshedAtMs = this.now();
      const refreshedAt = new Date(refreshedAtMs).toISOString();
      state.tools = tools;
      state.catalogRefreshedAt = refreshedAt;
      state.catalogRefreshedAtMs = refreshedAtMs;
      state.catalogStale = false;
      state.status = 'ready';
      state.diagnostic = truncated ? boundDiagnostic('MCP tool catalog was truncated.') : undefined;
      this.rebuildBindings(state);
      return {
        serverId: state.config.id,
        tools: this.copyTools(tools),
        refreshedAt,
        stale: false,
      };
    } catch (error) {
      const failure = toMcpOperationError(error, 'MCP tool discovery failed.');
      state.catalogStale = true;
      state.status = 'failed';
      const connection = state.connection;
      state.diagnostic = appendStderrDiagnostic(
        failure.message,
        connection?.getStderrDiagnostic?.(),
        state.secrets,
      );
      await this.closeConnection(state, true);
      return {
        serverId: state.config.id,
        tools: this.copyTools(state.tools),
        refreshedAt: state.catalogRefreshedAt ?? new Date(this.now()).toISOString(),
        stale: true,
      };
    }
  }

  private rebuildBindings(state: ServerState): void {
    this.removeBindingsFor(state);
    for (const info of state.tools) {
      let wireName = makeMcpWireName(state.config.id, info.name);
      if (this.wireBindings.has(wireName)) {
        const base = wireName.slice(0, Math.max(1, MAX_TOOL_NAME_HARD_LENGTH - 4));
        let attempt = 2;
        while (this.wireBindings.has(wireName)) {
          wireName = `${base}_${attempt}`.slice(0, MAX_TOOL_NAME_HARD_LENGTH);
          attempt += 1;
        }
      }
      const definition: ToolDefinition = {
        name: wireName,
        description:
          info.description.length > 0
            ? info.description.slice(0, LLM_TOOL_DESCRIPTION_MAX_LENGTH)
            : `MCP tool ${info.name} from ${state.config.id}.`,
        inputSchema: toJsonObject(info.inputSchema),
        source: { kind: 'mcp', serverId: state.config.id },
        group: 'mcp',
        category: 'mcp',
        requiredGrant: 'mcp',
      };
      const binding: McpWireToolBinding = {
        serverId: state.config.id,
        toolName: info.name,
        wireName,
        info,
        definition,
      };
      state.bindingsByWire.set(wireName, binding);
      state.bindingsByTool.set(info.name, binding);
      this.wireBindings.set(wireName, binding);
      const schema = toJsonObject(info.inputSchema);
      delete schema['$schema'];
      delete schema['$id'];
      try {
        const validate = this.ajv.compile(schema);
        state.validatorsByTool.set(info.name, { validate });
      } catch (error) {
        this.reportError?.(error, `mcp:schema:${state.config.id}`);
        state.validatorsByTool.set(info.name, {
          error: 'Tool input schema is unsupported.',
        });
      }
    }
  }

  private removeBindingsFor(state: ServerState): void {
    for (const wireName of state.bindingsByWire.keys()) {
      const existing = this.wireBindings.get(wireName);
      if (existing !== undefined && existing.serverId === state.config.id) {
        this.wireBindings.delete(wireName);
      }
    }
    state.bindingsByWire.clear();
    state.bindingsByTool.clear();
    state.validatorsByTool.clear();
  }

  private validateArguments(state: ServerState, toolName: string, args: JsonValue): string | null {
    const validation = state.validatorsByTool.get(toolName);
    if (validation === undefined) {
      return 'Tool input schema is unavailable.';
    }
    if (validation.error !== undefined) return validation.error;
    const validate = validation.validate;
    if (validate === undefined) return 'Tool input schema is unavailable.';
    if (validate(args) === true) return null;
    return `Invalid MCP tool arguments (${firstValidationMessage(validate)}).`;
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity
  private async ensureConnection(state: ServerState): Promise<ServerConnection> {
    if (this.shuttingDown) {
      throw new McpOperationError('tool_unavailable', 'MCP manager is shut down.');
    }
    if (!state.config.enabled) {
      throw new McpOperationError('tool_unavailable', 'MCP server is disabled.');
    }
    const existing = state.connection;
    if (existing !== null && !existing.closed) {
      existing.lastUsedAt = this.now();
      return existing;
    }
    if (existing !== null && existing.closed) state.connection = null;
    let startPromise = state.connecting;
    if (startPromise === null) {
      if (state.startAttempted) {
        if (state.restartAttempts >= this.maxRestartAttempts) {
          state.status = 'failed';
          state.diagnostic = boundDiagnostic(
            'MCP server restart attempts exhausted.',
            state.secrets,
          );
          throw new McpOperationError('tool_unavailable', state.diagnostic);
        }
        state.restartAttempts += 1;
      } else {
        state.startAttempted = true;
      }
      const created = (async (): Promise<ServerConnection> => {
        await this.reservePoolSlot(state);
        return this.createConnection(state);
      })();
      state.connecting = created;
      startPromise = created;
    }
    try {
      const connection = await startPromise;
      if (
        this.shuttingDown ||
        !state.config.enabled ||
        this.servers.get(state.config.id) !== state
      ) {
        await this.closeLiveConnection(state, connection, true);
        throw new McpOperationError(
          'tool_unavailable',
          this.shuttingDown ? 'MCP manager is shut down.' : 'MCP server is no longer active.',
        );
      }
      state.connection = connection;
      state.status = 'ready';
      state.diagnostic = undefined;
      state.lastUsedAt = this.now();
      connection.lastUsedAt = state.lastUsedAt;
      return connection;
    } catch (error) {
      const failure = toMcpOperationError(error, 'MCP server startup failed.');
      state.status = 'failed';
      state.diagnostic = boundDiagnostic(failure.message, state.secrets);
      throw new McpOperationError(failure.code, state.diagnostic);
    } finally {
      if (state.connecting === startPromise) state.connecting = null;
    }
  }

  private async reservePoolSlot(state: ServerState): Promise<void> {
    const active = [...this.servers.values()].filter(
      (other) =>
        other !== state &&
        ((other.connection !== null && !other.connection.closed) || other.connecting !== null),
    );
    if (active.length < this.maxProcesses) return;
    const evictable = active
      .filter(
        (other) =>
          other.connection !== null &&
          !other.connection.closed &&
          other.connection.inflight === 0 &&
          other.connecting === null,
      )
      .sort(
        (left, right) => (left.connection?.lastUsedAt ?? 0) - (right.connection?.lastUsedAt ?? 0),
      );
    const victim = evictable[0];
    if (victim === undefined) {
      throw new McpOperationError('tool_unavailable', 'MCP connection pool is exhausted.');
    }
    await this.closeConnection(victim, true);
  }

  private createTransportRequest(state: ServerState): McpTransportRequest {
    const config = state.config;
    if (config.transport === 'stdio') {
      return {
        serverId: config.id,
        transport: 'stdio',
        command: config.command,
        args: [...config.args],
        ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
        env: buildMcpStdioEnv(config.envKeys, state.secrets),
      };
    }
    const url = parseMcpHttpUrl(config.url);
    return {
      serverId: config.id,
      transport: 'http',
      url,
      headers: buildMcpHttpHeaders(config.headerNames, state.secrets),
      ...(this.fetchPort !== undefined ? { fetch: this.fetchPort } : {}),
    };
  }

  private async createConnection(state: ServerState): Promise<ServerConnection> {
    const request = this.createTransportRequest(state);
    let createdClient: Client | undefined;
    let createdTransport: Transport | undefined;
    let stderrGetter: (() => string | undefined) | undefined;
    try {
      const connection = await runTimed(
        async (signal) => {
          const produced = await this.transportFactory(request);
          const normalized: McpTransportHandle = isTransportHandle(produced)
            ? produced
            : { transport: produced };
          createdTransport = normalized.transport;
          stderrGetter = normalized.getStderrDiagnostic;
          const client = new Client(
            { name: 'ophinion-daemon', version: '0.1.0' },
            { capabilities: {} },
          );
          createdClient = client;
          const nextConnection: ServerConnection = {
            client,
            transport: normalized.transport,
            ...(normalized.getStderrDiagnostic !== undefined
              ? { getStderrDiagnostic: normalized.getStderrDiagnostic }
              : {}),
            closed: false,
            intentional: false,
            inflight: 0,
            lastUsedAt: this.now(),
          };
          client.onclose = () => {
            this.handleConnectionClosed(state, nextConnection);
          };
          client.onerror = () => {
            this.handleConnectionError(state, nextConnection);
          };
          await client.connect(normalized.transport, {
            signal,
            timeout: this.startupTimeoutMs,
            maxTotalTimeout: this.startupTimeoutMs,
          });
          return nextConnection;
        },
        this.startupTimeoutMs,
        'MCP server startup timed out.',
        this.timers,
      );
      return connection;
    } catch (error) {
      const stderr = stderrGetter?.();
      await this.disposeFailedConnection(createdClient, createdTransport, state);
      const failure = toMcpOperationError(error, 'MCP server startup failed.');
      throw new McpOperationError(
        failure.code,
        appendStderrDiagnostic(failure.message, stderr, state.secrets),
      );
    }
  }

  private async disposeFailedConnection(
    client: Client | undefined,
    transport: Transport | undefined,
    state: ServerState,
  ): Promise<void> {
    if (client !== undefined) {
      try {
        await runTimed(
          () => client.close(),
          Math.min(this.callTimeoutMs, 5000),
          'MCP server close timed out.',
          this.timers,
        );
        return;
      } catch (error) {
        this.reportError?.(error, `mcp:close-failed:${state.config.id}`);
      }
    }
    if (transport !== undefined) {
      try {
        await runTimed(
          () => transport.close(),
          Math.min(this.callTimeoutMs, 5000),
          'MCP transport close timed out.',
          this.timers,
        );
      } catch (error) {
        this.reportError?.(error, `mcp:transport-close-failed:${state.config.id}`);
      }
    }
  }

  private handleConnectionClosed(state: ServerState, connection: ServerConnection): void {
    if (connection.closed) return;
    connection.closed = true;
    if (state.connection === connection) state.connection = null;
    if (connection.intentional || this.shuttingDown) return;
    state.status = 'failed';
    const stderr = connection.getStderrDiagnostic?.();
    state.diagnostic = appendStderrDiagnostic(
      'MCP server connection closed unexpectedly.',
      stderr,
      state.secrets,
    );
  }

  private handleConnectionError(state: ServerState, connection: ServerConnection): void {
    if (connection.intentional || connection.closed || this.shuttingDown) return;
    state.status = 'failed';
    state.diagnostic = appendStderrDiagnostic(
      'MCP server connection error.',
      connection.getStderrDiagnostic?.(),
      state.secrets,
    );
    void this.closeConnection(state, true);
  }

  private async closeConnection(state: ServerState, intentional: boolean): Promise<void> {
    const pending = state.connecting;
    const connection = state.connection;
    state.connection = null;
    if (pending !== null) {
      try {
        const created = await pending;
        await this.closeLiveConnection(state, created, intentional);
      } catch (error) {
        this.reportError?.(error, `mcp:connect-on-close:${state.config.id}`);
      }
    }
    if (connection !== null) {
      await this.closeLiveConnection(state, connection, intentional);
    }
  }

  private async closeLiveConnection(
    state: ServerState,
    connection: ServerConnection,
    intentional: boolean,
  ): Promise<void> {
    connection.intentional = intentional || connection.intentional;
    if (connection.closed) return;
    connection.closed = true;
    try {
      await runTimed(
        () => connection.client.close(),
        Math.min(this.callTimeoutMs, 5000),
        'MCP server close timed out.',
        this.timers,
      );
    } catch (error) {
      this.reportError?.(error, `mcp:close:${state.config.id}`);
      try {
        await runTimed(
          () => connection.transport.close(),
          Math.min(this.callTimeoutMs, 5000),
          'MCP transport close timed out.',
          this.timers,
        );
      } catch (closeError) {
        this.reportError?.(closeError, `mcp:transport-close:${state.config.id}`);
      }
    }
  }
}
