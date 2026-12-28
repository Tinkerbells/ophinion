import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { WebSocket } from 'ws';
import type { WebSocketLike } from '@ophinion/client/transport';
import { WebSocketSyncHost } from '@ophinion/client/transport';
import type { LearningClient } from '@ophinion/client/learning';
import { createLearningClient, createProgramOperations } from '@ophinion/client/learning';
import type { ProgramOperations } from '@ophinion/client/learning';
import { SyncRpcError, SyncedStoreRegistry } from '@ophinion/client/sync';
import {
  RUNTIME_PROTOCOL_VERSION,
  RUNTIME_TOKEN_MAX_LENGTH,
  isSupportedRuntimeProtocolVersion,
} from '@ophinion/protocol/runtime/descriptor';
import { isRecord } from './guards.js';

export const DEFAULT_DATA_DIRECTORY_NAME = '.ophinion';

const RUNTIME_DIRECTORY = 'runtime';
const INSTANCE_RECORD_FILE = 'instance.json';
const TOKEN_FILE = 'token';
const MAX_INSTANCE_RECORD_BYTES = 16 * 1024;
const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const PIPE_PREFIX = '\\\\.\\pipe\\';

export type OwnerTransportErrorCode = 'invalid_request' | 'unavailable' | 'unauthorized';

/** Safe transport error: messages never include runtime credentials or use the cause chain. */
export class OwnerTransportError extends Error {
  readonly code: OwnerTransportErrorCode;

  constructor(code: OwnerTransportErrorCode, message: string) {
    super(message);
    this.name = 'OwnerTransportError';
    this.code = code;
  }
}

export interface OwnerRuntimeEndpoint {
  readonly kind: 'unix' | 'pipe';
  readonly path: string;
}

export interface OwnerRuntimeInstance {
  readonly pid: number;
  readonly startedAt: string;
  readonly endpoint: OwnerRuntimeEndpoint;
  readonly protocolVersion: number;
  readonly serverVersion: string;
  readonly desktopManaged: boolean;
}

export interface OwnerConnectionOptions {
  dataDir?: string;
  argv?: readonly string[];
  env?: NodeJS.ProcessEnv;
  endpointPath?: string;
  platform?: NodeJS.Platform;
  clientId?: string;
  requestTimeoutMs?: number;
  connectTimeoutMs?: number;
}

export interface OwnerConnection {
  readonly dataDir: string;
  readonly endpoint: OwnerRuntimeEndpoint;
  readonly instance: OwnerRuntimeInstance | undefined;
  readonly host: WebSocketSyncHost;
  readonly registry: SyncedStoreRegistry;
  readonly learning: LearningClient;
  readonly operations: ProgramOperations;
  dispose(): void;
}

function trimmed(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const result = value.trim();
  return result.length > 0 ? result : undefined;
}

/** Returns the last `--data-dir` value from CLI arguments, supporting both flag forms. */
export function parseDataDirArg(argv: readonly string[]): string | undefined {
  let selected: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === undefined) continue;
    if (argument === '--data-dir') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new OwnerTransportError('invalid_request', 'Missing value for --data-dir');
      }
      selected = value;
      index += 1;
      continue;
    }
    if (argument.startsWith('--data-dir=')) {
      const value = argument.slice('--data-dir='.length);
      if (value.trim().length === 0) {
        throw new OwnerTransportError('invalid_request', 'Missing value for --data-dir');
      }
      selected = value;
    }
  }
  return trimmed(selected);
}

/** Resolves the data directory from `--data-dir`, `OPHINION_DATA_DIR`, or the daemon default. */
export function resolveOwnerDataDir(
  options: { dataDir?: string; argv?: readonly string[]; env?: NodeJS.ProcessEnv } = {},
): string {
  const env = options.env ?? process.env;
  const selected =
    trimmed(options.dataDir) ??
    parseDataDirArg(options.argv ?? []) ??
    trimmed(env['OPHINION_DATA_DIR']) ??
    join(homedir(), DEFAULT_DATA_DIRECTORY_NAME);
  if (selected.includes('\0')) {
    throw new OwnerTransportError('invalid_request', 'Data directory path is invalid');
  }
  return resolve(selected);
}

