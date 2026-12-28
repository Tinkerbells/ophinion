import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { RUNTIME_PROTOCOL_VERSION } from '@ophinion/protocol/runtime';
import {
  isNamedPipePath,
  resolveRuntimeEndpoint,
  shortUnixSocketDirectory,
  unixSocketPathTooLong,
} from './endpoint.js';
import {
  DaemonInstanceError,
  acquireInstanceLock,
  createInstanceIdentity,
  daemonIdentityPath,
  instanceLockPath,
  instanceRecordPath,
  loadOrCreateDaemonIdentity,
  parseDaemonIdentityRecord,
  parseRuntimeInstanceRecord,
  publishInstanceRecord,
  releaseInstanceLock,
  removeInstanceRecord,
} from './instance.js';
import { parseDaemonMainConfig } from './main.js';

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeDataDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ophinion-instance-'));
  dirs.push(dir);
  return dir;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

describe('runtime endpoint resolution', () => {
  test('defaults to the runtime socket, honors explicit paths and falls back for long paths', async () => {
    const dataDir = await makeDataDir();
    const canonical = await realpath(dataDir);
    expect(await resolveRuntimeEndpoint(dataDir)).toEqual({
      kind: 'unix',
      path: join(canonical, 'runtime', 'daemon.sock'),
    });
    expect(await resolveRuntimeEndpoint(dataDir, 'custom/daemon.sock')).toEqual({
      kind: 'unix',
      path: resolve('custom/daemon.sock'),
    });

    const root = await makeDataDir();
    const longDataDir = join(
      root,
      'segment-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      'segment-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      'segment-cccccccccccccccccccccccccccccccccccccccc',
    );
    await mkdir(longDataDir, { recursive: true, mode: 0o700 });
    const fallback = await resolveRuntimeEndpoint(longDataDir);
    const fallbackDir = shortUnixSocketDirectory(await realpath(longDataDir));
    expect(fallback).toEqual({ kind: 'unix', path: join(fallbackDir, 'daemon.sock') });
    expect(unixSocketPathTooLong(fallback.path)).toBe(false);
    expect(Buffer.byteLength(fallback.path, 'utf8')).toBeLessThanOrEqual(100);
    dirs.push(fallbackDir);
  });

  test('selects a hash-keyed named pipe on Windows', async () => {
    const dataDir = await makeDataDir();
    const endpoint = await resolveRuntimeEndpoint(dataDir, undefined, { platform: 'win32' });
    expect(endpoint.kind).toBe('pipe');
    expect(isNamedPipePath(endpoint.path)).toBe(true);
    expect(endpoint.path).toMatch(/^\\\\\.\\pipe\\ophinion-[0-9a-f]{16}$/);
    expect(await resolveRuntimeEndpoint(dataDir, 'custom-pipe', { platform: 'win32' })).toEqual({
      kind: 'pipe',
      path: '\\\\.\\pipe\\custom-pipe',
    });
  });
});

