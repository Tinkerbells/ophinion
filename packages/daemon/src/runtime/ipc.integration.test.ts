import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { WebSocket } from 'ws';
import { RUNTIME_PROTOCOL_VERSION } from '@ophinion/protocol/runtime';
import { createDaemonRuntime, type DaemonRuntime } from './composition.js';
import { instanceLockPath, instanceRecordPath } from './instance.js';

const TEST_TOKEN = 'ipc-integration-token';
const RETIRED_V2_PROTOCOL_VERSION = 2;

type WireMessage = Record<string, unknown>;
type RawFrameData = Buffer | ArrayBuffer | Buffer[];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function payloadOf(message: WireMessage): Record<string, unknown> {
  return isRecord(message.payload) ? message.payload : {};
}

function errorOf(message: WireMessage): Record<string, unknown> {
  const error = payloadOf(message).error;
  return isRecord(error) ? error : {};
}

function rawDataToText(data: RawFrameData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

interface Waiter {
  predicate: (message: WireMessage) => boolean;
  resolve: (message: WireMessage) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

class IpcClient {
  readonly ws: WebSocket;
  readonly inbox: WireMessage[] = [];
  private readonly waiters: Waiter[] = [];
  private readonly closeWaiters: Array<{
    resolve: (code: number | undefined) => void;
    timer: NodeJS.Timeout;
  }> = [];
  private readonly openPromise: Promise<void>;
  private closed = false;
  private closeCode: number | undefined;

  constructor(socketPath: string, options: { origin?: string } = {}) {
    this.ws = new WebSocket(
      `ws+unix://${socketPath}`,
      options.origin ? { origin: options.origin } : {},
    );
    this.ws.on('error', () => undefined);
    this.openPromise = new Promise<void>((resolveOpen, rejectOpen) => {
      this.ws.once('open', () => resolveOpen());
      this.ws.once('error', (error) => rejectOpen(error));
    });
    this.ws.on('message', (data: RawFrameData, isBinary: boolean) => {
      if (isBinary) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawDataToText(data));
      } catch {
        return;
      }
      if (isRecord(parsed)) this.push(parsed);
    });
    this.ws.on('close', (code: number) => {
      this.closed = true;
      this.closeCode = code;
      for (const waiter of this.closeWaiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.resolve(code);
      }
      for (const waiter of this.waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(`connection closed (${code}) before expected message`));
      }
    });
  }

  async opened(): Promise<void> {
    await this.openPromise;
  }

  send(message: unknown): void {
    this.ws.send(JSON.stringify(message));
  }

  private push(message: WireMessage): void {
    this.inbox.push(message);
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (let index = 0; index < this.waiters.length; index += 1) {
        const waiter = this.waiters[index];
        if (waiter === undefined) continue;
        const messageIndex = this.inbox.findIndex(waiter.predicate);
        if (messageIndex < 0) continue;
        const [matched] = this.inbox.splice(messageIndex, 1);
        clearTimeout(waiter.timer);
        this.waiters.splice(index, 1);
        index -= 1;
        progressed = true;
        if (matched !== undefined) waiter.resolve(matched);
      }
    }
  }

  next(
    predicate: (message: WireMessage) => boolean = () => true,
    timeoutMs = 2000,
  ): Promise<WireMessage> {
    const index = this.inbox.findIndex(predicate);
    if (index >= 0) {
      const [message] = this.inbox.splice(index, 1);
      if (message !== undefined) return Promise.resolve(message);
    }
    return new Promise<WireMessage>((resolveMessage, rejectMessage) => {
      const timer = setTimeout(() => {
        const waiterIndex = this.waiters.findIndex((waiter) => waiter.timer === timer);
        if (waiterIndex >= 0) this.waiters.splice(waiterIndex, 1);
        rejectMessage(new Error('Timed out waiting for message'));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve: resolveMessage, reject: rejectMessage, timer });
    });
  }

  waitClosed(timeoutMs = 2000): Promise<number | undefined> {
    if (this.closed) return Promise.resolve(this.closeCode);
    return new Promise<number | undefined>((resolveClose, rejectClose) => {
      const timer = setTimeout(() => {
        const index = this.closeWaiters.findIndex((waiter) => waiter.timer === timer);
        if (index >= 0) this.closeWaiters.splice(index, 1);
        rejectClose(new Error('Timed out waiting for close'));
      }, timeoutMs);
      this.closeWaiters.push({ resolve: resolveClose, timer });
    });
  }
}

