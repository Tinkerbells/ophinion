import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RUNTIME_PROTOCOL_VERSION } from '@ophinion/protocol/runtime/descriptor';
import { DESKTOP_PROTOCOL_VERSION } from './bridge-protocol.js';
import {
  DesktopConnectionError,
  createDesktopConnectionProvider,
  isTokenFilePermissionSafe,
  parseInstanceRecord,
} from './connection.js';

const tempDirs: string[] = [];
const RETIRED_V2_PROTOCOL_VERSION = 2;
const RETIRED_V5_PROTOCOL_VERSION = 5;
const RETIRED_V6_PROTOCOL_VERSION = 6;

function tempDir(): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'ophinion-connection-'));
  tempDirs.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of tempDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const ENDPOINT = { kind: 'unix' as const, path: '/ophinion-test/runtime/daemon.sock' };
const TOKEN = 'runtime-token-value-0123456789abcdef';

function writeRuntime(
  dataDir: string,
  overrides: {
    instance?: unknown;
    token?: string;
    tokenMode?: number;
  } = {},
): void {
  const runtimeDir = path.join(dataDir, 'runtime');
  mkdirSync(runtimeDir, { recursive: true });
  const instance = overrides.instance ?? {
    pid: process.pid,
    startedAt: '2026-01-01T00:00:00.000Z',
    endpoint: ENDPOINT,
    protocolVersion: DESKTOP_PROTOCOL_VERSION,
    serverVersion: '0.1.0',
    desktopManaged: true,
  };
  writeFileSync(path.join(runtimeDir, 'instance.json'), JSON.stringify(instance), 'utf8');
  if (overrides.token !== undefined) {
    const tokenPath = path.join(runtimeDir, 'token');
    writeFileSync(tokenPath, overrides.token, { encoding: 'utf8', mode: 0o600 });
    chmodSync(tokenPath, overrides.tokenMode ?? 0o600);
  }
}

