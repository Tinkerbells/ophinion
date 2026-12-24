/* eslint-disable sonarjs/no-clear-text-protocols -- browser origin fixtures intentionally use http:// */
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { WebSocket } from 'ws';
import {
  RUNTIME_PROTOCOL_VERSION,
  RUNTIME_WELCOME_TYPE,
  type RuntimeWelcomeResponse,
} from '@ophinion/protocol/runtime';
import { defineSyncCollection, defineSyncTransaction } from '@ophinion/protocol/sync';
import { ConfigStore, SecretStore } from '../llm/index.js';
import { createMemoryCollectionBackend, SyncDomainError } from '../sync/index.js';
import {
  createDaemonRuntime,
  type DaemonRuntime,
  type DaemonRuntimeOptions,
} from './composition.js';
import { parseDaemonMainConfig, startDaemon } from './main.js';

const TEST_TOKEN = 'runtime-integration-token';

type WireMessage = Record<string, unknown>;

function payloadOf(message: WireMessage): Record<string, unknown> {
  const payload = message.payload;
  return typeof payload === 'object' && payload !== null && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {};
}

function errorOf(message: WireMessage): Record<string, unknown> {
  const error = payloadOf(message).error;
  return typeof error === 'object' && error !== null && !Array.isArray(error)
    ? (error as Record<string, unknown>)
    : {};
}

function rawDataToText(data: Buffer | ArrayBuffer | Buffer[]): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => {
    setTimeout(resolveDelay, ms);
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('Condition timed out');
    // Polling is acceptable here: the condition depends on real socket close events.
    await delay(10);
  }
}

class TestClient {
  readonly ws: WebSocket;
  readonly inbox: WireMessage[] = [];
  private readonly waiters: Array<{
    predicate: (message: WireMessage) => boolean;
    resolve: (message: WireMessage) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];
  private readonly closeWaiters: Array<{
    resolve: (code: number | undefined) => void;
    timer: NodeJS.Timeout;
  }> = [];
  private readonly openPromise: Promise<void>;
  private closed = false;
  private closeCode: number | undefined;