function expectRejectedIpcUpgrade(socketPath: string, origin: string): Promise<number> {
  return new Promise<number>((resolveRejected, rejectRejected) => {
    const ws = new WebSocket(`ws+unix://${socketPath}`, { origin });
    const timer = setTimeout(() => {
      ws.terminate();
      rejectRejected(new Error('Timed out waiting for upgrade rejection'));
    }, 2000);
    ws.on('unexpected-response', (_request, response) => {
      clearTimeout(timer);
      const status = response.statusCode ?? 0;
      response.resume();
      ws.terminate();
      resolveRejected(status);
    });
    ws.on('open', () => {
      clearTimeout(timer);
      ws.close();
      rejectRejected(new Error('Unexpected WebSocket open'));
    });
    ws.on('error', (error) => {
      clearTimeout(timer);
      rejectRejected(error);
    });
  });
}

const runtimes: DaemonRuntime[] = [];
const dirs: string[] = [];
const clients: IpcClient[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) {
    try {
      client.ws.terminate();
    } catch {
      // Already closed.
    }
  }
  for (const runtime of runtimes.splice(0)) {
    await runtime.stop().catch(() => undefined);
  }
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeDataDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ophinion-ipc-'));
  dirs.push(dir);
  return dir;
}

async function startIpcRuntime(
  overrides: { dataDir?: string; endpoint?: string; tcp?: boolean } = {},
): Promise<{ runtime: DaemonRuntime; dataDir: string; socketPath: string }> {
  const dataDir = overrides.dataDir ?? (await makeDataDir());
  const runtime = await createDaemonRuntime({
    dataDir,
    token: TEST_TOKEN,
    tcp: overrides.tcp ?? false,
    ...(overrides.endpoint !== undefined ? { endpoint: overrides.endpoint } : {}),
  });
  runtimes.push(runtime);
  const address = await runtime.start();
  if (address.endpoint?.kind !== 'unix') throw new Error('Expected a Unix IPC endpoint');
  return { runtime, dataDir, socketPath: address.endpoint.path };
}

async function connectIpc(socketPath: string, origin?: string): Promise<IpcClient> {
  const client = new IpcClient(socketPath, origin ? { origin } : {});
  clients.push(client);
  await client.opened();
  return client;
}

