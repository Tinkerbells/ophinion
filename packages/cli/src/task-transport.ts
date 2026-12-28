// Task-mode CLI transport. Managed tasks receive a per-task MCP endpoint URL and bearer token in
// their environment; this module calls tools/call over HTTP JSON-RPC and never touches owner
// runtime files.

import { PROGRAM_TASK_MCP_URL_ENV, PROGRAM_TASK_TOKEN_ENV } from '@ophinion/program';
import { isRecord } from './guards.js';

export const DEFAULT_TASK_REQUEST_TIMEOUT_MS = 10_000;

const MAX_TASK_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_TASK_TOKEN_LENGTH = 4096;
const MESSAGE_MAX_LENGTH = 512;

export type TaskTransportFailureKind =
  | 'configuration'
  | 'unauthorized'
  | 'permission_denied'
  | 'unavailable'
  | 'refused'
  | 'protocol'
  | 'internal';

/** Safe task transport failure: messages never include task tokens or stack traces. */
export class TaskTransportError extends Error {
  readonly kind: TaskTransportFailureKind;
  readonly toolCode: string | undefined;
  readonly domainCode: string | undefined;

  constructor(
    kind: TaskTransportFailureKind,
    message: string,
    options: { toolCode?: string; domainCode?: string } = {},
  ) {
    super(boundTaskMessage(message));
    this.name = 'TaskTransportError';
    this.kind = kind;
    this.toolCode = options.toolCode;
    this.domainCode = options.domainCode;
  }
}

export interface TaskToolResponse {
  readonly result: Record<string, unknown>;
  readonly isError: boolean;
}

export interface TaskCallOptions {
  env: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

interface TaskEndpoint {
  readonly url: URL;
  readonly token: string;
}

const AUTH_CODES: Record<string, true> = {
  unauthorized: true,
  unauthenticated: true,
  invalid_token: true,
  token_revoked: true,
  revoked: true,
  auth_failed: true,
};

const PERMISSION_CODES: Record<string, true> = {
  permission_denied: true,
  forbidden: true,
  not_granted: true,
  core_not_granted: true,
  tool_not_granted: true,
  ungranted: true,
  access_denied: true,
};

const UNAVAILABLE_CODES: Record<string, true> = {
  unavailable: true,
  tool_unavailable: true,
  timeout: true,
  tool_timeout: true,
  deadline_exceeded: true,
  aborted: true,
};

const INTERNAL_CODES: Record<string, true> = {
  internal: true,
  protocol_error: true,
  parse_error: true,
  malformed_response: true,
  invalid_response: true,
};

function boundTaskMessage(message: string): string {
  const singleLine = message.replace(/\s+/g, ' ').trim();
  if (singleLine.length === 0) return 'Task tool call failed';
  if (singleLine.length <= MESSAGE_MAX_LENGTH) return singleLine;
  return `${singleLine.slice(0, MESSAGE_MAX_LENGTH - 3)}...`;
}

/** True when either task-mode marker is present, including empty or partial values. */
export function hasTaskModeEnv(env: NodeJS.ProcessEnv): boolean {
  return Object.hasOwn(env, PROGRAM_TASK_MCP_URL_ENV) || Object.hasOwn(env, PROGRAM_TASK_TOKEN_ENV);
}

/** Classifies a daemon or tool error code into a task failure kind. */
export function createTaskToolFailure(
  code: string,
  message: string,
  domainCode?: string,
): TaskTransportError {
  const normalized = code.trim().toLowerCase();
  const options = {
    toolCode: code.trim().length > 0 ? code.trim() : 'internal',
    ...(domainCode !== undefined && domainCode.trim().length > 0
      ? { domainCode: domainCode.trim() }
      : {}),
  };
  if (AUTH_CODES[normalized] === true)
    return new TaskTransportError('unauthorized', message, options);
  if (PERMISSION_CODES[normalized] === true) {
    return new TaskTransportError('permission_denied', message, options);
  }
  if (UNAVAILABLE_CODES[normalized] === true) {
    return new TaskTransportError('unavailable', message, options);
  }
  if (INTERNAL_CODES[normalized] === true || normalized.length === 0) {
    return new TaskTransportError('internal', message, options);
  }
  return new TaskTransportError('refused', message, options);
}

function resolveTaskEndpoint(env: NodeJS.ProcessEnv): TaskEndpoint {
  const rawUrl = env[PROGRAM_TASK_MCP_URL_ENV];
  const rawToken = env[PROGRAM_TASK_TOKEN_ENV];
  if (
    typeof rawUrl !== 'string' ||
    rawUrl.trim().length === 0 ||
    typeof rawToken !== 'string' ||
    rawToken.trim().length === 0
  ) {
    throw new TaskTransportError(
      'configuration',
      `Task mode requires non-empty ${PROGRAM_TASK_MCP_URL_ENV} and ${PROGRAM_TASK_TOKEN_ENV}`,
    );
  }
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new TaskTransportError(
      'configuration',
      `Task mode endpoint in ${PROGRAM_TASK_MCP_URL_ENV} is invalid`,
    );
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new TaskTransportError(
      'configuration',
      `Task mode endpoint in ${PROGRAM_TASK_MCP_URL_ENV} must use http or https`,
    );
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new TaskTransportError(
      'configuration',
      `Task mode endpoint in ${PROGRAM_TASK_MCP_URL_ENV} must not include credentials`,
    );
  }
  const token = rawToken.trim();
  if (token.length > MAX_TASK_TOKEN_LENGTH) {
    throw new TaskTransportError(
      'configuration',
      `Task credential in ${PROGRAM_TASK_TOKEN_ENV} is malformed`,
    );
  }
  return { url, token };
}

