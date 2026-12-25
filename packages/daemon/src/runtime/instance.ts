import { randomBytes } from 'node:crypto';
import { chmod, link, lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { RUNTIME_PROTOCOL_VERSION } from '@ophinion/protocol/runtime';
import type { RuntimeEndpoint } from './endpoint.js';

const RUNTIME_DIRECTORY = 'runtime';
const LOCK_FILE = 'instance.lock';
const LOCK_CLAIM_FILE = 'instance.lock.claim';
const RECORD_FILE = 'instance.json';
const LOCK_RETRIES = 10;
const CLAIM_WAIT_MS = 25;
const MAX_STARTED_AT_LENGTH = 128;
const HARDLINK_FALLBACK_CODES: Record<string, true> = {
  EPERM: true,
  ENOSYS: true,
  EOPNOTSUPP: true,
  EINVAL: true,
  EXDEV: true,
};

export interface RuntimeInstanceIdentity {
  readonly pid: number;
  readonly startedAt: string;
}

export interface RuntimeInstanceRecord extends RuntimeInstanceIdentity {
  readonly endpoint: RuntimeEndpoint;
  readonly protocolVersion: number;
  readonly serverVersion: string;
  readonly desktopManaged: boolean;
}

export interface RuntimeInstanceRecordInput extends RuntimeInstanceIdentity {
  readonly endpoint: RuntimeEndpoint;
  readonly serverVersion: string;
  readonly desktopManaged: boolean;
  readonly protocolVersion?: number;
}

/** Startup refusal because another live daemon owns the data directory. */
export class DaemonInstanceError extends Error {
  readonly code = 'already_running' as const;
  readonly dataDir: string;
  readonly pid: number;

  constructor(dataDir: string, pid: number) {
    super(`Data directory ${dataDir} already has a running daemon (pid ${pid})`);
    this.name = 'DaemonInstanceError';
    this.dataDir = dataDir;
    this.pid = pid;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function parseIdentity(value: unknown): RuntimeInstanceIdentity | undefined {
  if (!isRecord(value)) return undefined;
  const { pid, startedAt } = value;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 1) return undefined;
  if (
    typeof startedAt !== 'string' ||
    startedAt.length === 0 ||
    startedAt.length > MAX_STARTED_AT_LENGTH
  ) {
    return undefined;
  }
  return { pid, startedAt };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Validates the published instance record shape; extra fields are ignored. */
export function parseRuntimeInstanceRecord(value: unknown): RuntimeInstanceRecord | undefined {
  const identity = parseIdentity(value);
  if (identity === undefined || !isRecord(value)) return undefined;
  const { endpoint, protocolVersion, serverVersion, desktopManaged } = value;
  if (!isRecord(endpoint)) return undefined;
  const kind = endpoint.kind;
  const path = endpoint.path;
  if (kind !== 'unix' && kind !== 'pipe') return undefined;
  if (typeof path !== 'string' || path.length === 0) return undefined;
  if (
    typeof protocolVersion !== 'number' ||
    !Number.isSafeInteger(protocolVersion) ||
    protocolVersion < 1
  ) {
    return undefined;
  }
  if (typeof serverVersion !== 'string' || serverVersion.length === 0) return undefined;
  if (typeof desktopManaged !== 'boolean') return undefined;
  return {
    pid: identity.pid,
    startedAt: identity.startedAt,
    endpoint: { kind, path },
    protocolVersion,
    serverVersion,
    desktopManaged,
  };
}

export function createInstanceIdentity(now: () => number = Date.now): RuntimeInstanceIdentity {
  return { pid: process.pid, startedAt: new Date(now()).toISOString() };
}

export function runtimeDirectory(dataDir: string): string {
  return join(dataDir, RUNTIME_DIRECTORY);
}

export function instanceLockPath(dataDir: string): string {
  return join(runtimeDirectory(dataDir), LOCK_FILE);
}

export function instanceRecordPath(dataDir: string): string {
  return join(runtimeDirectory(dataDir), RECORD_FILE);
}

async function ensureRuntimeDirectory(dataDir: string): Promise<string> {
  const directory = runtimeDirectory(dataDir);
  let existed = false;
  try {
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error(`Runtime directory is not a regular directory: ${directory}`);
    }
    existed = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (!existed) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
  }
  return directory;
}

async function writeNewFileExclusive(filePath: string, payload: string): Promise<boolean> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(filePath, 'wx', 0o600);
    await handle.writeFile(payload, 'utf8');
    await handle.sync();
    await handle.chmod(0o600);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  } finally {
    if (handle !== undefined) await handle.close().catch(() => undefined);
  }
}