async function authenticate(client: IpcClient, token = TEST_TOKEN): Promise<WireMessage> {
  client.send({
    type: 'runtime.hello',
    requestId: 'hello-1',
    clientId: 'ipc-client',
    token,
    protocolVersion: RUNTIME_PROTOCOL_VERSION,
  });
  return client.next((message) => message.type === 'runtime.welcome');
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

describe('local IPC runtime server', () => {
  test('serves authenticated requests, subscriptions and transactions over the socket with owner-only permissions', async () => {
    const { dataDir, socketPath, runtime } = await startIpcRuntime();
    const runtimeDir = join(dataDir, 'runtime');
    expect((await stat(runtimeDir)).mode & 0o777).toBe(0o700);
    expect((await stat(socketPath)).mode & 0o777).toBe(0o600);
    expect((await stat(instanceRecordPath(dataDir))).mode & 0o777).toBe(0o600);
    expect((await stat(instanceLockPath(dataDir))).mode & 0o777).toBe(0o600);

    const client = await connectIpc(socketPath);
    const welcome = await authenticate(client);
    expect(payloadOf(welcome)).toMatchObject({
      requestId: 'hello-1',
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
    });

    client.send({ type: 'runtime.ping', requestId: 'ping-1' });
    const pong = await client.next((message) => message.type === 'runtime.pong');
    expect(payloadOf(pong).requestId).toBe('ping-1');

    client.send({
      type: 'learning.graph.sync.request',
      requestId: 'graph-sub',
      args: {},
      subscribe: {},
    });
    const graphResponse = await client.next(
      (message) => message.type === 'learning.graph.sync.response',
    );
    const graphPayload = payloadOf(graphResponse);
    expect(graphPayload).toMatchObject({
      requestId: 'graph-sub',
      error: null,
      subscriptionId: expect.any(String),
      snapshot: { items: [] },
    });

    client.send({
      type: 'learning.graph.transaction.request',
      requestId: 'tx-1',
      clientId: 'ipc-client',
      transactionId: 1,
      args: {},
      intent: {
        kind: 'upsertConcept',
        concept: { id: 'a', title: 'Concept A', topic: 'math' },
      },
    });
    const transactionResponse = await client.next(
      (message) => message.type === 'learning.graph.transaction.response',
    );
    expect(payloadOf(transactionResponse)).toMatchObject({
      requestId: 'tx-1',
      transactionId: 1,
      status: 'accepted',
      error: null,
    });
    const liveUpdate = await client.next((message) => message.type === 'learning.graph.update');
    expect(payloadOf(liveUpdate).subscriptionId).toBe(graphPayload.subscriptionId);

    const record = JSON.parse(await readFile(instanceRecordPath(dataDir), 'utf8')) as Record<
      string,
      unknown
    >;
    expect(record).toMatchObject({
      pid: process.pid,
      endpoint: { kind: 'unix', path: socketPath },
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
      serverVersion: '0.0.0',
      desktopManaged: false,
    });
    expect(JSON.stringify(record)).not.toContain(TEST_TOKEN);

    await runtime.stop();
    expect(await pathExists(socketPath)).toBe(false);
    expect(await pathExists(instanceRecordPath(dataDir))).toBe(false);
    expect(await pathExists(instanceLockPath(dataDir))).toBe(false);
  });

  test('rejects unauthenticated, wrong-token and disallowed-origin connections over the socket', async () => {
    const { socketPath } = await startIpcRuntime();

    await expect(expectRejectedIpcUpgrade(socketPath, 'http://evil.example')).resolves.toBe(403);

    const preAuth = await connectIpc(socketPath);
    preAuth.send({ type: 'runtime.ping', requestId: 'pre-auth' });
    const preAuthError = await preAuth.next((message) => message.type === 'runtime.error');
    expect(errorOf(preAuthError).code).toBe('unauthorized');
    await preAuth.waitClosed();

    const wrongToken = await connectIpc(socketPath);
    wrongToken.send({
      type: 'runtime.hello',
      requestId: 'bad-token',
      clientId: 'ipc-client',
      token: 'wrong-token',
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
    });
    const wrongTokenError = await wrongToken.next((message) => message.type === 'runtime.error');
    expect(errorOf(wrongTokenError).code).toBe('unauthorized');
    await wrongToken.waitClosed();

    const oldVersion = await connectIpc(socketPath);
    oldVersion.send({
      type: 'runtime.hello',
      requestId: 'old-version',
      clientId: 'ipc-client',
      token: TEST_TOKEN,
      protocolVersion: RETIRED_V2_PROTOCOL_VERSION,
    });
    const oldVersionError = await oldVersion.next((message) => message.type === 'runtime.error');
    expect(errorOf(oldVersionError)).toMatchObject({
      code: 'unsupported',
      domainCode: 'protocol_version',
    });
    expect(payloadOf(oldVersionError).requestId).toBe('old-version');
    await oldVersion.waitClosed();
  });

  test('can serve loopback TCP and the local socket at the same time', async () => {
    const { runtime, socketPath } = await startIpcRuntime({ tcp: true });
    const address = runtime.address();
    expect(address?.port).toBeGreaterThan(0);
    expect(address?.endpoint?.kind).toBe('unix');

    let tcp: WebSocket | undefined;
    try {
      tcp = new WebSocket(address?.url ?? '');
      await new Promise<void>((resolveOpen, rejectOpen) => {
        tcp?.once('open', () => resolveOpen());
        tcp?.once('error', rejectOpen);
      });
      const received = new Promise<WireMessage>((resolveMessage, rejectMessage) => {
        const timer = setTimeout(() => rejectMessage(new Error('Timed out')), 2000);
        tcp?.on('message', (data: RawFrameData, isBinary: boolean) => {
          if (isBinary) return;
          const parsed: unknown = JSON.parse(rawDataToText(data));
          if (isRecord(parsed) && parsed.type === 'runtime.welcome') {
            clearTimeout(timer);
            resolveMessage(parsed);
          }
        });
      });
      tcp.send(
        JSON.stringify({
          type: 'runtime.hello',
          requestId: 'tcp-hello',
          clientId: 'tcp-client',
          token: TEST_TOKEN,
          protocolVersion: RUNTIME_PROTOCOL_VERSION,
        }),
      );
      expect(payloadOf(await received).requestId).toBe('tcp-hello');
    } finally {
      tcp?.terminate();
    }

    const ipcClient = await connectIpc(socketPath);
    expect(payloadOf(await authenticate(ipcClient)).requestId).toBe('hello-1');
  });

  test('uses a short owner-only temp fallback socket when the data directory path is too long', async () => {
    const root = await makeDataDir();
    const longDataDir = join(
      root,
      'segment-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      'segment-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      'segment-cccccccccccccccccccccccccccccccccccccccc',
    );
    await mkdir(longDataDir, { recursive: true, mode: 0o700 });
    dirs.push(longDataDir);
    const { socketPath, runtime } = await startIpcRuntime({ dataDir: longDataDir });
    const fallbackDir = dirname(socketPath);
    dirs.push(fallbackDir);
    expect(socketPath).not.toContain(longDataDir);
    expect(basename(socketPath)).toBe('daemon.sock');
    expect(Buffer.byteLength(socketPath, 'utf8')).toBeLessThanOrEqual(100);
    expect((await stat(fallbackDir)).mode & 0o777).toBe(0o700);
    expect((await stat(socketPath)).mode & 0o777).toBe(0o600);

    const record = JSON.parse(await readFile(instanceRecordPath(longDataDir), 'utf8')) as Record<
      string,
      unknown
    >;
    expect(record.endpoint).toEqual({ kind: 'unix', path: socketPath });
    const client = await connectIpc(socketPath);
    await authenticate(client);
    await runtime.stop();
    expect(await pathExists(socketPath)).toBe(false);
  });

  test('acknowledges authenticated runtime.shutdown and rejects pre-handshake or malformed requests', async () => {
    const { dataDir, socketPath, runtime } = await startIpcRuntime();

    const preAuth = await connectIpc(socketPath);
    preAuth.send({ type: 'runtime.shutdown', requestId: 'pre-shutdown' });
    const preAuthError = await preAuth.next((message) => message.type === 'runtime.error');
    expect(errorOf(preAuthError).code).toBe('unauthorized');
    await preAuth.waitClosed();

    const client = await connectIpc(socketPath);
    await authenticate(client);
    client.send({ type: 'runtime.shutdown' });
    const malformed = await client.next((message) => message.type === 'runtime.error');
    expect(errorOf(malformed).code).toBe('invalid_request');
    client.send({ type: 'runtime.ping', requestId: 'alive-after-malformed' });
    await client.next(
      (message) =>
        message.type === 'runtime.pong' && payloadOf(message).requestId === 'alive-after-malformed',
    );

    client.send({
      type: 'learning.graph.sync.request',
      requestId: 'shutdown-sub',
      args: {},
      subscribe: {},
    });
    const subscription = await client.next(
      (message) => message.type === 'learning.graph.sync.response',
    );
    expect(payloadOf(subscription).subscriptionId).toEqual(expect.any(String));
    expect(runtime.delivery.owners()).toHaveLength(1);

    client.send({ type: 'runtime.shutdown', requestId: 'shutdown-1' });
    const acknowledgement = await client.next(
      (message) => message.type === 'runtime.shutdown.response',
    );
    expect(acknowledgement).toEqual({
      type: 'runtime.shutdown.response',
      payload: { requestId: 'shutdown-1', shuttingDown: true },
    });

    await runtime.whenStopped();
    expect(runtime.delivery.owners()).toEqual([]);
    expect(await pathExists(instanceRecordPath(dataDir))).toBe(false);
    expect(await pathExists(instanceLockPath(dataDir))).toBe(false);
    expect(await pathExists(socketPath)).toBe(false);
    await client.waitClosed();
    const firstStop = runtime.stop();
    expect(runtime.stop()).toBe(firstStop);
    await firstStop;
    expect(runtime.address()).toBeUndefined();
  });
});
