import { createServer, type IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import {
  RUNTIME_ERROR_TYPE,
  RUNTIME_HELLO_TYPE,
  RUNTIME_PROTOCOL_VERSION,
  RUNTIME_WELCOME_TYPE,
} from '@ophinion/protocol/runtime/descriptor';
import {
  OwnerTransportError,
  createOwnerConnection,
  readOwnerToken,
  resolveOwnerDataDir,
} from './owner-transport.js';

interface Fixture {
  readonly dataDir: string;
  readonly socketPath: string;
  readonly token: string;
  readonly hellos: Array<Record<string, unknown>>;
  close(): Promise<void>;
}

const fixtures: Fixture[] = [];
const tempDirs: string[] = [];

async function tempDir(prefix = 'ophinion-cli-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function rawDataToText(data: RawData | string): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

async function startFixture(
  options: {
    expectedToken?: string;
    tokenFileContent?: string;
    tokenMode?: number;
    writeToken?: boolean;
  } = {},
): Promise<Fixture> {
  const dataDir = await tempDir();
  const runtimeDir = join(dataDir, 'runtime');
  await mkdir(runtimeDir, { mode: 0o700 });
  await chmod(runtimeDir, 0o700);
  const socketPath = join(runtimeDir, 'daemon.sock');
  const token = options.expectedToken ?? 'owner-runtime-token';
  if (options.writeToken !== false) {
    const tokenPath = join(runtimeDir, 'token');
    await writeFile(tokenPath, options.tokenFileContent ?? token, { mode: 0o600 });
    await chmod(tokenPath, options.tokenMode ?? 0o600);
  }
  await writeFile(
    join(runtimeDir, 'instance.json'),
    `${JSON.stringify({
      pid: process.pid,
      startedAt: new Date().toISOString(),
      endpoint: { kind: 'unix', path: socketPath },
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
      serverVersion: '0.0.0',
      desktopManaged: false,
    })}\n`,
    { mode: 0o600 },
  );

  const server = createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sockets = new Set<WebSocket>();
  const hellos: Array<Record<string, unknown>> = [];
  const expected = options.expectedToken ?? token;

  server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    wss.handleUpgrade(request, socket, head, (ws) => {
      sockets.add(ws);
      ws.on('close', () => sockets.delete(ws));
      ws.on('message', (data) => {
        let message: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(rawDataToText(data));
          if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return;
          message = parsed as Record<string, unknown>;
        } catch {
          return;
        }
        if (message.type !== RUNTIME_HELLO_TYPE) return;
        hellos.push(message);
        const requestId = message.requestId;
        if (typeof requestId !== 'string') return;
        if (message.token === expected) {
          ws.send(
            JSON.stringify({
              type: RUNTIME_WELCOME_TYPE,
              payload: {
                requestId,
                protocolVersion: RUNTIME_PROTOCOL_VERSION,
                serverVersion: '0.0.0',
                connectionId: 'fixture-connection',
              },
            }),
          );
        } else {
          ws.send(
            JSON.stringify({
              type: RUNTIME_ERROR_TYPE,
              payload: {
                requestId,
                error: {
                  code: 'unauthorized',
                  message: 'Runtime token is invalid',
                  retryable: false,
                  domainCode: 'runtime.token',
                },
              },
            }),
          );
          ws.close(1008, 'unauthorized');
        }
      });
    });
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(socketPath, () => resolveListen());
  });

  const fixture: Fixture = {
    dataDir,
    socketPath,
    token,
    hellos,
    close: async () => {
      for (const ws of sockets) ws.terminate();
      await new Promise<void>((resolveClose) => wss.close(() => resolveClose()));
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections?.();
      });
      await rm(dataDir, { recursive: true, force: true });
    },
  };
  fixtures.push(fixture);
  return fixture;
}

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.close().catch(() => undefined);
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)),
  );
});