function redactToken(message: string, token: string): string {
  if (token.length === 0) return message;
  return message.split(token).join('[redacted]');
}

function inferToolErrorCode(message: string): string | undefined {
  const lower = message.toLowerCase();
  if (
    ['permission', 'denied', 'not granted', 'forbidden', 'ungranted'].some((part) =>
      lower.includes(part),
    )
  ) {
    return 'permission_denied';
  }
  if (
    ['unauthorized', 'revoked', 'invalid token', 'credential'].some((part) => lower.includes(part))
  ) {
    return 'unauthorized';
  }
  if (
    ['unavailable', 'timed out', 'timeout', 'deadline', 'aborted'].some((part) =>
      lower.includes(part),
    )
  ) {
    return 'unavailable';
  }
  if (lower.includes('internal')) return 'internal';
  return undefined;
}

function classifyToolErrorText(
  text: string,
  metaErrorCode: string | undefined,
  token: string,
): TaskTransportError {
  const trimmed = text.trim();
  let code = metaErrorCode;
  let message = trimmed;
  if (trimmed.startsWith('[')) {
    const close = trimmed.indexOf(']');
    const candidate = close > 1 && close <= 65 ? trimmed.slice(1, close) : '';
    if (/^[A-Za-z0-9_.-]+$/.test(candidate)) {
      code = code ?? candidate;
      message = trimmed.slice(close + 1).trim();
    }
  }
  const resolvedMessage = message.length > 0 ? message : 'Task tool call failed';
  const resolvedCode = code ?? inferToolErrorCode(resolvedMessage) ?? 'internal';
  return createTaskToolFailure(resolvedCode, redactToken(resolvedMessage, token));
}

function metaErrorCode(result: Record<string, unknown>): string | undefined {
  const meta = result['_meta'];
  if (!isRecord(meta)) return undefined;
  const ophinion = meta['ophinion'];
  if (!isRecord(ophinion)) return undefined;
  const errorCode = ophinion['errorCode'];
  return typeof errorCode === 'string' && errorCode.trim().length > 0
    ? errorCode.trim()
    : undefined;
}

function statusFailure(status: number): TaskTransportError | null {
  if (status === 401) {
    return new TaskTransportError('unauthorized', 'Task endpoint rejected the task credential', {
      toolCode: 'unauthorized',
    });
  }
  if (status === 403) {
    return new TaskTransportError('permission_denied', 'Task endpoint refused this operation', {
      toolCode: 'permission_denied',
    });
  }
  if (status === 400) {
    return new TaskTransportError('protocol', 'Task endpoint rejected the request body', {
      toolCode: 'protocol_error',
    });
  }
  if (status >= 500) {
    return new TaskTransportError('internal', `Task endpoint failed with HTTP ${status}`, {
      toolCode: 'internal',
    });
  }
  if (status < 200 || status >= 300) {
    return new TaskTransportError('unavailable', `Task endpoint is unavailable (HTTP ${status})`);
  }
  return null;
}