describe('runtime instance lock and record', () => {
  test('creates an exclusive 0600 lock, refuses a live second instance and releases only its own lock', async () => {
    const dataDir = await makeDataDir();
    const identity = { pid: process.pid, startedAt: '2026-12-25T00:00:00.000Z' };
    await acquireInstanceLock(dataDir, identity);
    const lockPath = instanceLockPath(dataDir);
    expect((await stat(lockPath)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(lockPath, 'utf8'))).toEqual(identity);

    await expect(acquireInstanceLock(dataDir, identity)).rejects.toMatchObject({
      name: DaemonInstanceError.name,
      code: 'already_running',
      pid: process.pid,
    });
    await expect(acquireInstanceLock(dataDir, identity)).rejects.toThrow(dataDir);
    await expect(acquireInstanceLock(dataDir, identity)).rejects.toThrow(
      'already has a running daemon',
    );

    await releaseInstanceLock(dataDir, { pid: process.pid, startedAt: 'other-start' });
    expect(await pathExists(lockPath)).toBe(true);
    await releaseInstanceLock(dataDir, identity);
    expect(await pathExists(lockPath)).toBe(false);
    await releaseInstanceLock(dataDir, identity);
  });

  test('serializes concurrent lock acquisition and stale lock replacement', async () => {
    const dataDir = await makeDataDir();
    const identities = [
      { pid: process.pid, startedAt: '2026-12-25T00:00:01.000Z' },
      { pid: process.pid, startedAt: '2026-12-25T00:00:02.000Z' },
    ];
    const results = await Promise.allSettled(
      identities.map((identity) => acquireInstanceLock(dataDir, identity)),
    );
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    const winnerIndex = results.findIndex((result) => result.status === 'fulfilled');
    const winner = identities[winnerIndex];
    if (!winner) throw new Error('No lock winner');
    expect(JSON.parse(await readFile(instanceLockPath(dataDir), 'utf8'))).toEqual(winner);
    expect(
      (await readdir(join(dataDir, 'runtime'))).filter((name) => name.endsWith('.tmp')),
    ).toEqual([]);
    await releaseInstanceLock(dataDir, winner);

    const staleIdentities = [
      { pid: process.pid, startedAt: '2026-12-25T00:01:01.000Z' },
      { pid: process.pid, startedAt: '2026-12-25T00:01:02.000Z' },
    ];
    await mkdir(join(dataDir, 'runtime'), { recursive: true, mode: 0o700 });
    await writeFile(
      instanceLockPath(dataDir),
      JSON.stringify({ pid: 2147483647, startedAt: '2026-12-25T00:00:00.000Z' }),
      { mode: 0o600 },
    );
    const staleResults = await Promise.allSettled(
      staleIdentities.map((identity) => acquireInstanceLock(dataDir, identity)),
    );
    expect(staleResults.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(staleResults.filter((result) => result.status === 'rejected')).toHaveLength(1);
    const staleWinnerIndex = staleResults.findIndex((result) => result.status === 'fulfilled');
    const staleWinner = staleIdentities[staleWinnerIndex];
    if (!staleWinner) throw new Error('No stale lock winner');
    expect(JSON.parse(await readFile(instanceLockPath(dataDir), 'utf8'))).toEqual(staleWinner);
    await releaseInstanceLock(dataDir, staleWinner);
  });

  test('replaces a stale or malformed lock left by a dead process', async () => {
    const dataDir = await makeDataDir();
    await mkdir(join(dataDir, 'runtime'), { recursive: true, mode: 0o700 });
    const lockPath = instanceLockPath(dataDir);
    await writeFile(lockPath, JSON.stringify({ pid: 2147483647, startedAt: 'old-start' }), {
      mode: 0o600,
    });
    const identity = { pid: process.pid, startedAt: '2026-12-25T00:00:00.000Z' };
    await acquireInstanceLock(dataDir, identity);
    expect(JSON.parse(await readFile(lockPath, 'utf8'))).toEqual(identity);
    await releaseInstanceLock(dataDir, identity);

    await writeFile(lockPath, 'not-json\n', { mode: 0o600 });
    await acquireInstanceLock(dataDir, identity);
    expect(JSON.parse(await readFile(lockPath, 'utf8'))).toEqual(identity);
    await releaseInstanceLock(dataDir, identity);
  });

  test('publishes an atomic owner-only record without secrets, replaces stale records and removes only its own', async () => {
    const dataDir = await makeDataDir();
    const identity = createInstanceIdentity(() => Date.parse('2026-12-25T12:00:00.000Z'));
    expect(identity).toEqual({ pid: process.pid, startedAt: '2026-12-25T12:00:00.000Z' });
    const record = await publishInstanceRecord(dataDir, {
      ...identity,
      endpoint: { kind: 'unix', path: join(dataDir, 'runtime', 'daemon.sock') },
      serverVersion: '1.2.3',
      desktopManaged: true,
    });
    expect(record).toEqual({
      ...identity,
      endpoint: { kind: 'unix', path: join(dataDir, 'runtime', 'daemon.sock') },
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
      serverVersion: '1.2.3',
      desktopManaged: true,
    });
    const recordPath = instanceRecordPath(dataDir);
    expect((await stat(recordPath)).mode & 0o777).toBe(0o600);
    const raw = await readFile(recordPath, 'utf8');
    expect(raw).not.toContain('token');
    expect(JSON.parse(raw)).toEqual(record);
    expect(
      (await readdir(join(dataDir, 'runtime'))).filter((name) => name.endsWith('.tmp')),
    ).toEqual([]);
    expect(parseRuntimeInstanceRecord(JSON.parse(raw))).toEqual(record);

    const replacement = await publishInstanceRecord(dataDir, {
      pid: process.pid + 1,
      startedAt: '2026-12-25T13:00:00.000Z',
      endpoint: { kind: 'pipe', path: '\\\\.\\pipe\\ophinion-replacement' },
      serverVersion: '1.2.4',
      desktopManaged: false,
    });
    expect(JSON.parse(await readFile(recordPath, 'utf8'))).toEqual(replacement);

    await removeInstanceRecord(dataDir, { pid: process.pid, startedAt: identity.startedAt });
    expect(await pathExists(recordPath)).toBe(true);
    await removeInstanceRecord(dataDir, {
      pid: replacement.pid,
      startedAt: replacement.startedAt,
    });
    expect(await pathExists(recordPath)).toBe(false);
    await removeInstanceRecord(dataDir, {
      pid: replacement.pid,
      startedAt: replacement.startedAt,
    });
  });

  test('validates instance record shapes', async () => {
    const dataDir = await makeDataDir();
    const valid = {
      pid: 42,
      startedAt: '2026-12-25T00:00:00.000Z',
      endpoint: { kind: 'unix', path: join(dataDir, 'daemon.sock') },
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
      serverVersion: '0.0.0',
      desktopManaged: false,
    };
    expect(parseRuntimeInstanceRecord(valid)).toEqual(valid);
    for (const invalid of [
      null,
      [],
      { ...valid, pid: 0 },
      { ...valid, pid: '42' },
      { ...valid, startedAt: '' },
      { ...valid, endpoint: { kind: 'tcp', path: join(dataDir, 'x') } },
      { ...valid, endpoint: { kind: 'unix', path: '' } },
      { ...valid, protocolVersion: 0 },
      { ...valid, serverVersion: '' },
      { ...valid, desktopManaged: 'false' },
    ]) {
      expect(isRecord(invalid) || invalid === null || Array.isArray(invalid)).toBe(true);
      expect(parseRuntimeInstanceRecord(invalid), JSON.stringify(invalid)).toBeUndefined();
    }
  });
});

describe('daemon instance identity', () => {
  test('persists a stable non-secret identity once across restart, endpoint and token changes', async () => {
    const dataDir = await makeDataDir();
    const first = await loadOrCreateDaemonIdentity(dataDir);
    expect(first).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
    const identityPath = daemonIdentityPath(dataDir);
    expect((await stat(identityPath)).mode & 0o777).toBe(0o600);
    const raw = await readFile(identityPath, 'utf8');
    expect(raw).not.toContain(dataDir);
    expect(raw).not.toContain('token');
    expect(JSON.parse(raw)).toEqual({ version: 1, identity: first });

    await writeFile(join(dataDir, 'runtime', 'token'), 'rotated-token-value', { mode: 0o600 });
    await publishInstanceRecord(dataDir, {
      pid: process.pid + 1,
      startedAt: '2026-12-25T12:00:00.000Z',
      endpoint: { kind: 'unix', path: join(dataDir, 'other.sock') },
      serverVersion: '0.0.1',
      desktopManaged: false,
    });
    expect(await loadOrCreateDaemonIdentity(dataDir)).toBe(first);
    expect(JSON.parse(await readFile(identityPath, 'utf8'))).toEqual({
      version: 1,
      identity: first,
    });

    const errors: string[] = [];
    await writeFile(identityPath, 'not-json\n', { mode: 0o600 });
    const recovered = await loadOrCreateDaemonIdentity(dataDir, (_error, context) => {
      errors.push(context);
    });
    expect(recovered).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
    expect(recovered).not.toBe(first);
    expect(errors).toContain('identity:parse');
    expect(JSON.parse(await readFile(identityPath, 'utf8'))).toEqual({
      version: 1,
      identity: recovered,
    });

    await writeFile(identityPath, JSON.stringify({ version: 1, identity: 'a'.repeat(2000) }), {
      mode: 0o600,
    });
    const oversizedErrors: string[] = [];
    const oversizedRecovered = await loadOrCreateDaemonIdentity(dataDir, (_error, context) => {
      oversizedErrors.push(context);
    });
    expect(oversizedRecovered).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
    expect(oversizedErrors).toContain('identity:parse');

    await rm(identityPath);
    const recreated = await loadOrCreateDaemonIdentity(dataDir);
    expect(recreated).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
    expect(parseDaemonIdentityRecord(JSON.parse(await readFile(identityPath, 'utf8')))).toBe(
      recreated,
    );
  });

  test('validates persisted identity records strictly', () => {
    const valid = { version: 1, identity: 'abcdefghijklmnopqrstuv' };
    expect(parseDaemonIdentityRecord(valid)).toBe(valid.identity);
    for (const invalid of [
      null,
      [],
      { version: 2, identity: valid.identity },
      { version: 1, identity: 'short' },
      { version: 1, identity: `${'a'.repeat(128)}x` },
      { version: 1, identity: 'has space in value' },
      { ...valid, extra: 'field' },
      { version: 1, identity: 42 },
    ]) {
      expect(parseDaemonIdentityRecord(invalid)).toBeUndefined();
    }
  });
});

describe('daemon process environment configuration', () => {
  test('parses endpoint, desktop-managed and TCP listener selection', async () => {
    const dataDir = await makeDataDir();
    const customEndpoint = join(dataDir, 'custom.sock');
    expect(parseDaemonMainConfig({ OPHINION_DATA_DIR: dataDir })).toEqual({
      dataDir: resolve(dataDir),
      host: '127.0.0.1',
      port: 0,
    });
    expect(
      parseDaemonMainConfig({
        OPHINION_DATA_DIR: dataDir,
        OPHINION_DAEMON_ENDPOINT: `  ${customEndpoint}  `,
        OPHINION_DAEMON_DESKTOP_MANAGED: '1',
      }),
    ).toEqual({
      dataDir: resolve(dataDir),
      host: '127.0.0.1',
      port: 0,
      endpoint: customEndpoint,
      tcp: false,
      desktopManaged: true,
    });
    expect(
      parseDaemonMainConfig({
        OPHINION_DATA_DIR: dataDir,
        OPHINION_DAEMON_ENDPOINT: customEndpoint,
        OPHINION_DAEMON_PORT: '1234',
        OPHINION_DAEMON_DESKTOP_MANAGED: 'true',
      }),
    ).toEqual({
      dataDir: resolve(dataDir),
      host: '127.0.0.1',
      port: 1234,
      endpoint: customEndpoint,
      tcp: true,
    });
  });
});