/**
 * Publishes the complete lock content atomically before it becomes visible: a concurrent starter
 * can never observe an empty/half-written lock and mistake it for a stale file. A filesystem that
 * does not support hard links falls back to exclusive-create + write.
 */
async function createLockFile(filePath: string, payload: string): Promise<boolean> {
  const tempPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  let handle: FileHandle | undefined;
  try {
    handle = await open(tempPath, 'wx', 0o600);
    await handle.writeFile(payload, 'utf8');
    await handle.sync();
    await handle.chmod(0o600);
    await handle.close();
    handle = undefined;
    try {
      await link(tempPath, filePath);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') return false;
      if (code !== undefined && HARDLINK_FALLBACK_CODES[code] === true) {
        return await writeNewFileExclusive(filePath, payload);
      }
      throw error;
    }
  } finally {
    if (handle !== undefined) await handle.close().catch(() => undefined);
    await removeFileIfExists(tempPath).catch(() => undefined);
  }
}

interface LockSnapshot {
  readonly identity: RuntimeInstanceIdentity | undefined;
  readonly dev: number;
  readonly ino: number;
}

async function readLockSnapshot(filePath: string): Promise<LockSnapshot | null | 'changed'> {
  let before;
  try {
    before = await lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  let text: string;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  let after;
  try {
    after = await lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (before.dev !== after.dev || before.ino !== after.ino) return 'changed';
  return { identity: parseIdentity(parseJson(text)), dev: before.dev, ino: before.ino };
}

async function removeFileIfExists(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function removeStaleLock(filePath: string, snapshot: LockSnapshot): Promise<void> {
  let current;
  try {
    current = await lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (current.dev === snapshot.dev && current.ino === snapshot.ino) {
    await removeFileIfExists(filePath);
  }
}

async function assertLockOwner(filePath: string, identity: RuntimeInstanceIdentity): Promise<void> {
  const snapshot = await readLockSnapshot(filePath);
  const owner = snapshot !== null && snapshot !== 'changed' ? snapshot.identity : undefined;
  if (owner?.pid !== identity.pid || owner.startedAt !== identity.startedAt) {
    throw new Error('Runtime instance lock was replaced during acquisition');
  }
}

function waitForClaimRelease(): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, CLAIM_WAIT_MS);
  });
}

/**
 * Serializes stale-lock replacement through a short-lived atomic claim file so two starters cannot
 * both decide the same lock is stale and unlink each other's freshly created lock.
 */
async function acquireStaleClaim(directory: string, payload: string): Promise<string | null> {
  const claimPath = join(directory, LOCK_CLAIM_FILE);
  if (await createLockFile(claimPath, payload)) return claimPath;
  const snapshot = await readLockSnapshot(claimPath);
  if (snapshot === null || snapshot === 'changed') return null;
  if (snapshot.identity !== undefined && isProcessAlive(snapshot.identity.pid)) {
    await waitForClaimRelease();
    return null;
  }
  await removeStaleLock(claimPath, snapshot);
  return null;
}

/**
 * Creates `<dataDir>/runtime/instance.lock` with exclusive-create semantics. A lock whose process
 * is no longer alive is treated as stale and replaced; a live lock fails startup with
 * {@link DaemonInstanceError} naming the data directory.
 */