describe('owner transport', () => {
  test('connects with authenticated owner credentials using an explicit --data-dir', async () => {
    const fixture = await startFixture();
    const connection = await createOwnerConnection({
      argv: ['program', 'check', '--data-dir', fixture.dataDir],
      env: { OPHINION_DATA_DIR: join(tmpdir(), 'ophinion-cli-missing-env-dir') },
    });
    expect(connection.host.status).toBe('connected');
    expect(connection.dataDir).toBe(resolve(fixture.dataDir));
    expect(connection.endpoint).toEqual({ kind: 'unix', path: fixture.socketPath });
    expect(connection.instance).toMatchObject({
      endpoint: { kind: 'unix', path: fixture.socketPath },
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
    });
    expect(fixture.hellos).toHaveLength(1);
    expect(fixture.hellos[0]).toMatchObject({
      type: RUNTIME_HELLO_TYPE,
      token: fixture.token,
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
    });
    expect(connection.learning).toBeDefined();
    expect(connection.operations).toBeDefined();

    connection.dispose();
    expect(connection.host.status).toBe('closed');
  });

  test('resolves data directory from --data-dir option, env and daemon default', () => {
    const explicitDir = join('fixture-roots', 'explicit-dir');
    const envDir = join('fixture-roots', 'env-dir');
    expect(
      resolveOwnerDataDir({
        argv: ['program', 'check', `--data-dir=${explicitDir}`],
        env: { OPHINION_DATA_DIR: envDir },
      }),
    ).toBe(resolve(explicitDir));
    expect(resolveOwnerDataDir({ env: { OPHINION_DATA_DIR: envDir } })).toBe(resolve(envDir));
    expect(resolveOwnerDataDir({ env: {} })).toBe(resolve(join(homedir(), '.ophinion')));
    expect(() => resolveOwnerDataDir({ argv: ['--data-dir'] })).toThrow(OwnerTransportError);
  });

  test('uses OPHINION_DATA_DIR when no --data-dir is supplied', async () => {
    const fixture = await startFixture();
    const connection = await createOwnerConnection({
      argv: ['daemon', 'status'],
      env: { OPHINION_DATA_DIR: fixture.dataDir },
    });
    expect(connection.dataDir).toBe(resolve(fixture.dataDir));
    expect(connection.host.status).toBe('connected');
    connection.dispose();
  });

  test('reports unavailable when the daemon is missing without creating runtime files', async () => {
    const dataDir = await tempDir();
    await expect(createOwnerConnection({ dataDir })).rejects.toMatchObject({
      name: OwnerTransportError.name,
      code: 'unavailable',
    });
    await expect(access(join(dataDir, 'runtime'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('reports unauthorized for a bad token without leaking the credential', async () => {
    const fixture = await startFixture({
      expectedToken: 'expected-token',
      tokenFileContent: 'wrong-token',
    });
    let caught: unknown;
    try {
      await createOwnerConnection({ dataDir: fixture.dataDir });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OwnerTransportError);
    const transportError = caught as OwnerTransportError;
    expect(transportError.code).toBe('unauthorized');
    expect(transportError.message).not.toContain('wrong-token');
    expect(transportError.stack ?? '').not.toContain('wrong-token');
    expect(fixture.hellos).toHaveLength(1);
    expect(fixture.hellos[0]?.token).toBe('wrong-token');
  });

  test('refuses an older v2 daemon instance record without connecting', async () => {
    const fixture = await startFixture();
    const instancePath = join(fixture.dataDir, 'runtime', 'instance.json');
    const record = JSON.parse(await readFile(instancePath, 'utf8')) as Record<string, unknown>;
    await writeFile(instancePath, `${JSON.stringify({ ...record, protocolVersion: 2 })}\n`, {
      mode: 0o600,
    });
    await expect(createOwnerConnection({ dataDir: fixture.dataDir })).rejects.toMatchObject({
      name: OwnerTransportError.name,
      code: 'unavailable',
      message: 'Daemon runtime protocol version 2 is not supported by this CLI',
    });
    expect(fixture.hellos).toHaveLength(0);
  });

  test('rejects insecure or missing token files read-only without creating tokens', async () => {
    const fixture = await startFixture({ tokenMode: 0o644 });
    await expect(createOwnerConnection({ dataDir: fixture.dataDir })).rejects.toMatchObject({
      name: OwnerTransportError.name,
      code: 'unauthorized',
    });
    expect(fixture.hellos).toHaveLength(0);

    const missingFixture = await startFixture({ writeToken: false });
    await expect(createOwnerConnection({ dataDir: missingFixture.dataDir })).rejects.toMatchObject({
      name: OwnerTransportError.name,
      code: 'unauthorized',
    });
    await expect(access(join(missingFixture.dataDir, 'runtime', 'token'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(missingFixture.hellos).toHaveLength(0);
  });

  test('reads only owner-only tokens and never rotates them', async () => {
    const dataDir = await tempDir();
    await expect(readOwnerToken(dataDir)).rejects.toMatchObject({ code: 'unauthorized' });

    const runtimeDir = join(dataDir, 'runtime');
    await mkdir(runtimeDir, { mode: 0o700 });
    await chmod(runtimeDir, 0o700);
    const tokenPath = join(runtimeDir, 'token');
    await writeFile(tokenPath, 'stored-token', { mode: 0o600 });
    await chmod(tokenPath, 0o644);
    await expect(readOwnerToken(dataDir)).rejects.toMatchObject({ code: 'unauthorized' });

    await chmod(tokenPath, 0o600);
    await expect(readOwnerToken(dataDir)).resolves.toBe('stored-token');
    expect(await readFile(tokenPath, 'utf8')).toBe('stored-token');
  });
});