async function readBoundedFile(
  filePath: string,
  maxBytes: number,
  notFoundMessage: string,
  invalidMessage: string,
): Promise<string> {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let handle;
  try {
    handle = await open(filePath, flags);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new OwnerTransportError('unavailable', notFoundMessage);
    }
    throw new OwnerTransportError('unavailable', invalidMessage);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new OwnerTransportError('unavailable', invalidMessage);
    const text = await handle.readFile({ encoding: 'utf8' });
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new OwnerTransportError('unavailable', invalidMessage);
    }
    return text;
  } catch (error) {
    if (error instanceof OwnerTransportError) throw error;
    throw new OwnerTransportError('unavailable', invalidMessage);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function parseRuntimeInstance(text: string): OwnerRuntimeInstance {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new OwnerTransportError('unavailable', 'Daemon instance record is invalid');
  }
  if (!isRecord(value)) {
    throw new OwnerTransportError('unavailable', 'Daemon instance record is invalid');
  }
  const { pid, startedAt, endpoint, protocolVersion, serverVersion, desktopManaged } = value;
  if (
    typeof pid !== 'number' ||
    !Number.isSafeInteger(pid) ||
    pid < 1 ||
    typeof startedAt !== 'string' ||
    startedAt.length === 0 ||
    typeof protocolVersion !== 'number' ||
    !Number.isSafeInteger(protocolVersion) ||
    protocolVersion < 1 ||
    typeof serverVersion !== 'string' ||
    serverVersion.length === 0 ||
    typeof desktopManaged !== 'boolean' ||
    !isRecord(endpoint)
  ) {
    throw new OwnerTransportError('unavailable', 'Daemon instance record is invalid');
  }
  const kind = endpoint.kind;
  const path = endpoint.path;
  if (
    (kind !== 'unix' && kind !== 'pipe') ||
    typeof path !== 'string' ||
    path.length === 0 ||
    path.includes('\0')
  ) {
    throw new OwnerTransportError('unavailable', 'Daemon instance record is invalid');
  }
  if (!isSupportedRuntimeProtocolVersion(protocolVersion)) {
    throw new OwnerTransportError(
      'unavailable',
      `Daemon runtime protocol version ${protocolVersion} is not supported by this CLI`,
    );
  }
  return {
    pid,
    startedAt,
    endpoint: { kind, path },
    protocolVersion,
    serverVersion,
    desktopManaged,
  };
}

/** Reads `<dataDir>/runtime/instance.json` and returns its validated endpoint and record. */
export async function resolveOwnerEndpoint(
  dataDir: string,
  options: Pick<OwnerConnectionOptions, 'endpointPath' | 'env'> = {},
): Promise<{ endpoint: OwnerRuntimeEndpoint; instance: OwnerRuntimeInstance | undefined }> {
  const env = options.env ?? process.env;
  const override = trimmed(options.endpointPath ?? env['OPHINION_DAEMON_ENDPOINT']);
  if (override !== undefined) {
    return {
      endpoint: {
        kind: override.startsWith(PIPE_PREFIX) ? 'pipe' : 'unix',
        path: override,
      },
      instance: undefined,
    };
  }
  const instancePath = join(dataDir, RUNTIME_DIRECTORY, INSTANCE_RECORD_FILE);
  const text = await readBoundedFile(
    instancePath,
    MAX_INSTANCE_RECORD_BYTES,
    'Daemon is unavailable: runtime instance record is missing',
    'Daemon instance record is invalid',
  );
  const instance = parseRuntimeInstance(text);
  return { endpoint: instance.endpoint, instance };
}

/**
 * Reads `<dataDir>/runtime/token` read-only. Never creates or rotates the token and rejects
 * group/world-accessible token files on POSIX platforms.
 */
export async function readOwnerToken(
  dataDir: string,
  options: { platform?: NodeJS.Platform } = {},
): Promise<string> {
  const platform = options.platform ?? process.platform;
  const tokenPath = join(dataDir, RUNTIME_DIRECTORY, TOKEN_FILE);
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let handle;
  try {
    handle = await open(tokenPath, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new OwnerTransportError('unauthorized', 'Runtime token is unavailable');
    }
    throw new OwnerTransportError('unauthorized', 'Runtime token could not be read');
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new OwnerTransportError('unauthorized', 'Runtime token path is not a regular file');
    }
    if (platform !== 'win32' && (info.mode & 0o077) !== 0) {
      throw new OwnerTransportError(
        'unauthorized',
        'Runtime token file permissions allow non-owner access',
      );
    }
    const text = await handle.readFile({ encoding: 'utf8' });
    const token = text.trim();
    if (token.length === 0 || token.length > RUNTIME_TOKEN_MAX_LENGTH) {
      throw new OwnerTransportError('unauthorized', 'Runtime token is malformed');
    }
    return token;
  } catch (error) {
    if (error instanceof OwnerTransportError) throw error;
    throw new OwnerTransportError('unauthorized', 'Runtime token could not be read');
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function endpointWebSocketUrl(endpoint: OwnerRuntimeEndpoint): string {
  return `ws+unix://${endpoint.path}`;
}

function rawDataToText(data: unknown): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data as Uint8Array[]).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return String(data);
}

