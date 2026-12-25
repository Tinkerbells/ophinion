import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, realpath, unlink } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

export type RuntimeEndpointKind = 'unix' | 'pipe';

export interface RuntimeEndpoint {
  readonly kind: RuntimeEndpointKind;
  readonly path: string;
}

const RUNTIME_DIRECTORY = 'runtime';
const DEFAULT_SOCKET_FILE = 'daemon.sock';
const FALLBACK_DIRECTORY_PREFIX = 'ophinion-runtime-';
const ENDPOINT_HASH_LENGTH = 16;
const MAX_UNIX_SOCKET_PATH_BYTES = 100;
const PIPE_PREFIX = '\\\\.\\pipe\\';
const SOCKET_PROBE_TIMEOUT_MS = 250;

export interface ResolveRuntimeEndpointOptions {
  platform?: NodeJS.Platform;
  tmpDir?: string;
}

function endpointHash(canonicalDataDir: string): string {
  return createHash('sha256').update(canonicalDataDir).digest('hex').slice(0, ENDPOINT_HASH_LENGTH);
}

async function canonicalPath(path: string): Promise<string> {
  const resolved = resolve(path);
  try {
    return await realpath(resolved);
  } catch {
    return resolved;
  }
}

export function isNamedPipePath(path: string): boolean {
  return path.startsWith(PIPE_PREFIX);
}

export function unixSocketPathTooLong(path: string): boolean {
  return Buffer.byteLength(path, 'utf8') > MAX_UNIX_SOCKET_PATH_BYTES;
}

export function shortUnixSocketDirectory(
  canonicalDataDir: string,
  tempDir: string = tmpdir(),
): string {
  return join(tempDir, `${FALLBACK_DIRECTORY_PREFIX}${endpointHash(canonicalDataDir)}`);
}

/**
 * Resolves the local IPC endpoint for a data directory. POSIX uses `<dataDir>/runtime/daemon.sock`
 * unless an explicit path is given; a too-long socket path falls back to an owner-only directory
 * under the system temp directory keyed by a hash of the canonical data directory. Windows uses a
 * named pipe keyed by the same hash.
 */
export async function resolveRuntimeEndpoint(
  dataDir: string,
  requested?: string,
  options: ResolveRuntimeEndpointOptions = {},
): Promise<RuntimeEndpoint> {
  const platform = options.platform ?? process.platform;
  const canonical = await canonicalPath(dataDir);
  const trimmed = requested?.trim();
  if (platform === 'win32') {
    if (trimmed !== undefined && trimmed.length > 0) {
      return {
        kind: 'pipe',
        path: isNamedPipePath(trimmed) ? trimmed : `${PIPE_PREFIX}${trimmed}`,
      };
    }
    return {
      kind: 'pipe',
      path: `${PIPE_PREFIX}ophinion-${endpointHash(canonical)}`,
    };
  }
  const candidate =
    trimmed !== undefined && trimmed.length > 0
      ? resolve(trimmed)
      : join(canonical, RUNTIME_DIRECTORY, DEFAULT_SOCKET_FILE);
  if (!unixSocketPathTooLong(candidate)) return { kind: 'unix', path: candidate };
  const fallback = shortUnixSocketDirectory(canonical, options.tmpDir);
  return { kind: 'unix', path: join(fallback, DEFAULT_SOCKET_FILE) };
}

async function ensureEndpointDirectory(endpoint: RuntimeEndpoint): Promise<void> {
  if (endpoint.kind !== 'unix') return;
  const directory = dirname(endpoint.path);
  let existed = false;
  try {
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error(`Runtime endpoint directory is not a regular directory: ${directory}`);
    }
    existed = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (!existed) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
    return;
  }
  if (basename(directory).startsWith(FALLBACK_DIRECTORY_PREFIX)) {
    await chmod(directory, 0o700);
  }
}

function isSocketListening(path: string): Promise<boolean> {
  return new Promise<boolean>((resolveListening) => {
    const socket = connect(path);
    let settled = false;
    const settle = (listening: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolveListening(listening);
    };
    const timer = setTimeout(() => settle(false), SOCKET_PROBE_TIMEOUT_MS);
    timer.unref?.();
    socket.once('connect', () => settle(true));
    socket.once('error', () => settle(false));
  });
}

/** Ensures the endpoint directory exists and removes a stale Unix socket file from a dead daemon. */
export async function prepareUnixEndpoint(endpoint: RuntimeEndpoint): Promise<void> {
  if (endpoint.kind !== 'unix') return;
  await ensureEndpointDirectory(endpoint);
  let info;
  try {
    info = await lstat(endpoint.path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (!info.isSocket()) {
    throw new Error(`Runtime endpoint path exists and is not a socket: ${endpoint.path}`);
  }
  if (await isSocketListening(endpoint.path)) {
    throw new Error(`Runtime endpoint is already in use: ${endpoint.path}`);
  }
  await removeUnixSocket(endpoint.path);
}

export async function secureUnixSocket(path: string): Promise<void> {
  await chmod(path, 0o600);
}

export async function removeUnixSocket(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export async function cleanupUnixEndpoint(endpoint: RuntimeEndpoint): Promise<void> {
  if (endpoint.kind !== 'unix') return;
  await removeUnixSocket(endpoint.path);
}

export function runtimeEndpointWebSocketUrl(endpoint: RuntimeEndpoint): string {
  return `ws+unix://${endpoint.path}`;
}