async function reclaimStaleLock(
  dataDir: string,
  directory: string,
  filePath: string,
  identity: RuntimeInstanceIdentity,
  payload: string,
): Promise<boolean> {
  const claimPath = await acquireStaleClaim(directory, payload);
  if (claimPath === null) return false;
  try {
    const current = await readLockSnapshot(filePath);
    if (current === null || current === 'changed') return false;
    if (current.identity !== undefined && isProcessAlive(current.identity.pid)) {
      throw new DaemonInstanceError(dataDir, current.identity.pid);
    }
    await removeStaleLock(filePath, current);
    if (!(await createLockFile(filePath, payload))) return false;
    await assertLockOwner(filePath, identity);
    return true;
  } finally {
    await removeFileIfExists(claimPath);
  }
}

export async function acquireInstanceLock(
  dataDir: string,
  identity: RuntimeInstanceIdentity,
): Promise<void> {
  const directory = await ensureRuntimeDirectory(dataDir);
  const filePath = join(directory, LOCK_FILE);
  const payload = `${JSON.stringify({ pid: identity.pid, startedAt: identity.startedAt })}\n`;
  for (let attempt = 0; attempt < LOCK_RETRIES; attempt += 1) {
    if (await createLockFile(filePath, payload)) {
      await assertLockOwner(filePath, identity);
      return;
    }
    const snapshot = await readLockSnapshot(filePath);
    if (snapshot === null || snapshot === 'changed') continue;
    if (snapshot.identity !== undefined && isProcessAlive(snapshot.identity.pid)) {
      throw new DaemonInstanceError(dataDir, snapshot.identity.pid);
    }
    if (await reclaimStaleLock(dataDir, directory, filePath, identity, payload)) return;
  }
  throw new Error(`Could not acquire runtime instance lock for data directory ${dataDir}`);
}

/** Removes the lock only when it still names the given instance identity. */
export async function releaseInstanceLock(
  dataDir: string,
  identity: RuntimeInstanceIdentity,
): Promise<void> {
  const filePath = instanceLockPath(dataDir);
  let text: string;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const existing = parseIdentity(parseJson(text));
  if (
    existing === undefined ||
    existing.pid !== identity.pid ||
    existing.startedAt !== identity.startedAt
  ) {
    return;
  }
  await removeFileIfExists(filePath);
}

/**
 * Publishes `<dataDir>/runtime/instance.json` atomically (0600 temp file, fsync, rename). The
 * record never contains the runtime token.
 */
export async function publishInstanceRecord(
  dataDir: string,
  input: RuntimeInstanceRecordInput,
): Promise<RuntimeInstanceRecord> {
  const directory = await ensureRuntimeDirectory(dataDir);
  const record: RuntimeInstanceRecord = {
    pid: input.pid,
    startedAt: input.startedAt,
    endpoint: { kind: input.endpoint.kind, path: input.endpoint.path },
    protocolVersion: input.protocolVersion ?? RUNTIME_PROTOCOL_VERSION,
    serverVersion: input.serverVersion,
    desktopManaged: input.desktopManaged,
  };
  const filePath = join(directory, RECORD_FILE);
  const tempPath = join(
    directory,
    `${RECORD_FILE}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );
  let handle: FileHandle | undefined;
  try {
    handle = await open(tempPath, 'wx', 0o600);
    await handle.writeFile(`${JSON.stringify(record)}\n`, 'utf8');
    await handle.sync();
    await handle.chmod(0o600);
    await handle.close();
    handle = undefined;
    await rename(tempPath, filePath);
  } catch (error) {
    if (handle !== undefined) await handle.close().catch(() => undefined);
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
  return record;
}

/** Removes the instance record only when it still names the given instance identity. */
export async function removeInstanceRecord(
  dataDir: string,
  identity: RuntimeInstanceIdentity,
): Promise<void> {
  const filePath = instanceRecordPath(dataDir);
  let text: string;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const parsed = parseJson(text);
  if (!isRecord(parsed) || parsed.pid !== identity.pid || parsed.startedAt !== identity.startedAt) {
    return;
  }
  await removeFileIfExists(filePath);
}