/** Adapts the Node `ws` event API to the browser-like WebSocket surface used by the client. */
class NodeWebSocketLike implements WebSocketLike {
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  private readonly socket: WebSocket;

  constructor(socket: WebSocket) {
    this.socket = socket;
    socket.on('open', () => this.onopen?.({ type: 'open' }));
    socket.on('message', (data) => this.onmessage?.({ data: rawDataToText(data) }));
    socket.on('error', (error) => this.onerror?.(error));
    socket.on('close', (code, reason) => {
      this.onclose?.({ type: 'close', code, reason: reason.toString() });
    });
  }

  send(data: string): void {
    this.socket.send(data);
  }

  close(code?: number, reason?: string): void {
    this.socket.close(code, reason);
  }
}

function createWebSocketFactory() {
  return (url: string): WebSocketLike => new NodeWebSocketLike(new WebSocket(url));
}

function classifyConnectionFailure(error: unknown): OwnerTransportError {
  if (error instanceof SyncRpcError) {
    if (error.envelope.code === 'unauthorized') {
      return new OwnerTransportError(
        'unauthorized',
        'Daemon rejected the local runtime credential',
      );
    }
    if (error.envelope.code === 'unsupported') {
      return new OwnerTransportError(
        'unavailable',
        `Daemon runtime protocol version ${RUNTIME_PROTOCOL_VERSION} is required`,
      );
    }
  }
  return new OwnerTransportError('unavailable', 'Daemon runtime is unavailable');
}

async function openAuthenticatedHost(options: {
  url: string;
  token: string;
  clientId: string;
  requestTimeoutMs: number;
  connectTimeoutMs: number;
}): Promise<WebSocketSyncHost> {
  let lastError: unknown;
  let settled = false;
  const lifecycle: { offStatus?: () => void; timer?: NodeJS.Timeout } = {};
  let resolveOutcome!: (error: OwnerTransportError | null) => void;
  const outcome = new Promise<OwnerTransportError | null>((resolveOutcomePromise) => {
    resolveOutcome = resolveOutcomePromise;
  });
  const finish = (error: OwnerTransportError | null): void => {
    if (settled) return;
    settled = true;
    clearTimeout(lifecycle.timer);
    lifecycle.offStatus?.();
    resolveOutcome(error);
  };

  let host: WebSocketSyncHost;
  try {
    host = new WebSocketSyncHost({
      url: options.url,
      token: options.token,
      clientId: options.clientId,
      requestTimeoutMs: options.requestTimeoutMs,
      webSocketFactory: createWebSocketFactory(),
      onError: (error) => {
        lastError = error;
      },
    });
  } catch {
    throw new OwnerTransportError('unavailable', 'Daemon runtime is unavailable');
  }

  lifecycle.offStatus = host.addStatusListener((status) => {
    if (status === 'connected') {
      finish(null);
      return;
    }
    if (status === 'closed' || status === 'reconnecting') {
      finish(classifyConnectionFailure(lastError));
    }
  });
  lifecycle.timer = setTimeout(() => {
    finish(new OwnerTransportError('unavailable', 'Daemon did not accept the connection in time'));
  }, options.connectTimeoutMs);
  lifecycle.timer.unref?.();

  if (host.status === 'connected') finish(null);
  else if (host.status === 'closed' || host.status === 'reconnecting') {
    finish(classifyConnectionFailure(lastError));
  }

  const failure = await outcome;
  if (failure !== null) {
    host.dispose();
    throw failure;
  }
  return host;
}

/**
 * Connects to the owner-mode daemon over its local IPC WebSocket endpoint. Never starts, stops or
 * creates daemon files; use the returned connection for program operations and dispose it after.
 */
export async function createOwnerConnection(
  options: OwnerConnectionOptions = {},
): Promise<OwnerConnection> {
  const dataDir = resolveOwnerDataDir(options);
  const { endpoint, instance } = await resolveOwnerEndpoint(dataDir, options);
  const token = await readOwnerToken(dataDir, options);
  const host = await openAuthenticatedHost({
    url: endpointWebSocketUrl(endpoint),
    token,
    clientId: options.clientId ?? 'ophinion-cli',
    requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    connectTimeoutMs: options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
  });
  const registry = new SyncedStoreRegistry({ host });
  const learning = createLearningClient({
    host,
    clientId: options.clientId ?? 'ophinion-cli',
    registry,
  });
  const operations = createProgramOperations({ host, learning });
  return {
    dataDir,
    endpoint,
    instance,
    host,
    registry,
    learning,
    operations,
    dispose: () => {
      learning.dispose();
      registry.clear();
      host.dispose();
    },
  };
}
