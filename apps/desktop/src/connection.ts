import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import {
  DESKTOP_PROTOCOL_VERSION,
  parseDesktopEndpoint,
  type DesktopConnection,
  type DesktopEndpoint,
} from './bridge-protocol.js';
import { isRecord } from './guards.js';

const INSTANCE_DIRECTORY = 'runtime';
const INSTANCE_FILE = 'instance.json';
const TOKEN_FILE = 'token';
const MAX_TOKEN_LENGTH = 512;
const MAX_SERVER_VERSION_LENGTH = 64;
const MAX_STARTED_AT_LENGTH = 64;
const MAX_INSTANCE_RECORD_BYTES = 16 * 1024;

export interface InstanceRecord {
  pid: number;
  startedAt: string;
  endpoint: DesktopEndpoint;
  protocolVersion: number;
  serverVersion: string;
  desktopManaged: boolean;
}

export type DesktopConnectionErrorCode =
  'unavailable' | 'incompatible' | 'insecure_token_file' | 'invalid_token_file';

/** Safe connection failure; messages never contain token material. */
export class DesktopConnectionError extends Error {
  readonly code: DesktopConnectionErrorCode;

  constructor(code: DesktopConnectionErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'DesktopConnectionError';
    this.code = code;
  }
}

export function parseInstanceRecord(value: unknown): InstanceRecord | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.pid !== 'number' ||
    !Number.isSafeInteger(value.pid) ||
    value.pid <= 0 ||
    typeof value.startedAt !== 'string' ||
    value.startedAt.length === 0 ||
    value.startedAt.length > MAX_STARTED_AT_LENGTH ||
    typeof value.protocolVersion !== 'number' ||
    !Number.isSafeInteger(value.protocolVersion) ||
    value.protocolVersion < 1 ||
    typeof value.serverVersion !== 'string' ||
    value.serverVersion.length === 0 ||
    value.serverVersion.length > MAX_SERVER_VERSION_LENGTH ||
    typeof value.desktopManaged !== 'boolean'
  ) {
    return null;
  }

  let endpoint: DesktopEndpoint;
  try {
    endpoint = parseDesktopEndpoint(value.endpoint);
  } catch {
    return null;
  }

  return {
    pid: value.pid,
    startedAt: value.startedAt,
    endpoint,
    protocolVersion: value.protocolVersion,
    serverVersion: value.serverVersion,
    desktopManaged: value.desktopManaged,
  };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

/**
 * POSIX owner-only check. Windows file modes are synthesized (typically 0666) and the daemon
 * restricts the runtime directory with ACLs instead, so POSIX bits are not meaningful there.
 */
export function isTokenFilePermissionSafe(
  mode: number,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === 'win32' || (mode & 0o077) === 0;
}

export interface DesktopConnectionProviderOptions {
  dataDir: string;
  protocolVersion?: number;
}

/**
 * Reads the daemon's published instance record and token without ever logging credentials.
 * Lifecycle ownership decisions live in the daemon manager; this is the connection seam.
 */
export function createDesktopConnectionProvider({
  dataDir,
  protocolVersion = DESKTOP_PROTOCOL_VERSION,
}: DesktopConnectionProviderOptions) {
  const runtimeDir = path.join(path.resolve(dataDir), INSTANCE_DIRECTORY);
  const instancePath = path.join(runtimeDir, INSTANCE_FILE);
  const tokenPath = path.join(runtimeDir, TOKEN_FILE);

  async function readInstanceRecord(): Promise<InstanceRecord | null> {
    let raw: string;
    try {
      const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
      raw = await open(instancePath, flags).then(async (handle) => {
        try {
          const info = await handle.stat();
          if (!info.isFile() || info.size > MAX_INSTANCE_RECORD_BYTES) {
            throw new Error('invalid instance record file');
          }
          return await handle.readFile({ encoding: 'utf8' });
        } finally {
          await handle.close();
        }
      });
    } catch {
      return null;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    return parseInstanceRecord(parsed);
  }

  async function readToken(): Promise<string> {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
    let handle;
    try {
      handle = await open(tokenPath, flags);
    } catch {
      throw new DesktopConnectionError('invalid_token_file', 'Runtime token file is unavailable.');
    }
    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        throw new DesktopConnectionError(
          'invalid_token_file',
          'Runtime token path is not a regular file.',
        );
      }
      if (!isTokenFilePermissionSafe(info.mode)) {
        throw new DesktopConnectionError(
          'insecure_token_file',
          'Runtime token file permissions allow non-owner access.',
        );
      }
      const text = (await handle.readFile({ encoding: 'utf8' })).trim();
      if (text.length === 0 || text.length > MAX_TOKEN_LENGTH) {
        throw new DesktopConnectionError('invalid_token_file', 'Runtime token value is malformed.');
      }
      return text;
    } catch (error) {
      if (error instanceof DesktopConnectionError) throw error;
      throw new DesktopConnectionError(
        'invalid_token_file',
        'Runtime token file could not be read.',
      );
    } finally {
      await handle.close();
    }
  }

  /** Returns the live, compatible instance record, or null when no daemon is running. */
  async function readLiveInstance(): Promise<InstanceRecord | null> {
    const record = await readInstanceRecord();
    if (!record || !isProcessAlive(record.pid)) return null;
    return record;
  }

  async function getConnection(): Promise<DesktopConnection & { instance: InstanceRecord }> {
    const record = await readLiveInstance();
    if (!record) {
      throw new DesktopConnectionError('unavailable', 'The local daemon is not running.');
    }
    if (record.protocolVersion !== protocolVersion) {
      throw new DesktopConnectionError(
        'incompatible',
        'The local daemon uses an incompatible protocol version.',
      );
    }
    const token = await readToken();
    return { endpoint: record.endpoint, token, instance: record };
  }

  return { readLiveInstance, getConnection, readToken, instancePath, tokenPath };
}