describe('desktop connection provider', () => {
  it('parses live instance records and rejects malformed or unsupported shapes', () => {
    const record = {
      pid: 1234,
      startedAt: 'started',
      endpoint: ENDPOINT,
      protocolVersion: DESKTOP_PROTOCOL_VERSION,
      serverVersion: '0.1.0',
      desktopManaged: false,
    };
    expect(parseInstanceRecord(record)).toEqual(record);
    expect(
      parseInstanceRecord({ ...record, protocolVersion: RETIRED_V2_PROTOCOL_VERSION }),
    ).not.toBeNull();
    expect(parseInstanceRecord({ ...record, token: TOKEN })).not.toHaveProperty('token');
    expect(parseInstanceRecord({ ...record, pid: 0 })).toBeNull();
    expect(parseInstanceRecord({ ...record, protocolVersion: 0 })).toBeNull();
    expect(
      parseInstanceRecord({ ...record, endpoint: { kind: 'tcp', path: '127.0.0.1' } }),
    ).toBeNull();
    expect(parseInstanceRecord({ ...record, desktopManaged: 'yes' })).toBeNull();
    expect(parseInstanceRecord(null)).toBeNull();
  });

  it('shares the runtime protocol version with the desktop lifecycle owner', () => {
    expect(DESKTOP_PROTOCOL_VERSION).toBe(RUNTIME_PROTOCOL_VERSION);
    expect(RUNTIME_PROTOCOL_VERSION).toBe(7);
    expect(RUNTIME_PROTOCOL_VERSION).toBeGreaterThan(RETIRED_V6_PROTOCOL_VERSION);
    expect(RUNTIME_PROTOCOL_VERSION).toBeGreaterThan(RETIRED_V5_PROTOCOL_VERSION);
  });

  it('treats POSIX permission bits only on non-Windows platforms', () => {
    expect(isTokenFilePermissionSafe(0o600, 'linux')).toBe(true);
    expect(isTokenFilePermissionSafe(0o640, 'linux')).toBe(false);
    expect(isTokenFilePermissionSafe(0o644, 'darwin')).toBe(false);
    expect(isTokenFilePermissionSafe(0o666, 'win32')).toBe(true);
  });

  it('reads the endpoint and token for a live compatible daemon without leaking the token', async () => {
    const dataDir = tempDir();
    writeRuntime(dataDir, { token: `${TOKEN}\n` });
    const provider = createDesktopConnectionProvider({ dataDir });

    const connection = await provider.getConnection();
    expect(connection.endpoint).toEqual(ENDPOINT);
    expect(connection.token).toBe(TOKEN);
    expect(connection.instance.pid).toBe(process.pid);
  });

  it('reports incompatible, stale and unavailable instances with safe reasons', async () => {
    const dataDir = tempDir();
    writeRuntime(dataDir, {
      instance: {
        pid: process.pid,
        startedAt: 'started',
        endpoint: ENDPOINT,
        protocolVersion: RETIRED_V2_PROTOCOL_VERSION,
        serverVersion: '0.1.0',
        desktopManaged: true,
      },
      token: TOKEN,
    });
    const provider = createDesktopConnectionProvider({ dataDir });
    await expect(provider.getConnection()).rejects.toMatchObject({
      name: 'DesktopConnectionError',
      code: 'incompatible',
    });

    for (const protocolVersion of [
      RETIRED_V5_PROTOCOL_VERSION,
      RETIRED_V6_PROTOCOL_VERSION,
      RUNTIME_PROTOCOL_VERSION + 1,
    ]) {
      writeRuntime(dataDir, {
        instance: {
          pid: process.pid,
          startedAt: 'started',
          endpoint: ENDPOINT,
          protocolVersion,
          serverVersion: '0.1.0',
          desktopManaged: true,
        },
        token: TOKEN,
      });
      await expect(provider.getConnection()).rejects.toMatchObject({
        name: 'DesktopConnectionError',
        code: 'incompatible',
      });
    }

    writeRuntime(dataDir, {
      instance: {
        pid: 999_999_999,
        startedAt: 'started',
        endpoint: ENDPOINT,
        protocolVersion: DESKTOP_PROTOCOL_VERSION,
        serverVersion: '0.1.0',
        desktopManaged: true,
      },
    });
    expect(await provider.readLiveInstance()).toBeNull();
    const unavailable = await provider.getConnection().catch((error: unknown) => error);
    expect(unavailable).toBeInstanceOf(DesktopConnectionError);
    expect((unavailable as DesktopConnectionError).code).toBe('unavailable');

    writeFileSync(path.join(dataDir, 'runtime', 'instance.json'), '{bad', 'utf8');
    expect(await provider.readLiveInstance()).toBeNull();
  });

  it('rejects insecure token permissions, missing tokens and symlinked tokens', async () => {
    const dataDir = tempDir();
    writeRuntime(dataDir, { token: TOKEN });
    const provider = createDesktopConnectionProvider({ dataDir });
    await expect(provider.getConnection()).resolves.toMatchObject({ token: TOKEN });

    const runtimeDir = path.join(dataDir, 'runtime');
    const tokenPath = path.join(runtimeDir, 'token');
    rmSync(tokenPath);
    const failure = await provider.getConnection().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(DesktopConnectionError);
    expect((failure as DesktopConnectionError).code).toBe('invalid_token_file');
    expect((failure as Error).message).not.toContain(TOKEN);

    if (process.platform !== 'win32') {
      writeRuntime(dataDir, { token: TOKEN, tokenMode: 0o644 });
      const insecure = await provider.getConnection().catch((error: unknown) => error);
      expect(insecure).toBeInstanceOf(DesktopConnectionError);
      expect((insecure as DesktopConnectionError).code).toBe('insecure_token_file');
      expect((insecure as Error).message).not.toContain(TOKEN);

      rmSync(tokenPath);
      const target = path.join(dataDir, 'real-token');
      writeFileSync(target, TOKEN, { encoding: 'utf8', mode: 0o600 });
      symlinkSync(target, tokenPath);
      const symlinked = await provider.getConnection().catch((error: unknown) => error);
      expect(symlinked).toBeInstanceOf(DesktopConnectionError);
      expect((symlinked as DesktopConnectionError).code).toBe('invalid_token_file');
    }
  });
});