async function postTaskRequest(
  endpoint: TaskEndpoint,
  requestId: number,
  toolName: string,
  args: Record<string, unknown>,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const response = await fetchImpl(endpoint.url.toString(), {
      method: 'POST',
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${endpoint.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: requestId,
        method: 'tools/call',
        params: { name: toolName, arguments: args },
      }),
      signal: controller.signal,
    });
    const failure = statusFailure(response.status);
    if (failure !== null) throw failure;
    return await response.text();
  } catch (error) {
    if (error instanceof TaskTransportError) throw error;
    const timedOut = controller.signal.aborted;
    throw new TaskTransportError(
      'unavailable',
      timedOut ? 'Task endpoint request timed out' : 'Task endpoint is unavailable',
    );
  } finally {
    clearTimeout(timer);
  }
}

function parseEnvelopeText(text: string, token: string): Record<string, unknown> {
  if (Buffer.byteLength(text, 'utf8') > MAX_TASK_RESPONSE_BYTES) {
    throw new TaskTransportError('protocol', 'Task endpoint response is too large', {
      toolCode: 'protocol_error',
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new TaskTransportError('protocol', 'Task endpoint returned malformed JSON', {
      toolCode: 'protocol_error',
    });
  }
  if (!isRecord(parsed)) {
    throw new TaskTransportError('protocol', 'Task endpoint returned a malformed response', {
      toolCode: 'protocol_error',
    });
  }
  if (parsed['error'] !== undefined) {
    const rawError = parsed['error'];
    const rawMessage =
      isRecord(rawError) && typeof rawError['message'] === 'string'
        ? rawError['message']
        : 'Task endpoint rejected the request';
    throw new TaskTransportError('protocol', redactToken(rawMessage, token), {
      toolCode: 'protocol_error',
    });
  }
  return parsed;
}

function parseToolContent(
  toolText: string,
  isError: boolean,
  metaCode: string | undefined,
  token: string,
): TaskToolResponse {
  let value: unknown;
  try {
    value = JSON.parse(toolText);
  } catch {
    value = undefined;
  }
  if (isRecord(value)) {
    if (isError && value['ok'] !== false) {
      const rawMessage = value['message'];
      const message =
        typeof rawMessage === 'string' ? redactToken(rawMessage, token) : 'Task tool call failed';
      throw createTaskToolFailure(metaCode ?? 'internal', message);
    }
    return { result: value, isError };
  }
  if (isError) throw classifyToolErrorText(toolText, metaCode, token);
  throw new TaskTransportError('protocol', 'Task tool returned malformed result content', {
    toolCode: 'protocol_error',
  });
}

function parseTaskResponse(text: string, token: string): TaskToolResponse {
  const parsed = parseEnvelopeText(text, token);
  const result = parsed['result'];
  if (!isRecord(result) || !Array.isArray(result['content'])) {
    throw new TaskTransportError('protocol', 'Task endpoint returned a malformed result', {
      toolCode: 'protocol_error',
    });
  }
  const first = result['content'].find(
    (entry): entry is Record<string, unknown> =>
      isRecord(entry) && entry['type'] === 'text' && typeof entry['text'] === 'string',
  );
  if (first === undefined) {
    throw new TaskTransportError('protocol', 'Task endpoint returned no text content', {
      toolCode: 'protocol_error',
    });
  }
  return parseToolContent(
    first['text'] as string,
    result['isError'] === true,
    metaErrorCode(result),
    token,
  );
}

let requestSequence = 0;

/** Calls one MCP tool over the task-scoped HTTP JSON-RPC endpoint. */
export async function callTaskTool(
  toolName: string,
  args: Record<string, unknown>,
  options: TaskCallOptions,
): Promise<TaskToolResponse> {
  const endpoint = resolveTaskEndpoint(options.env);
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TASK_REQUEST_TIMEOUT_MS;
  requestSequence += 1;
  const text = await postTaskRequest(
    endpoint,
    requestSequence,
    toolName,
    args,
    fetchImpl,
    timeoutMs,
  );
  return parseTaskResponse(text, endpoint.token);
}