  constructor(url: string, options: { origin?: string } = {}) {
    this.ws = new WebSocket(url, options.origin !== undefined ? { origin: options.origin } : {});
    this.ws.on('error', () => undefined);
    this.openPromise = new Promise<void>((resolveOpen, rejectOpen) => {
      this.ws.once('open', () => resolveOpen());
      this.ws.once('error', (error) => rejectOpen(error));
    });
    this.ws.on('message', (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
      if (isBinary) return;
      const text = rawDataToText(data);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return;
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return;
      this.push(parsed as WireMessage);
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

  private push(message: WireMessage): void {
    this.inbox.push(message);
    this.flush();
  }

  private flush(): void {
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (let index = 0; index < this.waiters.length; index += 1) {
        const waiter = this.waiters[index];
        if (waiter === undefined) continue;
        const messageIndex = this.inbox.findIndex(waiter.predicate);
        if (messageIndex < 0) continue;
        const [message] = this.inbox.splice(messageIndex, 1);
        clearTimeout(waiter.timer);
        this.waiters.splice(index, 1);
        index -= 1;
        progressed = true;
        if (message !== undefined) waiter.resolve(message);
      }
    }
  }

  send(message: unknown): void {
    this.ws.send(typeof message === 'string' ? message : JSON.stringify(message));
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

  hasMessage(predicate: (message: WireMessage) => boolean): boolean {
    return this.inbox.some(predicate);
  }

  waitClosed(timeoutMs = 2000): Promise<number | undefined> {
    if (this.closed) return Promise.resolve(this.closeCode);
    return new Promise<number | undefined>((resolveClose, rejectClose) => {
      const timer = setTimeout(() => {
        const index = this.closeWaiters.findIndex((waiter) => waiter.timer === timer);
        if (index >= 0) this.closeWaiters.splice(index, 1);
        rejectClose(new Error('Timed out waiting for close'));
      }, timeoutMs);
      this.closeWaiters.push({
        resolve: (code) => resolveClose(code),
        timer,
      });
    });
  }
}

const runtimes: DaemonRuntime[] = [];
const dirs: string[] = [];
const clients: TestClient[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) {
    try {
      client.ws.close();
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
  const dir = await mkdtemp(join(tmpdir(), 'ophinion-runtime-'));
  dirs.push(dir);
  return dir;
}

async function buildRuntime(
  overrides: Partial<Omit<DaemonRuntimeOptions, 'token'>> & {
    token?: string;
    useTokenFile?: boolean;
  } = {},
): Promise<{ runtime: DaemonRuntime; dataDir: string }> {
  const { useTokenFile = false, token, ...rest } = overrides;
  const dataDir = rest.dataDir ?? (await makeDataDir());
  const runtime = await createDaemonRuntime({
    dataDir,
    ...(useTokenFile ? {} : { token: token ?? TEST_TOKEN }),
    ...rest,
  });
  runtimes.push(runtime);
  return { runtime, dataDir };
}

async function startRuntime(
  overrides: Partial<Omit<DaemonRuntimeOptions, 'token'>> & {
    token?: string;
    useTokenFile?: boolean;
  } = {},
): Promise<{ runtime: DaemonRuntime; dataDir: string; url: string }> {
  const { runtime, dataDir } = await buildRuntime(overrides);
  const address = await runtime.start();
  return { runtime, dataDir, url: address.url };
}

async function connectClient(url: string, options: { origin?: string } = {}): Promise<TestClient> {
  const client = new TestClient(url, options);
  clients.push(client);
  await client.opened();
  return client;
}

async function authenticate(
  client: TestClient,
  token = TEST_TOKEN,
): Promise<RuntimeWelcomeResponse> {
  client.send({
    type: 'runtime.hello',
    requestId: 'hello-1',
    clientId: 'client-1',
    token,
    protocolVersion: RUNTIME_PROTOCOL_VERSION,
  });
  const message = await client.next((candidate) => candidate.type === RUNTIME_WELCOME_TYPE);
  return message as unknown as RuntimeWelcomeResponse;
}

function expectRejectedUpgrade(url: string, origin: string): Promise<number> {
  return new Promise<number>((resolveRejected, rejectRejected) => {
    const ws = new WebSocket(url, { origin });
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

function captureError(operation: () => unknown): unknown {
  try {
    operation();
  } catch (error) {
    return error;
  }
  throw new Error('Expected operation to throw');
}

interface NoteItem {
  id: string;
  text: string;
}

function makeNotesResource() {
  return defineSyncCollection<'notes', { scope: string }, NoteItem>({
    prefix: 'notes',
    key: (args) => args.scope,
    itemId: (item) => item.id,
  });
}

function makeNotesBackend(
  runtime: DaemonRuntime,
  items: Map<string, NoteItem>,
  onActiveChange?: (active: boolean) => void,
) {
  const resource = makeNotesResource();
  const backend = createMemoryCollectionBackend({
    resource,
    sequencer: runtime.sequencer,
    read: async () => ({ items: [...items.values()], meta: null }),
    ...(onActiveChange ? { onActiveChange: (_args, active) => onActiveChange(active) } : {}),
  });
  return { resource, backend };
}

describe('runtime auth, origin, frames and timeouts', () => {
  test('authenticates valid hello and closes on bad/missing token, version mismatch and pre-auth requests', async () => {
    const { url } = await startRuntime();

    const valid = await connectClient(url);
    const welcome = await authenticate(valid);
    expect(welcome.payload).toMatchObject({
      requestId: 'hello-1',
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
      serverVersion: '0.0.0',
    });
    expect(welcome.payload.connectionId.length).toBeGreaterThan(0);

    const badToken = await connectClient(url);
    badToken.send({
      type: 'runtime.hello',
      requestId: 'bad-1',
      clientId: 'client-2',
      token: 'wrong-token',
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
    });
    const badError = await badToken.next((message) => message.type === 'runtime.error');
    expect(errorOf(badError).code).toBe('unauthorized');
    await badToken.waitClosed();

    const missingToken = await connectClient(url);
    missingToken.send({
      type: 'runtime.hello',
      requestId: 'missing-1',
      clientId: 'client-3',
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
    });
    const missingError = await missingToken.next((message) => message.type === 'runtime.error');
    expect(errorOf(missingError).code).toBe('unauthorized');
    await missingToken.waitClosed();

    const badVersion = await connectClient(url);
    badVersion.send({
      type: 'runtime.hello',
      requestId: 'version-1',
      clientId: 'client-4',
      token: TEST_TOKEN,
      protocolVersion: RUNTIME_PROTOCOL_VERSION + 1,
    });
    const versionError = await badVersion.next((message) => message.type === 'runtime.error');
    expect(errorOf(versionError)).toMatchObject({
      code: 'unsupported',
      domainCode: 'protocol_version',
    });
    await badVersion.waitClosed();

    const preAuth = await connectClient(url);
    preAuth.send({ type: 'notes.sync.request', requestId: 'pre-1', args: { scope: 'a' } });
    const preAuthError = await preAuth.next((message) => message.type === 'runtime.error');
    expect(errorOf(preAuthError).code).toBe('unauthorized');
    expect(payloadOf(preAuthError).requestId).toBe('pre-1');
    await preAuth.waitClosed();
  });

  test('rejects disallowed browser origins and honors explicit allowlists', async () => {
    const { url } = await startRuntime();
    await expect(expectRejectedUpgrade(url, 'http://evil.example')).resolves.toBe(403);
    const loopback = await connectClient(url, { origin: 'http://localhost:43210' });
    await authenticate(loopback);

    const { url: allowlistedUrl } = await startRuntime({
      allowedOrigins: ['http://app.example'],
    });
    await expect(expectRejectedUpgrade(allowlistedUrl, 'http://localhost:3000')).resolves.toBe(403);
    const allowed = await connectClient(allowlistedUrl, { origin: 'http://app.example' });
    await authenticate(allowed);
  });

  test('handles malformed, unknown and oversized frames and keeps the connection usable', async () => {
    const { url } = await startRuntime({ maxFrameBytes: 256, maxPayloadBytes: 512 });
    const client = await connectClient(url);
    await authenticate(client);

    client.send('not json');
    expect(errorOf(await client.next((message) => message.type === 'runtime.error')).code).toBe(
      'invalid_request',
    );

    client.send(JSON.stringify([]));
    expect(errorOf(await client.next((message) => message.type === 'runtime.error')).code).toBe(
      'invalid_request',
    );

    client.ws.send(Buffer.from('binary'), { binary: true });
    expect(errorOf(await client.next((message) => message.type === 'runtime.error')).code).toBe(
      'invalid_request',
    );

    client.send({
      type: 'runtime.ping',
      requestId: 'ping-1',
      sentAt: '2026-12-25T00:00:00.000Z',
    });
    expect((await client.next((message) => message.type === 'runtime.pong')).type).toBe(
      'runtime.pong',
    );

    client.send({ type: 'unknown.message', requestId: 'unknown-1' });
    const unknownError = await client.next(
      (message) => message.type === 'runtime.error' && payloadOf(message).requestId === 'unknown-1',
    );
    expect(errorOf(unknownError).code).toBe('invalid_request');

    client.send({ type: 'runtime.hello', requestId: 'again-1' });
    expect(errorOf(await client.next((message) => message.type === 'runtime.error')).code).toBe(
      'invalid_request',
    );

    client.send({
      type: 'runtime.ping',
      requestId: 'big-1',
      sentAt: 'x'.repeat(300),
    });
    const tooLarge = await client.next((message) => message.type === 'runtime.error');
    expect(errorOf(tooLarge).code).toBe('too_large');

    client.send({ type: 'runtime.ping', requestId: 'still-alive' });
    expect((await client.next((message) => message.type === 'runtime.pong')).type).toBe(
      'runtime.pong',
    );

    client.send('z'.repeat(1024));
    expect(await client.waitClosed()).toBe(1009);
  });

  test('times out unauthenticated handshakes without affecting other connections', async () => {
    // Real timers are intentional: this exercises the server's handshake timeout.
    const { url } = await startRuntime({ handshakeTimeoutMs: 80 });
    const idle = await connectClient(url);
    const timeoutError = await idle.next((message) => message.type === 'runtime.error', 1000);
    expect(errorOf(timeoutError).code).toBe('unauthorized');
    await idle.waitClosed(1000);

    const valid = await connectClient(url);
    const welcome = await authenticate(valid);
    expect(welcome.payload.requestId).toBe('hello-1');
  });

  test('terminates connections that miss pong deadlines', async () => {
    // Real timers are intentional: this exercises the WebSocket heartbeat interval.
    const { url } = await startRuntime({ heartbeatIntervalMs: 40 });
    const dead = new WebSocket(url, { autoPong: false });
    dead.on('error', () => undefined);
    const closedCode = await new Promise<number>((resolveClose, rejectClose) => {
      const timer = setTimeout(() => {
        dead.terminate();
        rejectClose(new Error('Timed out waiting for heartbeat termination'));
      }, 1500);
      dead.on('close', (code: number) => {
        clearTimeout(timer);
        resolveClose(code);
      });
    });
    expect(closedCode).toBe(1006);

    const alive = await connectClient(url);
    await authenticate(alive);
    await delay(150);
    alive.send({ type: 'runtime.ping', requestId: 'heartbeat-alive' });
    await alive.next(
      (message) =>
        message.type === 'runtime.pong' && payloadOf(message).requestId === 'heartbeat-alive',
    );
  });
});

describe('runtime routing and lifecycle', () => {
  test('reports unexpected handler failures and returns generic internal envelopes', async () => {
    const errors: Array<{ error: unknown; context: string }> = [];
    const { runtime, url } = await startRuntime({
      onError: (error, context) => errors.push({ error, context }),
    });
    const failingResource = defineSyncCollection<'failing', { scope: string }, NoteItem>({
      prefix: 'failing',
      key: (args) => args.scope,
      itemId: (item) => item.id,
    });
    runtime.registerResource({
      resource: failingResource,
      backend: {
        read: async () => {
          throw new Error('secret detail /private/path');
        },
        subscribe: () => () => undefined,
      },
    });

    const client = await connectClient(url);
    await authenticate(client);
    client.send({ type: 'failing.sync.request', requestId: 'fail-1', args: { scope: 'a' } });
    const response = await client.next((message) => message.type === 'failing.sync.response');
    expect(payloadOf(response).error).toMatchObject({
      code: 'internal',
      message: 'Internal error',
    });
    expect(JSON.stringify(payloadOf(response))).not.toContain('secret');
    expect(errors.some((entry) => String(entry.error).includes('secret detail'))).toBe(true);

    client.send({ type: 'runtime.ping', requestId: 'after-failure' });
    await client.next(
      (message) =>
        message.type === 'runtime.pong' && payloadOf(message).requestId === 'after-failure',
    );
  });

  test('rejects duplicate resource and transaction routes and registrations after stop', async () => {
    const { runtime } = await buildRuntime();
    const notes = makeNotesResource();
    const items = new Map<string, NoteItem>();
    const { backend } = makeNotesBackend(runtime, items);
    runtime.registerResource({ resource: notes, backend });

    const duplicateResource = captureError(() =>
      runtime.registerResource({ resource: notes, backend }),
    );
    expect(duplicateResource).toMatchObject({ code: 'conflict' });

    const samePrefixTransaction = defineSyncTransaction<
      'notes',
      { scope: string },
      { text: string }
    >({
      prefix: 'notes',
      key: (args) => args.scope,
    });
    runtime.registerTransaction({
      transaction: samePrefixTransaction,
      commit: () => ({ status: 'accepted', syncId: 1 }),
    });
    const duplicateTransaction = captureError(() =>
      runtime.registerTransaction({
        transaction: samePrefixTransaction,
        commit: () => ({ status: 'accepted', syncId: 2 }),
      }),
    );
    expect(duplicateTransaction).toMatchObject({ code: 'conflict' });

    await runtime.stop();
    const afterStop = captureError(() => runtime.registerResource({ resource: notes, backend }));
    expect(afterStop).toMatchObject({ code: 'unavailable' });
    await expect(runtime.start()).rejects.toMatchObject({ code: 'unavailable' });
  });

  test('serves sync snapshot, delta and live updates with shared global sync ids', async () => {
    const { runtime, url } = await startRuntime();
    const notesItems = new Map<string, NoteItem>([['n1', { id: 'n1', text: 'one' }]]);
    const notes = makeNotesBackend(runtime, notesItems);
    runtime.registerResource({ resource: notes.resource, backend: notes.backend });

    const tagsResource = defineSyncCollection<'tags', { scope: string }, { id: string }>({
      prefix: 'tags',
      key: (args) => args.scope,
      itemId: (item) => item.id,
    });
    const tagsItems = new Map<string, { id: string }>([['t1', { id: 't1' }]]);
    const tagsBackend = createMemoryCollectionBackend({
      resource: tagsResource,
      sequencer: runtime.sequencer,
      read: async () => ({ items: [...tagsItems.values()], meta: null }),
    });
    runtime.registerResource({ resource: tagsResource, backend: tagsBackend });

    const client = await connectClient(url);
    await authenticate(client);
    client.send({
      type: 'notes.sync.request',
      requestId: 'notes-1',
      args: { scope: 'shared' },
      subscribe: {},
    });
    const snapshot = await client.next((message) => message.type === 'notes.sync.response');
    const snapshotPayload = payloadOf(snapshot);
    const snapshotSync = snapshotPayload.sync as {
      mode: string;
      epoch: string;
      headSyncId: number;
    };
    expect(snapshotPayload.error).toBeNull();
    expect(snapshotSync.mode).toBe('snapshot');
    expect(snapshotPayload.subscriptionId).toEqual(expect.any(String));
    const snapshotItems = (snapshotPayload.snapshot as { items: Array<{ value: NoteItem }> }).items;
    expect(snapshotItems.map((item) => item.value.text)).toEqual(['one']);
    const subscriptionId = snapshotPayload.subscriptionId as string;

    notesItems.set('n1', { id: 'n1', text: 'two' });
    await notes.backend.upsert({ scope: 'shared' }, { id: 'n1', text: 'two' });
    const live = await client.next(
      (message) =>
        message.type === 'notes.update' && payloadOf(message).subscriptionId === subscriptionId,
    );
    const livePayload = payloadOf(live);
    expect(livePayload.syncId as number).toBeGreaterThan(snapshotSync.headSyncId);
    const liveEvent = livePayload.event as { upserts: Array<{ value: NoteItem }> };
    expect(liveEvent.upserts[0]?.value.text).toBe('two');
    const liveSyncId = livePayload.syncId as number;

    client.send({
      type: 'notes.sync.request',
      requestId: 'notes-2',
      args: { scope: 'shared' },
      sync: { epoch: snapshotSync.epoch, afterSyncId: snapshotSync.headSyncId },
    });
    const delta = await client.next((message) => message.type === 'notes.sync.response');
    const deltaPayload = payloadOf(delta);
    expect((deltaPayload.sync as { mode: string }).mode).toBe('changes');
    const deltaBody = deltaPayload.delta as { upserts: Array<{ syncId: number; value: NoteItem }> };
    expect(deltaBody.upserts[0]).toMatchObject({ syncId: liveSyncId, value: { text: 'two' } });

    client.send({ type: 'tags.sync.request', requestId: 'tags-1', args: { scope: 'shared' } });
    const tags = await client.next((message) => message.type === 'tags.sync.response');
    const tagsSync = payloadOf(tags).sync as { headSyncId: number };
    expect(tagsSync.headSyncId).toBeGreaterThan(liveSyncId);
  });

  test('routes transactions with accept, rejection, idempotency and conflict handling', async () => {
    const { runtime, url } = await startRuntime();
    const notesItems = new Map<string, NoteItem>();
    const notes = makeNotesBackend(runtime, notesItems);
    runtime.registerResource({ resource: notes.resource, backend: notes.backend });

    let applies = 0;
    const transaction = defineSyncTransaction<'notes.ops', { scope: string }, { text: string }>({
      prefix: 'notes.ops',
      key: (args) => args.scope,
    });
    runtime.registerTransaction({
      transaction,
      authorize: (request) => {
        if (request.args.scope === 'forbidden') {
          throw new SyncDomainError({ code: 'unauthorized', message: 'Forbidden scope' });
        }
      },
      commit: async (request) => {
        if (request.intent.text === 'reject') {
          return {
            status: 'rejected',
            error: new SyncDomainError({ code: 'rejected', message: 'Intent rejected' }),
          };
        }
        applies += 1;
        const item: NoteItem = { id: `n${applies}`, text: request.intent.text };
        notesItems.set(item.id, item);
        await notes.backend.upsert({ scope: request.args.scope }, item);
        return { status: 'accepted', syncId: runtime.sequencer.current() };
      },
    });

    const client = await connectClient(url);
    await authenticate(client);
    client.send({
      type: 'notes.sync.request',
      requestId: 'sub-notes',
      args: { scope: 'a' },
      subscribe: {},
    });
    await client.next((message) => message.type === 'notes.sync.response');

    client.send({
      type: 'notes.ops.transaction.request',
      requestId: 'tx-1',
      clientId: 'client-a',
      transactionId: 1,
      args: { scope: 'a' },
      intent: { text: 'hello' },
    });
    const response = await client.next(
      (message) => message.type === 'notes.ops.transaction.response',
    );
    const payload = payloadOf(response);
    expect(payload).toMatchObject({
      requestId: 'tx-1',
      transactionId: 1,
      status: 'accepted',
      error: null,
    });
    expect(payload.syncId).toEqual(expect.any(Number));
    expect(applies).toBe(1);
    await client.next(
      (message) =>
        message.type === 'notes.update' &&
        (payloadOf(message).event as { upserts?: Array<{ value: NoteItem }> })?.upserts?.[0]?.value
          .text === 'hello',
    );

    client.send({
      type: 'notes.ops.transaction.request',
      requestId: 'tx-1-retry',
      clientId: 'client-a',
      transactionId: 1,
      args: { scope: 'a' },
      intent: { text: 'hello' },
    });
    const replay = await client.next(
      (message) =>
        message.type === 'notes.ops.transaction.response' &&
        payloadOf(message).requestId === 'tx-1-retry',
    );
    expect(payloadOf(replay)).toMatchObject({
      status: 'accepted',
      syncId: payload.syncId,
      error: null,
    });
    expect(applies).toBe(1);

    client.send({
      type: 'notes.ops.transaction.request',
      requestId: 'tx-1-conflict',
      clientId: 'client-a',
      transactionId: 1,
      args: { scope: 'a' },
      intent: { text: 'different' },
    });
    const conflict = await client.next(
      (message) =>
        message.type === 'notes.ops.transaction.response' &&
        payloadOf(message).requestId === 'tx-1-conflict',
    );
    expect(payloadOf(conflict)).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'sync.transaction_conflict' },
    });

    client.send({
      type: 'notes.ops.transaction.request',
      requestId: 'tx-2',
      clientId: 'client-a',
      transactionId: 2,
      args: { scope: 'a' },
      intent: { text: 'reject' },
    });
    const rejected = await client.next(
      (message) =>
        message.type === 'notes.ops.transaction.response' &&
        payloadOf(message).requestId === 'tx-2',
    );
    expect(payloadOf(rejected)).toMatchObject({
      status: 'rejected',
      error: { code: 'rejected' },
    });

    client.send({
      type: 'notes.ops.transaction.request',
      requestId: 'tx-3',
      clientId: 'client-a',
      transactionId: 3,
      args: { scope: 'forbidden' },
      intent: { text: 'denied' },
    });
    const unauthorized = await client.next(
      (message) =>
        message.type === 'notes.ops.transaction.response' &&
        payloadOf(message).requestId === 'tx-3',
    );
    expect(payloadOf(unauthorized)).toMatchObject({
      status: 'rejected',
      error: { code: 'unauthorized' },
    });

    client.send({ type: 'notes.ops.transaction.request', requestId: 'tx-bad' });
    const malformed = await client.next((message) => message.type === 'runtime.error');
    expect(errorOf(malformed).code).toBe('invalid_request');
  });

  test('routes llm settings as local admin and updates projections and routing cache', async () => {
    const { runtime, url } = await startRuntime();
    runtime.llm.providerRegistry.register({
      type: 'test-provider',
      label: 'Test Provider',
      configFields: [
        { key: 'endpoint', label: 'Endpoint', kind: 'text', required: true },
        { key: 'apiKey', label: 'API Key', kind: 'secret' },
      ],
      createAdapter: () => ({
        capabilities: () => ({
          structuredOutput: true,
          streaming: false,
          vision: false,
          toolCalling: true,
          harnessTools: false,
          coreMcpTools: false,
          toolCategories: ['other'],
          permissionTiers: ['no_tools'],
          usageReporting: false,
          costReporting: false,
          modelDiscovery: true,
        }),
        status: async () => ({ state: 'ready' }),
        listCatalog: async () => ({
          models: [{ id: 'model-a', label: 'Model A', supportsTools: true }],
        }),
      }),
    });

    const client = await connectClient(url);
    await authenticate(client);
    client.send({
      type: 'llm.providers.sync.request',
      requestId: 'providers-sub',
      args: {},
      subscribe: {},
    });
    const providersSnapshot = await client.next(
      (message) => message.type === 'llm.providers.sync.response',
    );
    const providersSubId = payloadOf(providersSnapshot).subscriptionId as string;

    client.send({
      type: 'llm.routing.sync.request',
      requestId: 'routing-sub',
      args: {},
      subscribe: {},
    });
    const routingSnapshot = await client.next(
      (message) => message.type === 'llm.routing.sync.response',
    );
    const routingSubId = payloadOf(routingSnapshot).subscriptionId as string;

    client.send({
      type: 'llm.settings.request',
      requestId: 'settings-1',
      action: 'setProviderConfig',
      args: {
        config: {
          id: 'cfg-1',
          type: 'test-provider',
          label: 'Configured provider',
          enabled: true,
          settings: { endpoint: 'https://provider.example.test' },
          tools: { enabled: false, disabledTools: [] },
        },
      },
    });
    const providerResponse = await client.next(
      (message) =>
        message.type === 'llm.settings.response' && payloadOf(message).requestId === 'settings-1',
    );
    expect(payloadOf(providerResponse)).toMatchObject({
      action: 'setProviderConfig',
      error: null,
      result: { snapshot: { id: 'cfg-1' } },
    });
    const providerUpdate = await client.next(
      (message) =>
        message.type === 'llm.providers.update' &&
        payloadOf(message).subscriptionId === providersSubId,
    );
    const providerDelta = payloadOf(providerUpdate).event as {
      upserts: Array<{ value: { id: string } }>;
    };
    expect(providerDelta.upserts[0]?.value.id).toBe('cfg-1');

    client.send({
      type: 'llm.settings.request',
      requestId: 'settings-refresh',
      action: 'refreshCatalog',
      args: { configId: 'cfg-1' },
    });
    const refreshResponse = await client.next(
      (message) =>
        message.type === 'llm.settings.response' &&
        payloadOf(message).requestId === 'settings-refresh',
    );
    expect(payloadOf(refreshResponse)).toMatchObject({ action: 'refreshCatalog', error: null });

    client.send({
      type: 'llm.settings.request',
      requestId: 'settings-2',
      action: 'setRouting',
      args: {
        routing: {
          defaultRoute: { configId: 'cfg-1', model: 'model-a' },
          purposes: {},
        },
      },
    });
    const routingResponse = await client.next(
      (message) =>
        message.type === 'llm.settings.response' && payloadOf(message).requestId === 'settings-2',
    );
    expect(payloadOf(routingResponse)).toMatchObject({
      action: 'setRouting',
      error: null,
      result: {
        routing: { defaultRoute: { configId: 'cfg-1', model: 'model-a' } },
      },
    });
    expect(runtime.llm.getRoutingConfig()?.defaultRoute.configId).toBe('cfg-1');
    const routingUpdate = await client.next(
      (message) =>
        message.type === 'llm.routing.update' && payloadOf(message).subscriptionId === routingSubId,
    );
    const routingDelta = payloadOf(routingUpdate).event as {
      upserts: Array<{ value: { defaultRoute: { configId: string } } }>;
    };
    expect(routingDelta.upserts[0]?.value.defaultRoute.configId).toBe('cfg-1');

    client.send({ type: 'llm.settings.request', requestId: 'settings-bad' });
    const malformedSettings = await client.next(
      (message) =>
        message.type === 'llm.settings.response' && payloadOf(message).requestId === 'settings-bad',
    );
    expect((payloadOf(malformedSettings).error as { code: string }).code).toBe('invalid_request');
  });

  test('isolates unsubscribe per connection and cleans up subscriptions on close', async () => {
    const { runtime, url } = await startRuntime();
    const activeChanges: boolean[] = [];
    const notesItems = new Map<string, NoteItem>([['n1', { id: 'n1', text: 'one' }]]);
    const notes = makeNotesBackend(runtime, notesItems, (active) => activeChanges.push(active));
    runtime.registerResource({ resource: notes.resource, backend: notes.backend });

    const clientA = await connectClient(url);
    const clientB = await connectClient(url);
    await authenticate(clientA);
    await authenticate(clientB);

    clientA.send({
      type: 'notes.sync.request',
      requestId: 'a-sub',
      args: { scope: 'shared' },
      subscribe: {},
    });
    const aSnapshot = await clientA.next((message) => message.type === 'notes.sync.response');
    const subA = payloadOf(aSnapshot).subscriptionId as string;

    clientB.send({
      type: 'notes.sync.request',
      requestId: 'b-sub',
      args: { scope: 'shared' },
      subscribe: {},
    });
    const bSnapshot = await clientB.next((message) => message.type === 'notes.sync.response');
    const subB = payloadOf(bSnapshot).subscriptionId as string;
    expect(subA).not.toBe(subB);
    expect(activeChanges.filter((active) => active)).toHaveLength(1);
    expect(runtime.delivery.owners()).toHaveLength(2);

    clientA.send({ type: 'runtime.unsubscribe', requestId: 'unsub-a', subscriptionId: subA });
    const unsubscribed = await clientA.next(
      (message) =>
        message.type === 'runtime.unsubscribe.response' &&
        payloadOf(message).requestId === 'unsub-a',
    );
    expect(payloadOf(unsubscribed)).toEqual({ requestId: 'unsub-a', released: true });
    expect(runtime.delivery.owners()).toHaveLength(1);

    clientB.send({ type: 'runtime.unsubscribe', requestId: 'unsub-bad', subscriptionId: subA });
    const notFound = await clientB.next(
      (message) => message.type === 'runtime.error' && payloadOf(message).requestId === 'unsub-bad',
    );
    expect(errorOf(notFound).code).toBe('not_found');
    expect(runtime.delivery.owners()).toHaveLength(1);

    notesItems.set('n1', { id: 'n1', text: 'two' });
    await notes.backend.upsert({ scope: 'shared' }, { id: 'n1', text: 'two' });
    await clientB.next(
      (message) => message.type === 'notes.update' && payloadOf(message).subscriptionId === subB,
    );
    clientA.send({ type: 'runtime.ping', requestId: 'a-ping' });
    await clientA.next(
      (message) => message.type === 'runtime.pong' && payloadOf(message).requestId === 'a-ping',
    );
    expect(clientA.hasMessage((message) => message.type === 'notes.update')).toBe(false);

    notesItems.set('n1', { id: 'n1', text: 'three' });
    await notes.backend.upsert({ scope: 'shared' }, { id: 'n1', text: 'three' });
    const thirdUpdate = await clientB.next(
      (message) =>
        message.type === 'notes.update' &&
        payloadOf(message).subscriptionId === subB &&
        (payloadOf(message).event as { upserts?: Array<{ value: NoteItem }> })?.upserts?.[0]?.value
          .text === 'three',
    );
    expect(payloadOf(thirdUpdate).subscriptionId).toBe(subB);

    clientB.ws.close();
    await clientB.waitClosed();
    await waitFor(() => activeChanges.includes(false) && runtime.delivery.owners().length === 0);
    const detachCount = activeChanges.filter((active) => active === false).length;
    expect(detachCount).toBe(1);

    notesItems.set('n1', { id: 'n1', text: 'after-close' });
    await notes.backend.upsert({ scope: 'shared' }, { id: 'n1', text: 'after-close' });
    expect(clientB.hasMessage((message) => message.type === 'notes.update')).toBe(false);
  });

  test('restores persisted LLM configuration and routing cache on startup without network', async () => {
    const dataDir = await makeDataDir();
    const secrets = new SecretStore({ dataDir });
    await secrets.reload();
    const configStore = new ConfigStore({ dataDir, secrets });
    await configStore.reload();
    await configStore.upsertProvider({
      id: 'persisted-provider',
      type: 'openai-compatible',
      label: 'Persisted provider',
      enabled: true,
      settings: { baseUrl: 'https://provider.example.test', model: 'model-a' },
      tools: { enabled: false, disabledTools: [] },
    });
    await configStore.setRouting({
      defaultRoute: { configId: 'persisted-provider', model: 'model-a' },
      purposes: {},
    });
    await configStore.upsertMcpServer({
      id: 'persisted-mcp',
      label: 'Persisted MCP',
      enabled: false,
      transport: 'stdio',
      command: 'node',
      args: ['server.js'],
      envKeys: ['API_KEY'],
    });

    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error('network disabled');
    }) as typeof fetch;
    try {
      const { runtime } = await buildRuntime({ dataDir });
      expect(fetchCalls).toBe(0);
      expect(runtime.llm.providerRegistry.getConfig('persisted-provider')).toMatchObject({
        id: 'persisted-provider',
        type: 'openai-compatible',
      });
      expect(runtime.llm.getRoutingConfig()?.defaultRoute.configId).toBe('persisted-provider');
      expect(runtime.llm.mcp.getSnapshot('persisted-mcp')?.id).toBe('persisted-mcp');
      expect(runtime.llm.projections.providers.getItem('persisted-provider')).toMatchObject({
        id: 'persisted-provider',
        status: { state: 'unreachable', diagnostic: 'Provider status has not been checked yet' },
      });
      expect(runtime.llm.projections.routing.listItems()).toEqual([
        expect.objectContaining({
          defaultRoute: { configId: 'persisted-provider', model: 'model-a' },
        }),
      ]);
      expect(runtime.llm.projections.toolSources.getItem('web')).toMatchObject({ id: 'web' });
      expect(runtime.llm.projections.toolGroups.currentMeta).toEqual({ enabled: false });
      await runtime.stop();
      expect(fetchCalls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('starts empty without network, creates the token file, closes plugin host and stops idempotently', async () => {
    const dataDir = await makeDataDir();
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error('network disabled');
    }) as typeof fetch;
    try {
      const runtime = await createDaemonRuntime({ dataDir });
      runtimes.push(runtime);
      const address = await runtime.start();
      expect(fetchCalls).toBe(0);
      expect(runtime.pluginHost.getSnapshot()).toEqual({ plugins: [] });
      expect(runtime.llm.projections.providers.listItems()).toEqual([]);
      expect(runtime.llm.projections.routing.listItems()).toEqual([]);

      const runtimeDir = join(dataDir, 'runtime');
      const tokenFile = join(runtimeDir, 'token');
      expect((await stat(runtimeDir)).mode & 0o777).toBe(0o700);
      expect((await stat(tokenFile)).mode & 0o777).toBe(0o600);
      const token = (await readFile(tokenFile, 'utf8')).trim();
      const client = await connectClient(address.url);
      const welcome = await authenticate(client, token);
      expect(welcome.payload.protocolVersion).toBe(RUNTIME_PROTOCOL_VERSION);
      client.send({
        type: 'llm.routing.sync.request',
        requestId: 'routing-shutdown-sub',
        args: {},
        subscribe: {},
      });
      await client.next((message) => message.type === 'llm.routing.sync.response');
      expect(runtime.delivery.owners()).toHaveLength(1);

      const firstStop = runtime.stop();
      const secondStop = runtime.stop();
      expect(secondStop).toBe(firstStop);
      await firstStop;
      expect(fetchCalls).toBe(0);
      expect(runtime.delivery.owners()).toEqual([]);
      await client.waitClosed();
      expect(() => runtime.pluginHost.subscribe(() => undefined)).toThrow();
      await expect(runtime.start()).rejects.toMatchObject({ code: 'unavailable' });
      await runtime.pluginHost.close();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('connection close during authorize releases no backend subscription', async () => {
    const { runtime, url } = await startRuntime();
    const notes = makeNotesResource();
    let activeSubscriptions = 0;
    const { backend } = makeNotesBackend(runtime, new Map<string, NoteItem>(), (active) => {
      if (active) activeSubscriptions += 1;
    });
    let resolveGate!: () => void;
    const gate = new Promise<void>((resolvePromise) => {
      resolveGate = resolvePromise;
    });
    let resolveEntered!: () => void;
    const entered = new Promise<void>((resolvePromise) => {
      resolveEntered = resolvePromise;
    });
    runtime.registerResource({
      resource: notes,
      backend,
      authorize: async () => {
        resolveEntered();
        await gate;
      },
    });
    const client = await connectClient(url);
    await authenticate(client);
    client.send({
      type: notes.requestType,
      requestId: 'close-race',
      args: { scope: 'one' },
      subscribe: {},
    });
    await entered;
    client.ws.close();
    await client.waitClosed();
    resolveGate();
    await delay(50);
    expect(activeSubscriptions).toBe(0);
    expect(runtime.delivery.owners()).toEqual([]);
  });

  test('serves learning graph/plan transactions, live updates, rejections and restart replay', async () => {
    const dataDir = await makeDataDir();
    const first = await startRuntime({ dataDir });
    const client = await connectClient(first.url);
    await authenticate(client);

    client.send({
      type: 'learning.graph.sync.request',
      requestId: 'graph-sub',
      args: {},
      subscribe: {},
    });
    const graphSub = await client.next(
      (message) =>
        message.type === 'learning.graph.sync.response' &&
        payloadOf(message).requestId === 'graph-sub',
    );
    expect(payloadOf(graphSub).subscriptionId).toEqual(expect.any(String));
    expect(payloadOf(graphSub).snapshot).toMatchObject({ items: [], meta: { total: 0 } });

    client.send({
      type: 'learning.plan.sync.request',
      requestId: 'plan-sub',
      args: {},
      subscribe: {},
    });
    const planSub = await client.next(
      (message) =>
        message.type === 'learning.plan.sync.response' &&
        payloadOf(message).requestId === 'plan-sub',
    );
    expect(payloadOf(planSub).subscriptionId).toEqual(expect.any(String));
    expect(payloadOf(planSub).snapshot).toMatchObject({
      items: [],
      meta: { limit: 20, totalEligible: 0, remaining: 0 },
    });
    expect(
      (payloadOf(planSub).snapshot as { meta: { generatedAt: unknown } }).meta.generatedAt,
    ).toEqual(expect.any(String));

    const sendGraph = async (requestId: string, transactionId: number, intent: unknown) => {
      client.send({
        type: 'learning.graph.transaction.request',
        requestId,
        clientId: 'learning-client',
        transactionId,
        args: {},
        intent,
      });
      return client.next(
        (message) =>
          message.type === 'learning.graph.transaction.response' &&
          payloadOf(message).requestId === requestId,
      );
    };
    const sendAttempt = async (requestId: string, transactionId: number, attempt: unknown) => {
      client.send({
        type: 'learning.attempts.transaction.request',
        requestId,
        clientId: 'learning-client',
        transactionId,
        args: {},
        intent: { kind: 'recordAttempt', attempt },
      });
      return client.next(
        (message) =>
          message.type === 'learning.attempts.transaction.response' &&
          payloadOf(message).requestId === requestId,
      );
    };
    const readGraph = async (requestId: string) => {
      client.send({ type: 'learning.graph.sync.request', requestId, args: {} });
      const response = await client.next(
        (message) =>
          message.type === 'learning.graph.sync.response' &&
          payloadOf(message).requestId === requestId,
      );
      return payloadOf(response).snapshot as {
        items: Array<{ value: Record<string, unknown> }>;
      };
    };
    const readPlan = async (requestId: string) => {
      client.send({ type: 'learning.plan.sync.request', requestId, args: {} });
      const response = await client.next(
        (message) =>
          message.type === 'learning.plan.sync.response' &&
          payloadOf(message).requestId === requestId,
      );
      return payloadOf(response).snapshot as {
        items: Array<{ value: Record<string, unknown> }>;
      };
    };

    const upsertA = await sendGraph('tx-1', 1, {
      kind: 'upsertConcept',
      concept: { id: 'a', title: 'Concept A', topic: 'math' },
    });
    expect(payloadOf(upsertA)).toMatchObject({ status: 'accepted', error: null });
    await sendGraph('tx-2', 2, {
      kind: 'upsertConcept',
      concept: { id: 'b', title: 'Concept B', topic: 'history' },
    });
    await sendGraph('tx-3', 3, {
      kind: 'setPrerequisites',
      conceptId: 'b',
      prerequisites: ['a'],
    });
    expect(client.hasMessage((message) => message.type === 'learning.graph.update')).toBe(true);
    expect(client.hasMessage((message) => message.type === 'learning.plan.update')).toBe(true);

    const graphBefore = await readGraph('graph-read-1');
    const byId = new Map(graphBefore.items.map((item) => [String(item.value.id), item.value]));
    expect(byId.get('a')).toMatchObject({ mastery: 'unseen', unlocked: true });
    expect(byId.get('b')).toMatchObject({ mastery: 'unseen', unlocked: false });

    const planBefore = await readPlan('plan-read-1');
    expect(planBefore.items.map((item) => item.value.conceptId)).toEqual(['a']);
    expect(planBefore.items[0]?.value).toMatchObject({ reason: 'new' });

    await sendAttempt('attempt-1', 4, {
      conceptId: 'a',
      mode: 'diagnostic',
      outcome: 'correct',
    });
    const graphAfterDiagnostic = await readGraph('graph-read-2');
    const afterDiagnostic = new Map(
      graphAfterDiagnostic.items.map((item) => [String(item.value.id), item.value]),
    );
    expect(afterDiagnostic.get('a')).toMatchObject({
      mastery: 'mastered',
      masterySource: 'diagnostic',
    });
    const planAfterDiagnostic = await readPlan('plan-read-2');
    expect(planAfterDiagnostic.items.map((item) => item.value.conceptId)).toEqual(['b']);
    expect(planAfterDiagnostic.items[0]?.value).toMatchObject({ reason: 'new' });

    await sendAttempt('attempt-2', 5, {
      conceptId: 'b',
      mode: 'recall',
      outcome: 'partial',
      selfExplanation: 'missed one step',
    });
    const planRelearn = await readPlan('plan-read-3');
    expect(planRelearn.items[0]?.value).toMatchObject({
      conceptId: 'b',
      reason: 'relearn',
      unmetPrerequisites: [],
    });

    const duplicateAttempt = await sendAttempt('attempt-2-retry', 5, {
      conceptId: 'b',
      mode: 'recall',
      outcome: 'partial',
      selfExplanation: 'missed one step',
    });
    expect(payloadOf(duplicateAttempt)).toMatchObject({ status: 'accepted', error: null });
    const graphAfterDuplicate = await readGraph('graph-read-3');
    const duplicateB = graphAfterDuplicate.items.find((item) => item.value.id === 'b')?.value;
    expect(duplicateB).toMatchObject({ attemptCount: 1, mastery: 'learning' });

    const cycle = await sendGraph('tx-cycle', 6, {
      kind: 'setPrerequisites',
      conceptId: 'a',
      prerequisites: ['b'],
    });
    expect(payloadOf(cycle)).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'learning.prerequisite_cycle' },
    });

    await first.runtime.stop();
    const restarted = await startRuntime({ dataDir });
    const client2 = await connectClient(restarted.url);
    await authenticate(client2);
    client2.send({ type: 'learning.graph.sync.request', requestId: 'restart-graph', args: {} });
    const restartedGraph = await client2.next(
      (message) =>
        message.type === 'learning.graph.sync.response' &&
        payloadOf(message).requestId === 'restart-graph',
    );
    const restartedItems = (
      payloadOf(restartedGraph).snapshot as {
        items: Array<{ value: Record<string, unknown> }>;
      }
    ).items;
    const restartedById = new Map(
      restartedItems.map((item) => [String(item.value.id), item.value]),
    );
    expect(restartedById.get('a')).toMatchObject({ mastery: 'mastered' });
    expect(restartedById.get('b')).toMatchObject({ mastery: 'learning', attemptCount: 1 });
  });

  test('process entry configuration starts and stops with the injected token', async () => {
    const dataDir = await makeDataDir();
    const defaults = parseDaemonMainConfig({ OPHINION_DATA_DIR: dataDir });
    expect(defaults).toEqual({ dataDir: resolve(dataDir), host: '127.0.0.1', port: 0 });
    expect(
      parseDaemonMainConfig({
        OPHINION_DATA_DIR: dataDir,
        OPHINION_DAEMON_TOKEN: '  trimmed-token  ',
        OPHINION_DAEMON_ORIGINS: '  ',
      }),
    ).toEqual({
      dataDir: resolve(dataDir),
      host: '127.0.0.1',
      port: 0,
      token: 'trimmed-token',
    });

    const configured = parseDaemonMainConfig({
      OPHINION_DATA_DIR: dataDir,
      OPHINION_DAEMON_HOST: '127.0.0.1',
      OPHINION_DAEMON_PORT: '1234',
      OPHINION_DAEMON_TOKEN: 'main-token',
      OPHINION_DAEMON_ORIGINS: 'http://a.example, http://b.example',
    });
    expect(configured).toEqual({
      dataDir: resolve(dataDir),
      host: '127.0.0.1',
      port: 1234,
      token: 'main-token',
      allowedOrigins: ['http://a.example', 'http://b.example'],
    });
    expect(() =>
      parseDaemonMainConfig({ OPHINION_DATA_DIR: dataDir, OPHINION_DAEMON_PORT: 'bad' }),
    ).toThrow(RangeError);

    const started = await startDaemon({
      OPHINION_DATA_DIR: dataDir,
      OPHINION_DAEMON_HOST: '127.0.0.1',
      OPHINION_DAEMON_PORT: '0',
      OPHINION_DAEMON_TOKEN: 'main-token',
    });
    runtimes.push(started.runtime);
    expect(started.address.port).toBeGreaterThan(0);
    expect(started.address.url).toContain(`:${started.address.port}`);
    const client = await connectClient(started.address.url);
    await authenticate(client, 'main-token');
    await started.stop();
  });
});
