/* eslint-disable sonarjs/no-clear-text-protocols -- browser origin fixtures intentionally use http:// */
import { fork, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import {
  ChatSessionSummarySchema,
  ChatSessionsEventSchema,
  ChatTranscriptSnapshotSchema,
  StudyResultSchema,
  TaskSubmitResponseSchema,
  type TaskContentDelta,
  type TaskContentSnapshot,
  type TaskRecord,
} from '@ophinion/protocol/llm';
import {
  RUNTIME_PROTOCOL_VERSION,
  RUNTIME_WELCOME_TYPE,
  type RuntimeWelcomeResponse,
} from '@ophinion/protocol/runtime';
import {
  defineSyncCollection,
  defineSyncTransaction,
  SyncResponseMetaSchema,
} from '@ophinion/protocol/sync';
import * as database from '../database/index.js';
import { ChatSessionStore, chatSessionsModule } from '../llm/chat-store.js';
import { ConfigStore, SecretStore, type StructuredLogEntry } from '../llm/index.js';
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

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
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
const recoveryChildren: Array<{ terminate: () => Promise<void> }> = [];

afterEach(async () => {
  for (const client of clients.splice(0)) {
    try {
      client.ws.close();
    } catch {
      // Already closed.
    }
  }
  for (const child of recoveryChildren.splice(0)) {
    await child.terminate();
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
  clientId = 'client-1',
): Promise<RuntimeWelcomeResponse> {
  client.send({
    type: 'runtime.hello',
    requestId: 'hello-1',
    clientId,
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

function transactionResponseFor(client: TestClient, requestId: string): Promise<WireMessage> {
  return client.next(
    (message) =>
      typeof message.type === 'string' &&
      message.type.endsWith('.transaction.response') &&
      payloadOf(message).requestId === requestId,
  );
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

  test('exposes a stable daemon identity across restart, endpoint changes and token rotation', async () => {
    const dataDir = await makeDataDir();
    const first = await startRuntime({ dataDir, token: 'identity-token-a' });
    const clientA = await connectClient(first.url);
    const welcomeA = await authenticate(clientA, 'identity-token-a');
    const daemonId = welcomeA.payload.daemonId;
    expect(typeof daemonId).toBe('string');
    expect(daemonId).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
    const rawIdentity = await readFile(join(dataDir, 'runtime', 'identity.json'), 'utf8');
    expect(rawIdentity).not.toContain(dataDir);
    expect(rawIdentity).not.toContain('identity-token-a');
    await first.runtime.stop();

    const second = await startRuntime({
      dataDir,
      token: 'identity-token-b',
      endpoint: join(dataDir, 'custom.sock'),
    });
    const clientB = await connectClient(second.url);
    const welcomeB = await authenticate(clientB, 'identity-token-b');
    expect(welcomeB.payload.daemonId).toBe(daemonId);
    await second.runtime.stop();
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

  test('shares pending identities, limits, eviction and ordering across transaction routes', async () => {
    const { runtime, url } = await startRuntime({
      transactionLimits: {
        maxPendingEntries: 1,
        maxWaitersPerTransaction: 2,
        maxCompletedEntries: 2,
        maxExpiredEntries: 4,
      },
    });
    const gate = deferred<void>();
    const entered = deferred<void>();
    let commits = 0;
    const applied = new Map<string, number>();
    const commit = async (request: { intent: { text: string } }) => {
      commits += 1;
      entered.resolve(undefined);
      await gate.promise;
      const text = request.intent.text;
      applied.set(text, (applied.get(text) ?? 0) + 1);
      if (text === 'reject') {
        return {
          status: 'rejected' as const,
          error: new SyncDomainError({ code: 'rejected', message: 'Intent rejected' }),
        };
      }
      return { status: 'accepted' as const, syncId: commits };
    };
    const primary = defineSyncTransaction<'notes.ops', { scope: string }, { text: string }>({
      prefix: 'notes.ops',
      key: (args) => args.scope,
    });
    const alternate = defineSyncTransaction<'notes.alt', { scope: string }, { text: string }>({
      prefix: 'notes.alt',
      key: (args) => args.scope,
    });
    runtime.registerTransaction({ transaction: primary, commit });
    runtime.registerTransaction({ transaction: alternate, commit });

    const client = await connectClient(url);
    await authenticate(client);

    client.send({
      type: primary.requestType,
      requestId: 'overlap-1',
      clientId: 'session-a',
      transactionId: 1,
      args: { scope: 'shared' },
      intent: { text: 'gate' },
    });
    await entered.promise;
    client.send({
      type: primary.requestType,
      requestId: 'overlap-2',
      clientId: 'session-a',
      transactionId: 1,
      args: { scope: 'shared' },
      intent: { text: 'gate' },
    });
    client.send({ type: 'runtime.ping', requestId: 'barrier-1' });
    await client.next(
      (message) => message.type === 'runtime.pong' && payloadOf(message).requestId === 'barrier-1',
    );

    client.send({
      type: alternate.requestType,
      requestId: 'route-conflict',
      clientId: 'session-a',
      transactionId: 1,
      args: { scope: 'shared' },
      intent: { text: 'gate' },
    });
    client.send({
      type: alternate.requestType,
      requestId: 'pending-limit',
      clientId: 'session-a',
      transactionId: 2,
      args: { scope: 'shared' },
      intent: { text: 'blocked' },
    });
    const pendingConflict = await transactionResponseFor(client, 'route-conflict');
    expect(payloadOf(pendingConflict)).toMatchObject({
      status: 'rejected',
      syncId: null,
      error: { code: 'conflict', domainCode: 'sync.transaction_conflict' },
    });
    const pendingLimit = await transactionResponseFor(client, 'pending-limit');
    expect(payloadOf(pendingLimit)).toMatchObject({
      status: 'rejected',
      syncId: null,
      error: {
        code: 'unavailable',
        retryable: true,
        domainCode: 'sync.transaction_pending_limit',
      },
    });
    expect(commits).toBe(1);

    gate.resolve(undefined);
    const [first, second] = await Promise.all([
      transactionResponseFor(client, 'overlap-1'),
      transactionResponseFor(client, 'overlap-2'),
    ]);
    expect(payloadOf(first)).toMatchObject({
      requestId: 'overlap-1',
      transactionId: 1,
      status: 'accepted',
      syncId: 1,
      error: null,
    });
    expect(payloadOf(second)).toMatchObject({
      requestId: 'overlap-2',
      transactionId: 1,
      status: 'accepted',
      syncId: 1,
      error: null,
    });
    expect(commits).toBe(1);
    expect(applied.get('gate')).toBe(1);

    client.send({
      type: primary.requestType,
      requestId: 'third-2',
      clientId: 'session-a',
      transactionId: 2,
      args: { scope: 'shared' },
      intent: { text: 'two' },
    });
    expect(payloadOf(await transactionResponseFor(client, 'third-2'))).toMatchObject({
      status: 'accepted',
      syncId: 2,
    });
    client.send({
      type: alternate.requestType,
      requestId: 'third-3',
      clientId: 'session-a',
      transactionId: 3,
      args: { scope: 'shared' },
      intent: { text: 'three' },
    });
    expect(payloadOf(await transactionResponseFor(client, 'third-3'))).toMatchObject({
      status: 'accepted',
      syncId: 3,
    });
    client.send({
      type: primary.requestType,
      requestId: 'expired-1',
      clientId: 'session-a',
      transactionId: 1,
      args: { scope: 'shared' },
      intent: { text: 'gate' },
    });
    expect(payloadOf(await transactionResponseFor(client, 'expired-1'))).toMatchObject({
      requestId: 'expired-1',
      status: 'rejected',
      syncId: null,
      error: { code: 'conflict', retryable: false, domainCode: 'sync.transaction_expired' },
    });
    expect(commits).toBe(3);
    expect(applied.get('gate')).toBe(1);

    client.send({
      type: primary.requestType,
      requestId: 'order-5',
      clientId: 'session-b',
      transactionId: 5,
      args: { scope: 'shared' },
      intent: { text: 'order-five' },
    });
    expect(payloadOf(await transactionResponseFor(client, 'order-5'))).toMatchObject({
      transactionId: 5,
      status: 'accepted',
      syncId: 4,
    });
    client.send({
      type: alternate.requestType,
      requestId: 'order-2',
      clientId: 'session-b',
      transactionId: 2,
      args: { scope: 'shared' },
      intent: { text: 'order-two' },
    });
    expect(payloadOf(await transactionResponseFor(client, 'order-2'))).toMatchObject({
      transactionId: 2,
      status: 'accepted',
      syncId: 5,
    });

    client.send({
      type: primary.requestType,
      requestId: 'cleanup-reject',
      clientId: 'session-c',
      transactionId: 1,
      args: { scope: 'shared' },
      intent: { text: 'reject' },
    });
    expect(payloadOf(await transactionResponseFor(client, 'cleanup-reject'))).toMatchObject({
      status: 'rejected',
      error: { code: 'rejected' },
    });
    client.send({
      type: primary.requestType,
      requestId: 'cleanup-after',
      clientId: 'session-c',
      transactionId: 2,
      args: { scope: 'shared' },
      intent: { text: 'after-reject' },
    });
    expect(payloadOf(await transactionResponseFor(client, 'cleanup-after'))).toMatchObject({
      status: 'accepted',
      syncId: 7,
    });
    expect(commits).toBe(7);
    expect(applied.get('order-five')).toBe(1);
    expect(applied.get('order-two')).toBe(1);
    expect(applied.get('after-reject')).toBe(1);
  });

  test('fences retired sessions and retains ambiguous post-commit failures', async () => {
    const { runtime, url } = await startRuntime({
      transactionLimits: {
        maxSessions: 1,
        maxRetiredSessions: 1,
        maxCompletedEntries: 2,
        maxExpiredEntries: 4,
      },
      onError: () => {},
    });
    const gate = deferred<void>();
    const entered = deferred<void>();
    let commits = 0;
    const applied = new Map<string, number>();
    const transaction = defineSyncTransaction<'notes.fence', { scope: string }, { text: string }>({
      prefix: 'notes.fence',
      key: (args) => args.scope,
    });
    runtime.registerTransaction({
      transaction,
      commit: async (request) => {
        commits += 1;
        const text = request.intent.text;
        if (text === 'hang') {
          entered.resolve(undefined);
          await gate.promise;
        }
        applied.set(text, (applied.get(text) ?? 0) + 1);
        if (text === 'post-write') throw new Error('post-write failure');
        return { status: 'accepted', syncId: commits };
      },
    });
    const client = await connectClient(url);
    await authenticate(client);

    client.send({
      type: transaction.requestType,
      requestId: 'hang-1',
      clientId: 'session-a',
      transactionId: 1,
      args: { scope: 'shared' },
      intent: { text: 'hang' },
    });
    await entered.promise;
    const retirement = runtime.retireSession('session-a');
    client.send({
      type: transaction.requestType,
      requestId: 'hang-retry',
      clientId: 'session-a',
      transactionId: 1,
      args: { scope: 'shared' },
      intent: { text: 'hang' },
    });
    expect(payloadOf(await transactionResponseFor(client, 'hang-retry'))).toMatchObject({
      status: 'rejected',
      syncId: null,
      error: { code: 'conflict', domainCode: 'sync.transaction_session_retired' },
    });
    gate.resolve(undefined);
    await retirement;
    expect(payloadOf(await transactionResponseFor(client, 'hang-1'))).toMatchObject({
      status: 'accepted',
      syncId: 1,
    });
    client.send({
      type: transaction.requestType,
      requestId: 'hang-late',
      clientId: 'session-a',
      transactionId: 1,
      args: { scope: 'shared' },
      intent: { text: 'hang' },
    });
    expect(payloadOf(await transactionResponseFor(client, 'hang-late'))).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'sync.transaction_session_retired' },
    });
    expect(commits).toBe(1);

    client.send({
      type: transaction.requestType,
      requestId: 'post-1',
      clientId: 'session-b',
      transactionId: 1,
      args: { scope: 'shared' },
      intent: { text: 'post-write' },
    });
    expect(payloadOf(await transactionResponseFor(client, 'post-1'))).toMatchObject({
      status: 'rejected',
      syncId: null,
      error: { code: 'internal' },
    });
    client.send({
      type: transaction.requestType,
      requestId: 'post-2',
      clientId: 'session-b',
      transactionId: 1,
      args: { scope: 'shared' },
      intent: { text: 'post-write' },
    });
    expect(payloadOf(await transactionResponseFor(client, 'post-2'))).toMatchObject({
      requestId: 'post-2',
      status: 'rejected',
      error: { code: 'internal' },
    });
    expect(commits).toBe(2);
    expect(applied.get('hang')).toBe(1);
    expect(applied.get('post-write')).toBe(1);

    client.send({
      type: transaction.requestType,
      requestId: 'session-c-1',
      clientId: 'session-c',
      transactionId: 1,
      args: { scope: 'shared' },
      intent: { text: 'other' },
    });
    expect(payloadOf(await transactionResponseFor(client, 'session-c-1'))).toMatchObject({
      status: 'rejected',
      syncId: null,
      error: {
        code: 'unavailable',
        retryable: false,
        domainCode: 'sync.transaction_session_limit',
      },
    });
    expect(commits).toBe(2);
  });

  test('treats client session ids as opaque under clock skew', async () => {
    const { runtime, url } = await startRuntime({
      transactionLimits: { maxSessions: 2, maxRetiredSessions: 1 },
    });
    let commits = 0;
    const transaction = defineSyncTransaction<'notes.gen', { scope: string }, { text: string }>({
      prefix: 'notes.gen',
      key: (args) => args.scope,
    });
    runtime.registerTransaction({
      transaction,
      commit: () => ({ status: 'accepted', syncId: ++commits }),
    });
    const client = await connectClient(url);
    await authenticate(client);
    const generatedId = (timestamp: number, token: string) =>
      `client-generated~${String(timestamp).padStart(13, '0')}~${token}`;
    const future = generatedId(9999999999999, 'future');
    const normal = generatedId(1700000000000, 'normal');
    const send = async (requestId: string, clientId: string) => {
      client.send({
        type: transaction.requestType,
        requestId,
        clientId,
        transactionId: 1,
        args: { scope: 'shared' },
        intent: { text: 'op' },
      });
      return payloadOf(await transactionResponseFor(client, requestId));
    };

    expect(await send('future-open', future)).toMatchObject({ status: 'accepted', syncId: 1 });
    expect(await send('normal-open', normal)).toMatchObject({ status: 'accepted', syncId: 2 });
    await runtime.retireSession(future);
    expect(await send('normal-replay', normal)).toMatchObject({
      status: 'accepted',
      syncId: 2,
    });
    expect(await send('future-late', future)).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'sync.transaction_session_retired' },
    });
    const sameTimestamp = generatedId(1700000000000, 'other');
    expect(await send('same-open', sameTimestamp)).toMatchObject({
      status: 'accepted',
      syncId: 3,
    });
    expect(await send('earlier-refused', generatedId(1, 'earlier'))).toMatchObject({
      status: 'rejected',
      syncId: null,
      error: {
        code: 'unavailable',
        retryable: false,
        domainCode: 'sync.transaction_session_limit',
      },
    });
    expect(commits).toBe(3);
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

  test('submits, queries and cancels tasks through llm settings with local caller grants', async () => {
    const provider = await startLogTestProviderServer('settings-chat-reply');
    const hanging = await startHangingProviderServer('hang/model');
    try {
      const { runtime, url } = await startRuntime();
      const client = await connectClient(url);
      await authenticate(client);
      const sendSettings = (requestId: string, action: string, args: unknown) =>
        sendLlmSettings(client, requestId, action, args);
      await configureLogTestProvider(client, 'cfg-chat', provider.baseUrl);
      const hangConfig = await sendSettings('hang-config', 'setProviderConfig', {
        config: {
          id: 'cfg-hang',
          type: 'openai-compatible',
          label: 'Hang Provider',
          enabled: true,
          settings: { baseUrl: hanging.baseUrl, model: 'hang/model' },
          tools: { enabled: false, disabledTools: [] },
        },
      });
      expect(hangConfig.error).toBeNull();
      const hangCatalog = await sendSettings('hang-catalog', 'refreshCatalog', {
        configId: 'cfg-hang',
      });
      expect(hangCatalog.error).toBeNull();

      const deadlineAt = new Date(Date.now() + 60_000).toISOString();
      const submit = (idempotencyKey: string, patch: Record<string, unknown> = {}) => ({
        idempotencyKey,
        purpose: 'chat',
        messages: [{ role: 'user', content: 'hello runtime' }],
        budget: { maxWallMs: 60_000 },
        deadlineAt,
        route: { configId: 'cfg-chat', model: 'log-model' },
        ...patch,
      });

      const denied = await sendSettings('submit-denied', 'submitTask', submit('denied-key'));
      expect(denied.error).toMatchObject({ code: 'unauthorized' });
      expect(runtime.llm.taskStore.recordCount).toBe(0);

      const granted = await sendSettings('grant-local', 'setGrant', {
        target: 'caller',
        callerId: 'local',
        grants: ['llm.generate'],
      });
      expect(granted.error).toBeNull();

      const malformed = await sendSettings('submit-malformed', 'submitTask', {
        idempotencyKey: 'malformed-key',
        purpose: 'chat',
        budget: { maxWallMs: 60_000 },
        deadlineAt,
      });
      expect(malformed.error).toMatchObject({ code: 'invalid_request' });
      const missingProvider = await sendSettings(
        'submit-missing',
        'submitTask',
        submit('missing-key', { route: { configId: 'missing', model: 'log-model' } }),
      );
      expect(missingProvider.error).toMatchObject({ code: 'provider_not_configured' });
      const toolsDenied = await sendSettings(
        'submit-tools',
        'submitTask',
        submit('tools-key', { tools: { web: true } }),
      );
      expect(toolsDenied.error).toMatchObject({ code: 'unauthorized' });
      expect(runtime.llm.taskStore.recordCount).toBe(0);

      const acceptedPayload = await sendSettings('submit-ok', 'submitTask', submit('submit-key'));
      expect(acceptedPayload.error).toBeNull();
      const accepted = acceptedPayload.result as {
        taskId: string;
        status: string;
        deduplicated: boolean;
      };
      expect(accepted).toMatchObject({ status: 'queued', deduplicated: false });
      const duplicatePayload = await sendSettings('submit-dup', 'submitTask', submit('submit-key'));
      expect(duplicatePayload.result).toMatchObject({
        taskId: accepted.taskId,
        deduplicated: true,
      });
      let task: TaskRecord | undefined;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const taskPayload = await sendSettings(`get-task-${attempt}`, 'getTask', {
          taskId: accepted.taskId,
        });
        expect(taskPayload.error).toBeNull();
        task = (taskPayload.result as { task: TaskRecord }).task;
        if (task.status === 'succeeded' || task.status === 'failed') break;
        await delay(10);
      }
      expect(task?.status).toBe('succeeded');
      expect(task?.result?.text).toBe('settings-chat-reply');
      expect(task?.routeSnapshot).toMatchObject({ configId: 'cfg-chat', model: 'log-model' });
      expect(task?.request.route).toEqual({ configId: 'cfg-chat', model: 'log-model' });
      expect(runtime.llm.taskStore.recordCount).toBe(1);

      const hangAcceptedPayload = await sendSettings(
        'submit-hang',
        'submitTask',
        submit('hang-key', { route: { configId: 'cfg-hang', model: 'hang/model' } }),
      );
      expect(hangAcceptedPayload.error).toBeNull();
      const hangTaskId = (hangAcceptedPayload.result as { taskId: string }).taskId;
      await Promise.race([
        hanging.requested,
        delay(2_000).then(() => {
          throw new Error('Hanging provider was not called');
        }),
      ]);
      const cancelledPayload = await sendSettings('cancel-hang', 'cancelTask', {
        taskId: hangTaskId,
      });
      expect(cancelledPayload.error).toBeNull();
      expect(cancelledPayload.result).toMatchObject({
        taskId: hangTaskId,
        status: 'cancelled',
        cancelled: true,
      });
      await Promise.race([
        hanging.aborted,
        delay(2_000).then(() => {
          throw new Error('Cancelled provider request was not aborted');
        }),
      ]);
      let cancelledTask: TaskRecord | undefined;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const taskPayload = await sendSettings(`get-cancelled-${attempt}`, 'getTask', {
          taskId: hangTaskId,
        });
        cancelledTask = (taskPayload.result as { task: TaskRecord }).task;
        if (cancelledTask.status === 'cancelled' && cancelledTask.error !== null) break;
        await delay(10);
      }
      expect(cancelledTask?.status).toBe('cancelled');
      expect(cancelledTask?.result).toBeNull();
      expect(cancelledTask?.error).toMatchObject({ code: 'llm_cancelled' });
    } finally {
      await hanging.close();
      await provider.close();
    }
  });

  test('observes task content for the owner with ordered frames, gap catch-up and terminal release', async () => {
    const provider = await startStreamingProviderServer();
    try {
      const { runtime, url } = await startRuntime();
      const client = await connectClient(url);
      await authenticate(client);
      await configureLogTestProvider(client, 'cfg-stream', provider.baseUrl);
      expect(
        (
          await sendLlmSettings(client, 'grant-stream', 'setGrant', {
            target: 'caller',
            callerId: 'local',
            grants: ['llm.generate'],
          })
        ).error,
      ).toBeNull();
      const deadlineAt = new Date(Date.now() + 60_000).toISOString();
      const submit = async (requestId: string, key: string) => {
        const response = await sendLlmSettings(client, requestId, 'submitTask', {
          idempotencyKey: key,
          purpose: 'chat',
          messages: [{ role: 'user', content: key }],
          budget: { maxWallMs: 60_000 },
          deadlineAt,
          route: { configId: 'cfg-stream', model: 'log-model' },
        });
        expect(response.error).toBeNull();
        return (response.result as { taskId: string }).taskId;
      };

      const taskId = await submit('submit-stream', 'stream-1');
      const controller = await provider.nextRequest();
      client.send({
        type: 'llm.taskContent.sync.request',
        requestId: 'tc-sub-1',
        args: { taskId },
        subscribe: {},
      });
      const firstResponse = await client.next(
        (message) =>
          message.type === 'llm.taskContent.sync.response' &&
          payloadOf(message).requestId === 'tc-sub-1',
      );
      const firstPayload = payloadOf(firstResponse);
      expect(firstPayload.error).toBeNull();
      const subscriptionId = firstPayload.subscriptionId as string;
      const snapshot = firstPayload.snapshot as TaskContentSnapshot;
      const syncMeta = firstPayload.sync as { epoch: string; headSyncId: number };
      expect(snapshot).toMatchObject({ status: 'running' });
      expect(runtime.delivery.owners()).toHaveLength(1);

      controller.send({ content: 'Hel' });
      controller.send({ content: 'lo' });
      const firstUpdate = await client.next(
        (message) =>
          message.type === 'llm.taskContent.update' &&
          payloadOf(message).subscriptionId === subscriptionId,
      );
      const secondUpdate = await client.next(
        (message) =>
          message.type === 'llm.taskContent.update' &&
          payloadOf(message).subscriptionId === subscriptionId,
      );
      const decodeUpdate = (message: WireMessage) => {
        const payload = payloadOf(message) as {
          epoch: string;
          prevSyncId: number;
          syncId: number;
          event: TaskContentDelta;
        };
        return payload;
      };
      const firstFrame = decodeUpdate(firstUpdate);
      const secondFrame = decodeUpdate(secondUpdate);
      expect(firstFrame.epoch).toBe(syncMeta.epoch);
      expect(firstFrame.prevSyncId).toBe(syncMeta.headSyncId);
      expect(firstFrame.event).toMatchObject({ kind: 'text', delta: 'Hel', seq: 1 });
      expect(secondFrame.prevSyncId).toBe(firstFrame.syncId);
      expect(secondFrame.syncId).toBeGreaterThan(firstFrame.syncId);
      expect(secondFrame.event).toMatchObject({ kind: 'text', delta: 'lo', seq: 2 });

      // Unsubscribe, let content advance without a subscriber, then catch up from the old cursor.
      client.send({
        type: 'runtime.unsubscribe',
        requestId: 'tc-unsub-1',
        subscriptionId,
      });
      await client.next(
        (message) =>
          message.type === 'runtime.unsubscribe.response' &&
          payloadOf(message).requestId === 'tc-unsub-1',
      );
      expect(runtime.delivery.owners()).toHaveLength(0);
      controller.send({ content: '!' });
      await waitFor(() => runtime.llm.taskContent.snapshot(taskId)?.text === 'Hello!');
      controller.send({ content: '?' });
      await waitFor(() => runtime.llm.taskContent.snapshot(taskId)?.text === 'Hello!?');
      client.send({
        type: 'llm.taskContent.sync.request',
        requestId: 'tc-gap',
        args: { taskId },
        sync: { epoch: syncMeta.epoch, afterSyncId: firstFrame.syncId },
      });
      const catchUpResponse = await client.next(
        (message) =>
          message.type === 'llm.taskContent.sync.response' &&
          payloadOf(message).requestId === 'tc-gap',
      );
      const catchUpPayload = payloadOf(catchUpResponse);
      expect(catchUpPayload.error).toBeNull();
      expect(catchUpPayload.snapshot).toMatchObject({
        text: 'Hello!?',
        reasoning: '',
        status: 'running',
      });
      const caughtUpSnapshot = catchUpPayload.snapshot as TaskContentSnapshot;
      expect(caughtUpSnapshot.seq).toBeGreaterThan(secondFrame.event.seq);

      // A new subscription starts from the accumulated snapshot and releases on success.
      client.send({
        type: 'llm.taskContent.sync.request',
        requestId: 'tc-sub-2',
        args: { taskId },
        subscribe: {},
      });
      const secondResponse = await client.next(
        (message) =>
          message.type === 'llm.taskContent.sync.response' &&
          payloadOf(message).requestId === 'tc-sub-2',
      );
      const secondPayload = payloadOf(secondResponse);
      expect(secondPayload.error).toBeNull();
      expect(secondPayload.snapshot).toMatchObject({
        seq: caughtUpSnapshot.seq,
        text: 'Hello!?',
      });
      expect(runtime.delivery.owners()).toHaveLength(1);

      controller.finish();
      await waitFor(() => runtime.llm.taskStore.get(taskId)?.status === 'succeeded');
      expect(runtime.llm.taskStore.get(taskId)?.result?.text).toBe('Hello!?');
      await waitFor(() => runtime.delivery.owners().length === 0);
      expect(runtime.llm.taskContent.hasActiveEntry(taskId)).toBe(false);
      const lateSnapshot = await runtime.llm.taskContent.read({ taskId });
      expect(lateSnapshot).toMatchObject({
        mode: 'snapshot',
        snapshot: { status: 'succeeded', text: '', seq: 0 },
      });
    } finally {
      await provider.close();
    }
  });

  test('refuses non-owner task content observation and cleans up on disconnect', async () => {
    const provider = await startStreamingProviderServer();
    try {
      const { runtime, url } = await startRuntime({
        connectionIdentity: (connection) => ({
          callerId: connection.clientId === 'intruder' ? 'intruder' : 'local',
          admin: connection.clientId === 'admin',
        }),
      });
      const admin = await connectClient(url);
      await authenticate(admin, TEST_TOKEN, 'admin');
      const owner = await connectClient(url);
      await authenticate(owner, TEST_TOKEN, 'owner-client');
      await configureLogTestProvider(admin, 'cfg-priv', provider.baseUrl);
      await sendLlmSettings(admin, 'grant-priv', 'setGrant', {
        target: 'caller',
        callerId: 'local',
        grants: ['llm.generate'],
      });
      const submitted = await sendLlmSettings(admin, 'submit-priv', 'submitTask', {
        idempotencyKey: 'priv-1',
        purpose: 'chat',
        messages: [{ role: 'user', content: 'private' }],
        budget: { maxWallMs: 60_000 },
        deadlineAt: new Date(Date.now() + 60_000).toISOString(),
        route: { configId: 'cfg-priv', model: 'log-model' },
      });
      expect(submitted.error).toBeNull();
      const taskId = (submitted.result as { taskId: string }).taskId;
      const controller = await provider.nextRequest();
      controller.send({ content: 'private-content' });
      await waitFor(() => runtime.llm.taskContent.snapshot(taskId)?.text === 'private-content');

      owner.send({
        type: 'llm.taskContent.sync.request',
        requestId: 'owner-read',
        args: { taskId },
      });
      const ownerRead = await owner.next(
        (message) =>
          message.type === 'llm.taskContent.sync.response' &&
          payloadOf(message).requestId === 'owner-read',
      );
      expect(payloadOf(ownerRead).error).toBeNull();
      expect(payloadOf(ownerRead).snapshot).toMatchObject({ text: 'private-content' });

      const intruder = await connectClient(url);
      await authenticate(intruder, TEST_TOKEN, 'intruder');
      for (const action of ['getTask', 'cancelTask']) {
        const denied = await sendLlmSettings(intruder, `denied-${action}`, action, { taskId });
        expect(denied.error).toMatchObject({ code: 'not_found' });
        expect(denied.result).toBeNull();
      }
      intruder.send({
        type: 'llm.taskContent.sync.request',
        requestId: 'intruder-read',
        args: { taskId },
      });
      const intruderRead = await intruder.next(
        (message) =>
          message.type === 'llm.taskContent.sync.response' &&
          payloadOf(message).requestId === 'intruder-read',
      );
      const intruderReadPayload = payloadOf(intruderRead);
      expect(intruderReadPayload.error).toMatchObject({ code: 'not_found' });
      expect(intruderReadPayload.snapshot).toBeUndefined();
      expect(JSON.stringify(intruderReadPayload)).not.toContain('private-content');

      intruder.send({
        type: 'llm.taskContent.sync.request',
        requestId: 'intruder-sub',
        args: { taskId },
        subscribe: {},
      });
      const intruderSub = await intruder.next(
        (message) =>
          message.type === 'llm.taskContent.sync.response' &&
          payloadOf(message).requestId === 'intruder-sub',
      );
      expect(payloadOf(intruderSub).error).toMatchObject({ code: 'not_found' });
      expect(payloadOf(intruderSub).subscriptionId).toBeUndefined();
      expect(runtime.delivery.owners()).toHaveLength(0);

      owner.send({
        type: 'llm.taskContent.sync.request',
        requestId: 'owner-sub',
        args: { taskId },
        subscribe: {},
      });
      await owner.next(
        (message) =>
          message.type === 'llm.taskContent.sync.response' &&
          payloadOf(message).requestId === 'owner-sub',
      );
      expect(runtime.delivery.owners()).toHaveLength(1);
      owner.ws.close();
      await owner.waitClosed();
      await waitFor(() => runtime.delivery.owners().length === 0);
      expect(runtime.llm.taskContent.subscriberCount(taskId)).toBe(0);
      controller.finish();
      await waitFor(() => runtime.llm.taskStore.get(taskId)?.status === 'succeeded');
    } finally {
      await provider.close();
    }
  });

  test('releases task content observers on cancellation and serves concurrent tasks independently', async () => {
    const provider = await startStreamingProviderServer();
    try {
      const { runtime, url } = await startRuntime();
      const client = await connectClient(url);
      await authenticate(client);
      await configureLogTestProvider(client, 'cfg-concurrent', provider.baseUrl);
      await sendLlmSettings(client, 'grant-concurrent', 'setGrant', {
        target: 'caller',
        callerId: 'local',
        grants: ['llm.generate'],
      });
      const deadlineAt = new Date(Date.now() + 60_000).toISOString();
      const submit = async (requestId: string, key: string) => {
        const response = await sendLlmSettings(client, requestId, 'submitTask', {
          idempotencyKey: key,
          purpose: 'chat',
          messages: [{ role: 'user', content: key }],
          budget: { maxWallMs: 60_000 },
          deadlineAt,
          route: { configId: 'cfg-concurrent', model: 'log-model' },
        });
        expect(response.error).toBeNull();
        return (response.result as { taskId: string }).taskId;
      };
      const firstTask = await submit('submit-c1', 'concurrent-1');
      const firstController = await provider.nextRequest();
      const secondTask = await submit('submit-c2', 'concurrent-2');
      const secondController = await provider.nextRequest();

      const subscribe = async (requestId: string, taskId: string) => {
        client.send({
          type: 'llm.taskContent.sync.request',
          requestId,
          args: { taskId },
          subscribe: {},
        });
        const response = await client.next(
          (message) =>
            message.type === 'llm.taskContent.sync.response' &&
            payloadOf(message).requestId === requestId,
        );
        return payloadOf(response).subscriptionId as string;
      };
      const firstSub = await subscribe('sub-c1', firstTask);
      const secondSub = await subscribe('sub-c2', secondTask);
      firstController.send({ content: 'first-reply' });
      secondController.send({ content: 'second-reply' });
      const updateFor = async (subscriptionId: string) =>
        payloadOf(
          await client.next(
            (message) =>
              message.type === 'llm.taskContent.update' &&
              payloadOf(message).subscriptionId === subscriptionId,
          ),
        ).event as TaskContentDelta;
      expect(await updateFor(firstSub)).toMatchObject({ delta: 'first-reply' });
      expect(await updateFor(secondSub)).toMatchObject({ delta: 'second-reply' });

      await sendLlmSettings(client, 'cancel-c2', 'cancelTask', { taskId: secondTask });
      await waitFor(() => runtime.llm.taskStore.get(secondTask)?.status === 'cancelled');
      await waitFor(() => runtime.delivery.owners().length === 1);
      expect(runtime.llm.taskContent.hasActiveEntry(secondTask)).toBe(false);

      firstController.finish();
      await waitFor(() => runtime.llm.taskStore.get(firstTask)?.status === 'succeeded');
      await waitFor(() => runtime.delivery.owners().length === 0);
      expect(runtime.llm.taskStore.get(firstTask)?.result?.text).toBe('first-reply');
      expect(runtime.llm.taskContent.hasActiveEntry(firstTask)).toBe(false);
      // Cancelled provider output after terminal status is ignored.
      secondController.finish();
      await delay(20);
      expect(runtime.llm.taskContent.hasActiveEntry(secondTask)).toBe(false);
    } finally {
      await provider.close();
    }
  });

  test('streams llm recovery snapshot and live degradation and recovery after storage restore', async () => {
    const { runtime, url } = await startRuntime({
      storageRecovery: { initialDelayMs: 10, maxDelayMs: 40, multiplier: 2 },
    });
    const clientA = await connectClient(url);
    await authenticate(clientA);
    clientA.send({
      type: 'llm.recovery.sync.request',
      requestId: 'recovery-sub',
      args: {},
      subscribe: {},
    });
    const snapshotMessage = await clientA.next(
      (message) => message.type === 'llm.recovery.sync.response',
    );
    const snapshotPayload = payloadOf(snapshotMessage);
    const recoverySubId = snapshotPayload.subscriptionId as string;
    const snapshot = snapshotPayload.snapshot as {
      items: Array<{ value: Record<string, unknown> }>;
    };
    expect(snapshot.items[0]?.value).toMatchObject({
      state: 'ready',
      admissionPaused: false,
      pendingTransitions: 0,
    });

    runtime.llm.taskQueue.noteStorageFailure(new Error('disk full'), {
      operation: 'launch-save',
      taskId: 'task-1',
    });
    const degradedUpdate = await clientA.next(
      (message) =>
        message.type === 'llm.recovery.update' &&
        payloadOf(message).subscriptionId === recoverySubId,
    );
    const degradedEvent = payloadOf(degradedUpdate).event as {
      upserts: Array<{ value: Record<string, unknown> }>;
    };
    expect(degradedEvent.upserts[0]?.value).toMatchObject({
      state: 'degraded',
      admissionPaused: true,
      reason: 'Task storage is unavailable',
      operation: 'launch-save',
      taskId: 'task-1',
    });
    expect(runtime.llm.gateway.getRecoveryStatus()).toMatchObject({
      state: 'degraded',
      admissionPaused: true,
      operation: 'launch-save',
      taskId: 'task-1',
    });

    const clientB = await connectClient(url);
    await authenticate(clientB);
    clientB.send({
      type: 'llm.recovery.sync.request',
      requestId: 'recovery-sub-b',
      args: {},
      subscribe: {},
    });
    const degradedSnapshotMessage = await clientB.next(
      (message) => message.type === 'llm.recovery.sync.response',
    );
    const degradedSnapshotPayload = payloadOf(degradedSnapshotMessage);
    const degradedSubId = degradedSnapshotPayload.subscriptionId as string;
    const degradedSnapshot = degradedSnapshotPayload.snapshot as {
      items: Array<{ value: Record<string, unknown> }>;
    };
    expect(degradedSnapshot.items[0]?.value).toMatchObject({
      state: 'degraded',
      admissionPaused: true,
      operation: 'launch-save',
      taskId: 'task-1',
    });

    await waitFor(() => runtime.llm.gateway.getRecoveryStatus().state === 'ready');
    expect(runtime.llm.gateway.getRecoveryStatus()).toMatchObject({
      state: 'ready',
      admissionPaused: false,
      pendingTransitions: 0,
      pendingPermissionWrites: 0,
    });
    const isRecoveredUpdate = (subscriptionId: string) => (message: WireMessage) => {
      if (
        message.type !== 'llm.recovery.update' ||
        payloadOf(message).subscriptionId !== subscriptionId
      ) {
        return false;
      }
      const event = payloadOf(message).event as {
        upserts?: Array<{ value?: { state?: string } }>;
      };
      return event.upserts?.some((entry) => entry.value?.state === 'ready') === true;
    };
    const recoveredEvent = await clientA.next(isRecoveredUpdate(recoverySubId));
    const recoveredForA = payloadOf(recoveredEvent).event as {
      upserts: Array<{ value: Record<string, unknown> }>;
    };
    expect(recoveredForA.upserts[0]?.value).toMatchObject({
      state: 'ready',
      admissionPaused: false,
      pendingTransitions: 0,
    });
    const recoveredForBEvent = await clientB.next(isRecoveredUpdate(degradedSubId));
    const recoveredForB = payloadOf(recoveredForBEvent).event as {
      upserts: Array<{ value: Record<string, unknown> }>;
    };
    expect(recoveredForB.upserts[0]?.value).toMatchObject({
      state: 'ready',
      admissionPaused: false,
      pendingTransitions: 0,
    });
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
      expect(runtime.pluginHost.getSnapshot().plugins).toContainEqual(
        expect.objectContaining({ id: 'ai-tutor', status: 'ready', grantedCapabilities: [] }),
      );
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
    let client = await connectClient(first.url);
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

    const attempt = {
      conceptId: 'b',
      mode: 'recall',
      outcome: 'partial',
      selfExplanation: 'missed one step',
    };
    const recorded = await sendAttempt('attempt-2', 5, attempt);
    expect(payloadOf(recorded)).toMatchObject({ status: 'accepted', syncId: expect.any(Number) });
    const planRelearn = await readPlan('plan-read-3');
    expect(planRelearn.items[0]?.value).toMatchObject({
      conceptId: 'b',
      reason: 'relearn',
      unmetPrerequisites: [],
    });

    const duplicateAttempt = await sendAttempt('attempt-2-retry', 5, attempt);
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
    client = await connectClient(restarted.url);
    await authenticate(client);
    const replay = await sendAttempt('restart-replay', 5, attempt);
    expect(payloadOf(replay)).toMatchObject({
      status: 'accepted',
      syncId: payloadOf(recorded).syncId,
    });
    const conflict = await sendGraph('restart-conflict', 1, {
      kind: 'upsertConcept',
      concept: { id: 'a', title: 'Changed', topic: 'math' },
    });
    expect(payloadOf(conflict)).toMatchObject({ status: 'rejected', error: { code: 'conflict' } });
    const restartedGraph = await readGraph('restart-graph');
    const restartedById = new Map(restartedGraph.items.map(({ value }) => [value.id, value]));
    expect(restartedById.get('a')).toMatchObject({ mastery: 'mastered', title: 'Concept A' });
    expect(restartedById.get('b')).toMatchObject({ mastery: 'learning', attemptCount: 1 });
    const restartedPlan = await readPlan('restart-plan');
    expect(restartedPlan.items[0]?.value).toMatchObject({ conceptId: 'b', reason: 'relearn' });
  });

  test('applies programs live, returns structured refusals and keeps retries and unchanged reapplies idempotent', async () => {
    const dataDir = await makeDataDir();
    const first = await startRuntime({ dataDir });
    const client = await connectClient(first.url);
    await authenticate(client);

    const sendProgram = async (
      requestId: string,
      transactionId: number,
      document: unknown,
      target = client,
    ) => {
      target.send({
        type: 'learning.program.transaction.request',
        requestId,
        clientId: 'program-client',
        transactionId,
        args: {},
        intent: { kind: 'applyProgram', document },
      });
      return target.next(
        (message) =>
          message.type === 'learning.program.transaction.response' &&
          payloadOf(message).requestId === requestId,
      );
    };
    const readGraph = async (requestId: string, target = client) => {
      target.send({ type: 'learning.graph.sync.request', requestId, args: {} });
      const response = await target.next(
        (message) =>
          message.type === 'learning.graph.sync.response' &&
          payloadOf(message).requestId === requestId,
      );
      return payloadOf(response).snapshot as {
        items: Array<{ value: Record<string, unknown> }>;
      };
    };

    client.send({
      type: 'learning.graph.transaction.request',
      requestId: 'seed',
      clientId: 'program-client',
      transactionId: 1,
      args: {},
      intent: {
        kind: 'upsertConcept',
        concept: { id: 'scope', title: 'Old scope', topic: 'javascript' },
      },
    });
    const seeded = await client.next(
      (message) =>
        message.type === 'learning.graph.transaction.response' &&
        payloadOf(message).requestId === 'seed',
    );
    expect(payloadOf(seeded)).toMatchObject({ status: 'accepted', error: null });
    client.send({
      type: 'learning.attempts.transaction.request',
      requestId: 'attempt',
      clientId: 'program-client',
      transactionId: 2,
      args: {},
      intent: {
        kind: 'recordAttempt',
        attempt: { conceptId: 'scope', mode: 'diagnostic', outcome: 'correct' },
      },
    });
    const attempt = await client.next(
      (message) =>
        message.type === 'learning.attempts.transaction.response' &&
        payloadOf(message).requestId === 'attempt',
    );
    expect(payloadOf(attempt)).toMatchObject({ status: 'accepted', error: null });

    client.send({
      type: 'learning.graph.sync.request',
      requestId: 'program-graph-sub',
      args: {},
      subscribe: {},
    });
    await client.next(
      (message) =>
        message.type === 'learning.graph.sync.response' &&
        payloadOf(message).requestId === 'program-graph-sub',
    );
    client.send({
      type: 'learning.plan.sync.request',
      requestId: 'program-plan-sub',
      args: {},
      subscribe: {},
    });
    await client.next(
      (message) =>
        message.type === 'learning.plan.sync.response' &&
        payloadOf(message).requestId === 'program-plan-sub',
    );
    client.inbox.length = 0;

    const document = {
      schemaVersion: 1,
      program: 'frontend-interview',
      concepts: [
        { id: 'scope', title: 'Lexical scope', topic: 'javascript', prerequisites: [] },
        { id: 'closures', title: 'Closures', prerequisites: ['scope'] },
      ],
    };
    const applied = await sendProgram('program-apply', 10, document);
    const appliedSyncId = payloadOf(applied).syncId;
    if (payloadOf(applied).status !== 'accepted' || typeof appliedSyncId !== 'number') {
      throw new Error('Expected accepted program transaction');
    }
    const applySyncId = appliedSyncId;
    expect(payloadOf(applied)).toMatchObject({ status: 'accepted', error: null });
    const graphUpdate = await client.next(
      (message) =>
        message.type === 'learning.graph.update' && payloadOf(message).syncId === applySyncId,
    );
    const planUpdate = await client.next(
      (message) =>
        message.type === 'learning.plan.update' && payloadOf(message).syncId === applySyncId,
    );
    expect(graphUpdate.type).toBe('learning.graph.update');
    expect(planUpdate.type).toBe('learning.plan.update');

    let graph = await readGraph('program-graph-1');
    const byId = new Map(graph.items.map(({ value }) => [String(value.id), value]));
    expect(byId.get('scope')).toMatchObject({
      title: 'Lexical scope',
      topic: 'javascript',
      mastery: 'mastered',
      attemptCount: 1,
      prerequisites: [],
    });
    expect(byId.get('closures')).toMatchObject({
      prerequisites: ['scope'],
      unlocked: true,
      unmetPrerequisites: [],
      attemptCount: 0,
    });

    const journalPath = join(dataDir, 'learning', 'journal.jsonl');
    const beforeDuplicate = (await readFile(journalPath, 'utf8')).split('\n').filter(Boolean);
    const duplicate = await sendProgram('program-apply-retry', 10, document);
    expect(payloadOf(duplicate)).toMatchObject({
      status: 'accepted',
      error: null,
      syncId: applySyncId,
    });
    const afterDuplicate = (await readFile(journalPath, 'utf8')).split('\n').filter(Boolean);
    expect(afterDuplicate).toHaveLength(beforeDuplicate.length);

    const refused = await sendProgram('program-refused', 11, {
      schemaVersion: 1,
      program: 'cycle',
      concepts: [
        { id: 'a', title: 'A', prerequisites: ['b'] },
        { id: 'b', title: 'B', prerequisites: ['a'] },
      ],
    });
    expect(payloadOf(refused)).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', domainCode: 'learning.prerequisite_cycle' },
    });
    graph = await readGraph('program-graph-2');
    expect(graph.items.map(({ value }) => value.id)).toEqual(['closures', 'scope']);

    const unchangedDocument = {
      schemaVersion: 1,
      program: 'frontend-interview',
      concepts: [
        { id: 'closures', title: 'Closures', topic: 'general', prerequisites: ['scope'] },
        { id: 'scope', title: 'Lexical scope', topic: 'javascript', prerequisites: [] },
      ],
    };
    const beforeReapply = (await readFile(journalPath, 'utf8')).split('\n').filter(Boolean);
    const unchanged = await sendProgram('program-unchanged', 12, unchangedDocument);
    if (payloadOf(unchanged).status !== 'accepted' || payloadOf(unchanged).syncId === null) {
      throw new Error('Expected accepted unchanged program transaction');
    }
    expect(payloadOf(unchanged)).toMatchObject({
      status: 'accepted',
      error: null,
      syncId: applySyncId + 1,
    });
    expect((await readFile(journalPath, 'utf8')).split('\n').filter(Boolean)).toHaveLength(
      beforeReapply.length + 1,
    );
    const unchangedGraph = await readGraph('program-graph-3');
    expect(unchangedGraph.items.map(({ value }) => value)).toEqual(
      graph.items.map(({ value }) => value),
    );

    await first.runtime.stop();
    const restarted = await startRuntime({ dataDir });
    const restartedClient = await connectClient(restarted.url);
    await authenticate(restartedClient, TEST_TOKEN, 'client-2');
    const restartedGraph = await readGraph('program-graph-restart', restartedClient);
    expect(restartedGraph.items.map(({ value }) => value)).toEqual(
      graph.items.map(({ value }) => value),
    );
    const replay = await sendProgram('program-apply-after-restart', 10, document, restartedClient);
    expect(payloadOf(replay)).toMatchObject({
      status: 'accepted',
      error: null,
      syncId: applySyncId,
    });
    expect((await readFile(journalPath, 'utf8')).split('\n').filter(Boolean)).toHaveLength(
      beforeReapply.length + 1,
    );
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

interface StreamingProviderController {
  send(delta: { content?: string; reasoning?: string }): void;
  finish(): void;
}

async function startStreamingProviderServer(): Promise<{
  baseUrl: string;
  nextRequest: () => Promise<StreamingProviderController>;
  close: () => Promise<void>;
}> {
  const pendingControllers: StreamingProviderController[] = [];
  const waiters: Array<(controller: StreamingProviderController) => void> = [];
  const server = createServer((request, response) => {
    if (request.method === 'GET' && request.url?.endsWith('/models')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ data: [{ id: 'log-model', name: 'Log Model' }] }));
      return;
    }
    if (request.method === 'POST' && request.url?.endsWith('/chat/completions')) {
      request.resume();
      request.once('end', () => {
        response.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        response.flushHeaders();
        let finished = false;
        const controller: StreamingProviderController = {
          send(delta) {
            if (finished || response.destroyed || response.writableEnded) return;
            const wireDelta: Record<string, string> = {};
            if (delta.content !== undefined) wireDelta.content = delta.content;
            if (delta.reasoning !== undefined) wireDelta.reasoning_content = delta.reasoning;
            response.write(`data: ${JSON.stringify({ choices: [{ delta: wireDelta }] })}\n\n`);
          },
          finish() {
            if (finished) return;
            finished = true;
            if (!response.destroyed && !response.writableEnded) {
              response.write(
                `data: ${JSON.stringify({
                  choices: [{ delta: {}, finish_reason: 'stop' }],
                  usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
                })}\n\n`,
              );
              response.write('data: [DONE]\n\n');
              response.end();
            }
          },
        };
        const waiter = waiters.shift();
        if (waiter) waiter(controller);
        else pendingControllers.push(controller);
      });
      return;
    }
    response.writeHead(404);
    response.end();
  });
  const listening = deferred<void>();
  server.once('error', (error) => listening.reject(error));
  server.listen(0, '127.0.0.1', () => listening.resolve(undefined));
  await listening.promise;
  const address = server.address();
  if (typeof address !== 'object' || address === null) {
    throw new Error('Streaming test provider server did not bind a port');
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    nextRequest: () => {
      const existing = pendingControllers.shift();
      if (existing) return Promise.resolve(existing);
      return new Promise<StreamingProviderController>((resolve) => {
        waiters.push(resolve);
      });
    },
    close: () => {
      const closed = deferred<void>();
      server.close((error) => (error ? closed.reject(error) : closed.resolve(undefined)));
      return closed.promise;
    },
  };
}

async function startLogTestProviderServer(responseText: string): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = createServer((request, response) => {
    if (request.method === 'GET' && request.url?.endsWith('/models')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ data: [{ id: 'log-model', name: 'Log Model' }] }));
      return;
    }
    if (request.method === 'POST' && request.url?.endsWith('/chat/completions')) {
      request.resume();
      request.once('end', () => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: { role: 'assistant', content: responseText },
              },
            ],
            usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
          }),
        );
      });
      return;
    }
    response.writeHead(404);
    response.end();
  });
  const listening = deferred<void>();
  server.once('error', (error) => listening.reject(error));
  server.listen(0, '127.0.0.1', () => listening.resolve(undefined));
  await listening.promise;
  const address = server.address();
  if (typeof address !== 'object' || address === null) {
    throw new Error('Log test provider server did not bind a port');
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    close: () => {
      const closed = deferred<void>();
      server.close((error) => (error ? closed.reject(error) : closed.resolve(undefined)));
      return closed.promise;
    },
  };
}

async function startHangingProviderServer(modelId: string): Promise<{
  baseUrl: string;
  requested: Promise<void>;
  aborted: Promise<void>;
  close: () => Promise<void>;
}> {
  const requestedGate = deferred<void>();
  const abortedGate = deferred<void>();
  let abortedOnce = false;
  const server = createServer((request, response) => {
    if (request.method === 'GET' && request.url?.endsWith('/models')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ data: [{ id: modelId, name: modelId }] }));
      return;
    }
    if (request.method === 'POST' && request.url?.endsWith('/chat/completions')) {
      request.resume();
      request.once('end', () => {
        requestedGate.resolve(undefined);
        const onClosed = (): void => {
          if (abortedOnce) return;
          abortedOnce = true;
          abortedGate.resolve(undefined);
        };
        request.socket.once('close', onClosed);
        response.once('close', onClosed);
      });
      return;
    }
    response.writeHead(404);
    response.end();
  });
  const listening = deferred<void>();
  server.once('error', (error) => listening.reject(error));
  server.listen(0, '127.0.0.1', () => listening.resolve(undefined));
  await listening.promise;
  const address = server.address();
  if (typeof address !== 'object' || address === null) {
    throw new Error('Hanging test provider server did not bind a port');
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requested: requestedGate.promise,
    aborted: abortedGate.promise,
    close: () => {
      const closed = deferred<void>();
      server.close((error) => (error ? closed.reject(error) : closed.resolve(undefined)));
      return closed.promise;
    },
  };
}

async function sendLlmSettings(
  client: TestClient,
  requestId: string,
  action: string,
  args: unknown,
): Promise<Record<string, unknown>> {
  client.send({ type: 'llm.settings.request', requestId, action, args });
  const message = await client.next(
    (candidate) =>
      candidate.type === 'llm.settings.response' && payloadOf(candidate).requestId === requestId,
  );
  return payloadOf(message);
}

async function configureLogTestProvider(
  client: TestClient,
  configId: string,
  baseUrl: string,
  extraSettings: Record<string, string | number | boolean> = {},
): Promise<void> {
  const sendSettings = async (requestId: string, action: string, args: unknown) => {
    expect((await sendLlmSettings(client, requestId, action, args)).error).toBeNull();
  };
  await sendSettings(`${configId}-config`, 'setProviderConfig', {
    config: {
      id: configId,
      type: 'openai-compatible',
      label: 'Log Test Provider',
      enabled: true,
      settings: { baseUrl, model: 'log-model', ...extraSettings },
      tools: { enabled: false, disabledTools: [] },
    },
  });
  await sendSettings(`${configId}-catalog`, 'refreshCatalog', { configId });
  await sendSettings(`${configId}-routing`, 'setRouting', {
    routing: { defaultRoute: { configId, model: 'log-model' }, purposes: {} },
  });
}

async function submitLogTestTask(
  runtime: DaemonRuntime,
  idempotencyKey: string,
  prompt: string,
): Promise<string> {
  runtime.llm.grants.setCallerGrants('local', ['llm.generate']);
  const submitted = await runtime.llm.gateway.submitTask('local', {
    idempotencyKey,
    purpose: 'chat',
    messages: [{ role: 'user', content: prompt }],
    budget: { maxWallMs: 60_000 },
    deadlineAt: new Date(Date.now() + 60_000).toISOString(),
  });
  await waitFor(() => {
    const status = runtime.llm.taskStore.get(submitted.taskId)?.status;
    return status === 'succeeded' || status === 'failed' || status === 'cancelled';
  });
  expect(runtime.llm.taskStore.get(submitted.taskId)?.status).toBe('succeeded');
  return submitted.taskId;
}

async function readChat(
  client: TestClient,
  resource: 'chatSessions' | 'chatTranscript',
  args: unknown,
  options: Record<string, unknown> = {},
) {
  const requestId = `read-${resource}`;
  client.send({ type: `llm.${resource}.sync.request`, requestId, args, ...options });
  const frame = await client.next(
    (message) =>
      message.type === `llm.${resource}.sync.response` &&
      payloadOf(message).requestId === requestId,
  );
  expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThanOrEqual(1024 * 1024);
  return payloadOf(frame);
}

function chatTurn(sessionId: string, turnId: string, create: boolean) {
  return {
    sessionId,
    turnId,
    create,
    learnerMessageId: `q-${turnId}`,
    assistantMessageId: `a-${turnId}`,
    modelId: 'chat/log-model',
  };
}

describe('runtime chat sessions', () => {
  test('closes the migrated database on failed boot and stop, and refuses unreadable future schemas', async () => {
    const dataDir = await makeDataDir();
    const open = vi.spyOn(database, 'openDaemonDatabase');
    try {
      await expect(buildRuntime({ dataDir, token: '' })).rejects.toMatchObject({
        code: 'invalid_token',
      });
      expect((await open.mock.results[0]!.value).isClosed).toBe(true);
      const { runtime } = await buildRuntime({ dataDir });
      const current = await open.mock.results[1]!.value;
      expect(current.isClosed).toBe(false);
      await Promise.all([runtime.stop(), runtime.stop()]);
      expect(current.isClosed).toBe(true);
    } finally {
      open.mockRestore();
    }
    const future = await database.openDaemonDatabase({
      path: join(dataDir, 'daemon.db'),
      modules: [
        {
          ...chatSessionsModule,
          migrations: [
            ...chatSessionsModule.migrations,
            {
              breaking: true,
              up: (sql) => sql.exec('CREATE TABLE chat_future (id INTEGER PRIMARY KEY)'),
            },
          ],
        },
      ],
    });
    future.close();
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(buildRuntime({ dataDir })).rejects.toBeInstanceOf(
        database.DatabaseSchemaTooNewError,
      );
    }
  });

  test('rejects malformed or non-local reads and commands before subscribing or mutating', async () => {
    const { runtime, url } = await startRuntime({
      connectionIdentity: (connection) => ({
        callerId: connection.clientId,
        admin: true,
      }),
    });
    const client = await connectClient(url);
    await authenticate(client, TEST_TOKEN, 'local');
    const other = await connectClient(url);
    await authenticate(other, TEST_TOKEN, 'non-local');
    const session = { sessionId: 'missing' };
    for (const [resource, args] of [
      ['chatSessions', {}],
      ['chatTranscript', session],
    ] as const) {
      const denied = await readChat(other, resource, args, { subscribe: {} });
      expect(denied.error).toMatchObject({ code: 'unauthorized' });
      const invalid = await readChat(
        client,
        resource,
        { ...args, callerId: 'local' },
        { subscribe: {} },
      );
      expect(invalid.error).toMatchObject({ code: 'invalid_request' });
    }
    expect(
      (await readChat(client, 'chatTranscript', session, { subscribe: {} })).error,
    ).toMatchObject({ code: 'not_found' });
    expect(runtime.delivery.owners()).toHaveLength(0);
    for (const [action, args] of [
      ['updateChatSession', { ...session, modelId: 'bad' }],
      ['forkChatSession', { ...session, messageId: '' }],
      ['deleteChatSession', { ...session, callerId: 'local' }],
      ['studyAction', { ...session, operationId: 'bad', kind: 'confirm' }],
      ['getActiveStudyStep', { ...session, callerId: 'local' }],
      ['submitTask', { callerId: 'local', chat: {} }],
    ] as const) {
      expect((await sendLlmSettings(other, action, action, args)).error).toMatchObject({
        code: 'unauthorized',
      });
      expect((await sendLlmSettings(client, action, action, args)).error).toMatchObject({
        code: 'invalid_request',
      });
    }
    for (const page of [{ direction: 'after', cursor: 1 }, { direction: 'before' }]) {
      expect((await readChat(client, 'chatSessions', {}, { page })).error).toMatchObject({
        code: 'invalid_request',
      });
    }
  });

  test('pages backwards without skipping byte-limited messages and restores tail on gap recovery', async () => {
    const dataDir = await makeDataDir();
    const db = await database.openDaemonDatabase({
      path: join(dataDir, 'daemon.db'),
      modules: [chatSessionsModule],
    });
    const sessionId = 'large';
    try {
      const store = new ChatSessionStore(db);
      store.commit({
        chat: chatTurn('older', 'first', true),
        learnerText: 'old',
        assistantText: 'answer',
        stopped: false,
      });
      const escaped = '\u0001'.repeat(200000);
      for (let i = 0; i < 2; i++) {
        store.commit({
          chat: chatTurn(sessionId, String(i), i === 0),
          learnerText: escaped,
          assistantText: escaped,
          stopped: false,
        });
      }
    } finally {
      db.close();
    }
    const { url } = await startRuntime({ dataDir });
    const client = await connectClient(url);
    await authenticate(client);
    const list = await readChat(
      client,
      'chatSessions',
      {},
      { page: { direction: 'tail', limit: 1 } },
    );
    expect(list.snapshot).toMatchObject({ sessions: [{ id: sessionId }], hasOlder: true });
    const page = {
      direction: 'before',
      cursor: SyncResponseMetaSchema.parse(list.sync).startSyncId,
    };
    expect((await readChat(client, 'chatSessions', {}, { page })).snapshot).toMatchObject({
      sessions: [{ id: 'older' }],
      hasOlder: false,
    });
    const tail = await readChat(
      client,
      'chatTranscript',
      { sessionId },
      { page: { direction: 'tail', limit: 1000 } },
    );
    expect(tail.snapshot).toMatchObject({
      messages: [
        { seq: 3, truncated: true },
        { seq: 4, truncated: true },
      ],
      hasOlder: true,
      truncated: true,
    });
    expect(tail.sync).toMatchObject({ startSyncId: 3, hasOlder: true });
    const previous = await readChat(
      client,
      'chatTranscript',
      { sessionId },
      { page: { direction: 'before', cursor: 3 } },
    );
    expect(previous.snapshot).toMatchObject({
      messages: [{ seq: 1 }, { seq: 2 }],
      hasOlder: false,
    });
    const { epoch, headSyncId } = SyncResponseMetaSchema.parse(tail.sync);
    for (const sync of [
      { epoch, afterSyncId: headSyncId },
      { epoch: 'other', afterSyncId: 5 },
    ]) {
      const recovered = await readChat(
        client,
        'chatTranscript',
        { sessionId },
        { sync, page: { direction: 'after', cursor: sync.afterSyncId, limit: 1 } },
      );
      expect(recovered.sync).toMatchObject({ mode: 'snapshot', epoch, startSyncId: 4 });
      expect(recovered.snapshot).toMatchObject({ messages: [{ seq: 4 }], hasOlder: true });
    }
  });

  test('streams commits and explicit Stop, applies commands, releases deleted subscriptions and reopens the fork', async () => {
    const { runtime, url, dataDir } = await startRuntime();
    const provider = await startStreamingProviderServer();
    const sessionId = 'persisted';
    try {
      const client = await connectClient(url);
      await authenticate(client);
      await configureLogTestProvider(client, 'chat', provider.baseUrl);
      runtime.llm.grants.setCallerGrants('local', ['llm.generate']);
      const submit = async (id: string, create: boolean) => {
        const response = await sendLlmSettings(client, id, 'submitTask', {
          idempotencyKey: id,
          purpose: 'chat',
          chat: chatTurn(sessionId, id, create),
          route: { configId: 'chat', model: 'log-model' },
          messages: [{ role: 'user', content: id }],
          budget: { maxWallMs: 60000 },
          deadlineAt: new Date(Date.now() + 60000).toISOString(),
        });
        expect(response.error).toBeNull();
        return TaskSubmitResponseSchema.parse(response.result).taskId;
      };
      const list = await readChat(client, 'chatSessions', {}, { subscribe: {} });
      expect(list.snapshot).toMatchObject({ sessions: [] });
      const firstTask = await submit('first', true);
      const first = await provider.nextRequest();
      first.send({ content: 'reply' });
      first.finish();
      await waitFor(() => runtime.llm.taskStore.get(firstTask)?.status === 'succeeded');
      const created = await client.next((message) => message.type === 'llm.chatSessions.update');
      expect(payloadOf(created)).toMatchObject({
        subscriptionId: list.subscriptionId,
        event: { kind: 'upsert', session: { id: sessionId } },
      });
      const history = await readChat(client, 'chatTranscript', { sessionId }, { subscribe: {} });
      expect(history.snapshot).toMatchObject({ messages: [{ text: 'first' }, { text: 'reply' }] });
      const taskId = await submit('second', false);
      const second = await provider.nextRequest();
      second.send({ content: 'partial' });
      await waitFor(() => runtime.llm.taskContent.snapshot(taskId)?.text === 'partial');
      expect(
        (await sendLlmSettings(client, 'busy', 'deleteChatSession', { sessionId })).error,
      ).toMatchObject({ code: 'conflict' });
      const stopped = await sendLlmSettings(client, 'stop', 'cancelTask', {
        taskId,
        chatStop: true,
      });
      expect(stopped.result).toMatchObject({ cancelled: true });
      second.finish();
      const { epoch, headSyncId } = SyncResponseMetaSchema.parse(history.sync);
      const appended = await client.next((message) => message.type === 'llm.chatTranscript.update');
      expect(payloadOf(appended)).toMatchObject({
        subscriptionId: history.subscriptionId,
        prevSyncId: headSyncId,
        epoch,
        event: {
          kind: 'append',
          messages: [{ text: 'second' }, { text: 'partial', status: 'stopped' }],
        },
      });
      const recovered = await readChat(
        client,
        'chatTranscript',
        { sessionId },
        {
          sync: { epoch, afterSyncId: headSyncId },
          page: { direction: 'after', cursor: headSyncId, limit: 1 },
        },
      );
      expect(recovered.sync).toMatchObject({ mode: 'snapshot', reason: 'cursor_expired' });
      expect(recovered.snapshot).toMatchObject({ messages: [{ seq: 4, status: 'stopped' }] });
      const update = await sendLlmSettings(client, 'update', 'updateChatSession', {
        sessionId,
        modelId: 'chat/log-model',
        goal: 'learn',
      });
      expect(update.result).toMatchObject({ id: sessionId, goal: 'learn' });
      const fork = await sendLlmSettings(client, 'fork', 'forkChatSession', {
        sessionId,
        messageId: 'a-first',
      });
      expect(fork.error).toBeNull();
      const forkId = ChatSessionSummarySchema.parse(fork.result).id;
      expect(
        (await sendLlmSettings(client, 'delete', 'deleteChatSession', { sessionId })).result,
      ).toEqual({ sessionId });
      const removed = await client.next((message) => message.type === 'llm.chatTranscript.update');
      expect(payloadOf(removed)).toMatchObject({
        prevSyncId: payloadOf(appended).syncId,
        event: { kind: 'remove', sessionId },
      });
      await client.next(
        (message) =>
          message.type === 'llm.chatSessions.update' &&
          ChatSessionsEventSchema.parse(payloadOf(message).event).kind === 'remove',
      );
      expect(runtime.delivery.owners()).toHaveLength(1);
      client.send({
        type: 'runtime.unsubscribe',
        requestId: 'unsub',
        subscriptionId: list.subscriptionId,
      });
      await client.next((message) => message.type === 'runtime.unsubscribe.response');
      expect(runtime.delivery.owners()).toHaveLength(0);
      await readChat(client, 'chatTranscript', { sessionId: forkId }, { subscribe: {} });
      expect(runtime.delivery.owners()).toHaveLength(1);
      client.ws.close();
      await client.waitClosed();
      await waitFor(() => runtime.delivery.owners().length === 0);
      await runtime.stop();
      const restarted = await startRuntime({ dataDir });
      const reader = await connectClient(restarted.url);
      await authenticate(reader);
      const saved = await readChat(
        reader,
        'chatTranscript',
        { sessionId: forkId },
        { subscribe: {} },
      );
      expect(saved.snapshot).toMatchObject({ messages: [{ text: 'first' }, { text: 'reply' }] });
      expect((await readChat(reader, 'chatTranscript', { sessionId })).error).toMatchObject({
        code: 'not_found',
      });
      await restarted.runtime.stop();
      expect(restarted.runtime.delivery.owners()).toHaveLength(0);
    } finally {
      await runtime.stop();
      await provider.close();
    }
  });
});

describe('runtime structured local logging', () => {
  test('redacts runtime tokens from saved chat turns, task records and durable files', async () => {
    const runtimeToken = 'runtime-chat-private-token-90210';
    const provider = await startLogTestProviderServer(`Answer ${runtimeToken}`);
    const { runtime, url, dataDir } = await startRuntime({ token: runtimeToken });
    try {
      const client = await connectClient(url);
      await authenticate(client, runtimeToken);
      await configureLogTestProvider(client, 'chat', provider.baseUrl);
      runtime.llm.grants.setCallerGrants('local', ['llm.generate']);
      const submitted = await sendLlmSettings(client, 'private', 'submitTask', {
        idempotencyKey: 'private',
        purpose: 'chat',
        chat: chatTurn('private', 'private', true),
        route: { configId: 'chat', model: 'log-model' },
        messages: [{ role: 'user', content: `Ask ${runtimeToken}` }],
        budget: { maxWallMs: 60_000 },
        deadlineAt: new Date(Date.now() + 60_000).toISOString(),
      });
      expect(submitted.error).toBeNull();
      const taskId = TaskSubmitResponseSchema.parse(submitted.result).taskId;
      await waitFor(() => runtime.llm.taskStore.get(taskId)?.status === 'succeeded');
      const transcript = await readChat(client, 'chatTranscript', { sessionId: 'private' });
      expect(transcript.snapshot).toMatchObject({
        messages: [{ text: 'Ask [redacted]' }, { text: 'Answer [redacted]' }],
      });
      const sessions = await readChat(client, 'chatSessions', {});
      expect(JSON.stringify({ transcript, sessions })).not.toContain(runtimeToken);
      sendGraphTransaction(client, 'redaction-seed', 'owner', 1, {
        kind: 'upsertConcept',
        concept: { id: 'axes', title: 'Coordinate axes' },
      });
      expect(payloadOf(await transactionResponseFor(client, 'redaction-seed')).status).toBe(
        'accepted',
      );
      const sessionId = 'private';
      const opened = await sendLlmSettings(client, 'start', 'studyAction', {
        sessionId,
        operationId: 'start',
        kind: 'start',
        action: 'placement',
        conceptId: 'axes',
      });
      const { step } = StudyResultSchema.parse(opened.result);
      const answered = await sendLlmSettings(client, 'answer', 'studyAction', {
        sessionId,
        operationId: 'answer',
        kind: 'answer',
        stepId: step!.id,
        revision: step!.revision,
        answer: `My explanation ${runtimeToken}`,
      });
      expect(answered.result).toMatchObject({ step: { answer: 'My explanation [redacted]' } });
      const saved = await sendLlmSettings(client, 'rate', 'studyAction', {
        sessionId,
        operationId: 'rate',
        kind: 'confirm',
        stepId: step!.id,
        revision: StudyResultSchema.parse(answered.result).step!.revision,
        outcome: 'partial',
      });
      expect(saved.error).toBeNull();
      expect(JSON.stringify(await readChat(client, 'chatTranscript', { sessionId }))).not.toContain(
        runtimeToken,
      );
      expect(JSON.stringify(runtime.llm.taskStore.get(taskId))).not.toContain(runtimeToken);
      expect(JSON.stringify(runtime.llm.taskStore.get(taskId)?.request.messages)).not.toContain(
        runtimeToken,
      );
      client.ws.close();
      await runtime.stop();
      for (const entry of await readdir(dataDir, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const filePath = join(entry.parentPath, entry.name);
        if (filePath === join(dataDir, 'runtime', 'token')) continue;
        expect((await readFile(filePath)).includes(Buffer.from(runtimeToken)), filePath).toBe(
          false,
        );
      }
    } finally {
      await runtime.stop();
      await provider.close();
    }
  });

  test('reports task outcomes and queue storage transitions without task content', async () => {
    const logs: StructuredLogEntry[] = [];
    const provider = await startLogTestProviderServer('runtime-result-secret');
    try {
      const { runtime, url } = await startRuntime({
        logSink: { write: (entry) => logs.push(entry) },
        storageRecovery: { initialDelayMs: 10, maxDelayMs: 40, multiplier: 2 },
      });
      const client = await connectClient(url);
      await authenticate(client);
      await configureLogTestProvider(client, 'cfg-log', provider.baseUrl);
      const taskId = await submitLogTestTask(runtime, 'log-task-1', 'runtime-prompt-secret');
      await waitFor(() => logs.some((entry) => entry.event === 'llm.task.finished'));
      const finished = logs.find((entry) => entry.event === 'llm.task.finished');
      expect(finished).toMatchObject({
        level: 'info',
        event: 'llm.task.finished',
        fields: {
          taskId,
          provider: 'cfg-log',
          model: 'log-model',
          status: 'succeeded',
          outcome: 'succeeded',
          usage: { inputTokens: 11, outputTokens: 7, totalTokens: 18 },
          toolCalls: 0,
        },
      });
      expect(typeof (finished?.fields as { durationMs?: unknown } | undefined)?.durationMs).toBe(
        'number',
      );
      expect(JSON.stringify(finished)).not.toContain('runtime-prompt-secret');
      expect(JSON.stringify(finished)).not.toContain('runtime-result-secret');

      runtime.llm.taskQueue.noteStorageFailure(new Error('disk full /private/path'), {
        operation: 'launch-save',
        taskId,
      });
      await waitFor(() => logs.some((entry) => entry.event === 'llm.task.storage_degraded'));
      const degraded = logs.find((entry) => entry.event === 'llm.task.storage_degraded');
      expect(degraded).toMatchObject({
        level: 'error',
        fields: {
          operation: 'launch-save',
          taskId,
          reason: 'Task storage is unavailable',
          storagePaused: true,
        },
      });
      expect(JSON.stringify(degraded)).not.toContain('/private/path');
      await waitFor(
        () => logs.some((entry) => entry.event === 'llm.task.storage_recovered'),
        2_000,
      );
      const recovered = logs.find((entry) => entry.event === 'llm.task.storage_recovered');
      expect(recovered).toMatchObject({
        level: 'info',
        fields: { pendingTransitions: 0, storagePaused: false },
      });
    } finally {
      await provider.close();
    }
  });

  test('default runtime persists outcomes to the bounded local log file', async () => {
    const provider = await startLogTestProviderServer('file-result-secret');
    try {
      const { runtime, dataDir, url } = await startRuntime();
      const client = await connectClient(url);
      await authenticate(client);
      await configureLogTestProvider(client, 'cfg-file', provider.baseUrl);
      await submitLogTestTask(runtime, 'log-task-2', 'file-prompt-secret');
      const content = await readFile(join(dataDir, 'runtime', 'daemon.log'), 'utf8');
      const entries = content
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as StructuredLogEntry);
      const finished = entries.find((entry) => entry.event === 'llm.task.finished');
      expect(finished).toMatchObject({
        fields: {
          provider: 'cfg-file',
          model: 'log-model',
          outcome: 'succeeded',
          toolCalls: 0,
        },
      });
      expect(content).not.toContain('file-prompt-secret');
      expect(content).not.toContain('file-result-secret');
    } finally {
      await provider.close();
    }
  });

  test('isolates sink write failures without stopping tasks or recursing', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const provider = await startLogTestProviderServer('failing-sink-result');
    try {
      const { runtime, url } = await startRuntime({
        logSink: {
          write() {
            throw new Error('disk full');
          },
        },
      });
      const client = await connectClient(url);
      await authenticate(client);
      await configureLogTestProvider(client, 'cfg-failing', provider.baseUrl);
      const taskId = await submitLogTestTask(runtime, 'log-task-3', 'failing-sink-prompt');
      expect(runtime.llm.taskStore.get(taskId)?.status).toBe('succeeded');
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      await provider.close();
      errorSpy.mockRestore();
    }
  });
});

const RECOVERY_CHILD_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../dist/runtime/recovery-child-fixture.js',
);
const RECOVERY_WATCHDOG_MS = 5_000;

type BarrierPhase = 'before' | 'after';

interface ChildExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

interface ChildMessageWaiter {
  predicate: (message: Record<string, unknown>) => boolean;
  resolve: (message: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  description: string;
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

class RecoveryChild {
  private readonly child: ChildProcess;
  private readonly messages: Array<Record<string, unknown>> = [];
  private readonly waiters: ChildMessageWaiter[] = [];
  private readonly exited: Promise<ChildExit>;
  private readonly resolveExited: (info: ChildExit) => void;
  private output = '';
  private exitInfo: ChildExit | undefined;
  private diagnosticsCounter = 0;
  url = '';
  phase = 'spawned';

  constructor(child: ChildProcess) {
    this.child = child;
    const exitDeferred = deferred<ChildExit>();
    this.exited = exitDeferred.promise;
    this.resolveExited = exitDeferred.resolve;
    const appendOutput = (chunk: string | Buffer): void => {
      this.appendOutput(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    };
    child.stdout?.on('data', appendOutput);
    child.stderr?.on('data', appendOutput);
    child.on('message', (message: unknown) => {
      if (isRecordValue(message)) this.pushMessage(message);
    });
    child.once('error', (error: Error) => {
      this.appendOutput(`spawn error: ${error.message}\n`);
      this.rejectWaiters(`Recovery child error: ${error.message}`);
    });
    const settleExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (this.exitInfo !== undefined) return;
      this.exitInfo = { code, signal };
      this.resolveExited(this.exitInfo);
      this.rejectWaiters(
        `Recovery child exited (code ${code ?? 'null'}, signal ${signal ?? 'none'})`,
      );
    };
    child.once('exit', settleExit);
    child.once('close', settleExit);
  }

  markPhase(phase: string): void {
    this.phase = phase;
  }

  private appendOutput(text: string): void {
    this.output = `${this.output}${text}`;
    if (this.output.length > 8_000) this.output = this.output.slice(-8_000);
  }

  details(): string {
    const pending =
      this.messages.length > 0 ? `; pending IPC: ${JSON.stringify(this.messages.slice(-5))}` : '';
    const output = this.output.trim();
    const outputSuffix = output.length > 0 ? `; child output: ${output.slice(-2_000)}` : '';
    return `last phase: ${this.phase}${pending}${outputSuffix}`;
  }

  private rejectWaiters(reason: string): void {
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(
        new Error(`${reason} while waiting for ${waiter.description}; ${this.details()}`),
      );
    }
  }

  private pushMessage(message: Record<string, unknown>): void {
    this.messages.push(message);
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (let index = 0; index < this.waiters.length; index += 1) {
        const waiter = this.waiters[index];
        if (waiter === undefined) continue;
        const messageIndex = this.messages.findIndex(waiter.predicate);
        if (messageIndex < 0) continue;
        const [matched] = this.messages.splice(messageIndex, 1);
        clearTimeout(waiter.timer);
        this.waiters.splice(index, 1);
        index -= 1;
        progressed = true;
        if (matched !== undefined) waiter.resolve(matched);
      }
    }
  }

  nextMessage(
    predicate: (message: Record<string, unknown>) => boolean,
    description: string,
    timeoutMs = RECOVERY_WATCHDOG_MS,
  ): Promise<Record<string, unknown>> {
    const index = this.messages.findIndex(predicate);
    if (index >= 0) {
      const [message] = this.messages.splice(index, 1);
      if (message !== undefined) return Promise.resolve(message);
    }
    if (this.exitInfo !== undefined) {
      return Promise.reject(
        new Error(
          `Recovery child already exited while waiting for ${description}; ${this.details()}`,
        ),
      );
    }
    const pending = deferred<Record<string, unknown>>();
    // Real wall-clock watchdog: a hung child cannot be advanced with fake timers.
    const timer = setTimeout(() => {
      const waiterIndex = this.waiters.findIndex((waiter) => waiter.timer === timer);
      if (waiterIndex >= 0) this.waiters.splice(waiterIndex, 1);
      pending.reject(
        new Error(`Timed out after ${timeoutMs}ms waiting for ${description}; ${this.details()}`),
      );
    }, timeoutMs);
    this.waiters.push({
      predicate,
      resolve: pending.resolve,
      reject: pending.reject,
      timer,
      description,
    });
    return pending.promise;
  }

  send(message: Record<string, unknown>): void {
    if (!this.child.connected) {
      throw new Error(
        `Recovery child IPC is closed while sending ${String(message.type)}; ${this.details()}`,
      );
    }
    this.child.send(message);
  }

  async armBarrier(phase: BarrierPhase): Promise<void> {
    this.send({ type: 'arm', phase });
    await this.nextMessage(
      (message) => message.type === 'armed' && message.phase === phase,
      `arm ${phase}-commit barrier`,
    );
    this.phase = `armed ${phase}-commit barrier`;
  }

  async waitForBarrier(
    phase: BarrierPhase,
    description?: string,
  ): Promise<Record<string, unknown>> {
    const message = await this.nextMessage(
      (candidate) => candidate.type === 'barrier' && candidate.phase === phase,
      description ?? `${phase}-commit barrier`,
    );
    this.phase = `${phase}-commit barrier reached`;
    return message;
  }

  async releaseBarrier(): Promise<void> {
    this.send({ type: 'release' });
    await this.nextMessage(
      (message) => message.type === 'released',
      'barrier release acknowledgement',
    );
    this.phase = 'barrier released';
  }

  async waitForDispatch(requestId: string): Promise<Record<string, unknown>> {
    const message = await this.nextMessage(
      (candidate) => candidate.type === 'dispatch' && candidate.requestId === requestId,
      `dispatch of ${requestId}`,
    );
    this.phase = `dispatched ${requestId}`;
    return message;
  }

  async waitForDetached(description: string): Promise<Record<string, unknown>> {
    const message = await this.nextMessage(
      (candidate) => candidate.type === 'detached',
      description,
    );
    this.phase = description;
    return message;
  }

  async diagnostics(): Promise<{ owners: number; journalSeq: number; concepts: number }> {
    this.diagnosticsCounter += 1;
    const id = `diagnostics-${this.diagnosticsCounter}`;
    this.send({ type: 'diagnostics', id });
    const response = await this.nextMessage(
      (message) => message.type === 'diagnostics.response' && message.id === id,
      `diagnostics ${id}`,
    );
    const { owners, journalSeq, concepts } = response;
    if (
      typeof owners !== 'number' ||
      typeof journalSeq !== 'number' ||
      typeof concepts !== 'number'
    ) {
      throw new Error(`Malformed diagnostics response; ${this.details()}`);
    }
    return { owners, journalSeq, concepts };
  }

  async waitForExit(description: string, timeoutMs = RECOVERY_WATCHDOG_MS): Promise<ChildExit> {
    if (this.exitInfo !== undefined) return this.exitInfo;
    const timedOut = deferred<never>();
    // Real wall-clock watchdog: a stuck child process cannot be advanced with fake timers.
    const timer = setTimeout(() => {
      timedOut.reject(
        new Error(`Timed out after ${timeoutMs}ms waiting for ${description}; ${this.details()}`),
      );
    }, timeoutMs);
    try {
      return await Promise.race([this.exited, timedOut.promise]);
    } finally {
      clearTimeout(timer);
    }
  }

  async kill(description = 'forced termination'): Promise<ChildExit> {
    if (this.exitInfo !== undefined) return this.exitInfo;
    try {
      this.child.kill('SIGKILL');
    } catch {
      // Already exited.
    }
    const info = await this.waitForExit(description);
    this.phase = description;
    return info;
  }

  async terminate(): Promise<void> {
    if (this.exitInfo === undefined) {
      try {
        this.child.kill('SIGKILL');
      } catch {
        // Already exited.
      }
      await this.waitForExit('cleanup termination', 3_000).catch(() => undefined);
    }
    if (this.child.connected) {
      try {
        this.child.disconnect();
      } catch {
        // Channel already gone.
      }
    }
  }
}

async function startRecoveryChild(dataDir: string): Promise<RecoveryChild> {
  const child = fork(RECOVERY_CHILD_PATH, [], {
    env: { ...process.env, RECOVERY_CHILD_DATA_DIR: dataDir, RECOVERY_CHILD_TOKEN: TEST_TOKEN },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const recovery = new RecoveryChild(child);
  recoveryChildren.push(recovery);
  try {
    const ready = await recovery.nextMessage(
      (message) => message.type === 'ready' || message.type === 'fatal',
      'daemon ready',
    );
    if (ready.type === 'fatal') {
      throw new Error(
        `Recovery child failed to start: ${String(ready.message)}; ${recovery.details()}`,
      );
    }
    if (typeof ready.url !== 'string' || ready.url.length === 0) {
      throw new Error(`Recovery child ready message had no URL; ${recovery.details()}`);
    }
    recovery.url = ready.url;
    recovery.markPhase('ready');
    return recovery;
  } catch (error) {
    await recovery.terminate();
    throw error;
  }
}

async function readLearningJournalRecords(
  dataDir: string,
): Promise<Array<Record<string, unknown>>> {
  let content: string;
  try {
    content = await readFile(join(dataDir, 'learning', 'journal.jsonl'), 'utf8');
  } catch (error) {
    if (isRecordValue(error) && error.code === 'ENOENT') return [];
    throw error;
  }
  return content
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => {
      const parsed: unknown = JSON.parse(line);
      if (!isRecordValue(parsed)) throw new Error('Learning journal line is not an object');
      return parsed;
    });
}

function sendGraphTransaction(
  client: TestClient,
  requestId: string,
  clientId: string,
  transactionId: number,
  intent: unknown,
): void {
  client.send({
    type: 'learning.graph.transaction.request',
    requestId,
    clientId,
    transactionId,
    args: {},
    intent,
  });
}

function sendAttemptTransaction(
  client: TestClient,
  requestId: string,
  clientId: string,
  transactionId: number,
  attempt: Record<string, unknown>,
): void {
  client.send({
    type: 'learning.attempts.transaction.request',
    requestId,
    clientId,
    transactionId,
    args: {},
    intent: { kind: 'recordAttempt', attempt },
  });
}

async function subscribeLearning(
  client: TestClient,
  prefix: 'graph' | 'plan',
  requestId: string,
): Promise<WireMessage> {
  client.send({
    type: `learning.${prefix}.sync.request`,
    requestId,
    args: {},
    subscribe: {},
  });
  return client.next(
    (message) =>
      message.type === `learning.${prefix}.sync.response` &&
      payloadOf(message).requestId === requestId,
  );
}

interface CollectionSnapshotView {
  subscriptionId: string;
  headSyncId: number;
  items: Array<{ syncId: number; value: Record<string, unknown> }>;
  meta: Record<string, unknown>;
}

function collectionSnapshotOf(response: WireMessage): CollectionSnapshotView {
  const payload = payloadOf(response);
  if (payload.error !== null && payload.error !== undefined) {
    throw new Error(`Subscription failed: ${JSON.stringify(payload.error)}`);
  }
  const subscriptionId = payload.subscriptionId;
  if (typeof subscriptionId !== 'string') {
    throw new Error('Subscription response did not include a subscriptionId');
  }
  const snapshot = payload.snapshot;
  if (!isRecordValue(snapshot)) throw new Error('Subscription response did not include a snapshot');
  const sync = payload.sync;
  if (!isRecordValue(sync) || typeof sync.headSyncId !== 'number') {
    throw new Error('Subscription response did not include a sync head position');
  }
  const rawItems = snapshot.items;
  if (!Array.isArray(rawItems)) throw new Error('Subscription snapshot did not include items');
  const items = rawItems.map((item) => {
    if (!isRecordValue(item) || typeof item.syncId !== 'number' || !isRecordValue(item.value)) {
      throw new Error('Subscription snapshot item is malformed');
    }
    return { syncId: item.syncId, value: item.value };
  });
  const meta = snapshot.meta;
  if (!isRecordValue(meta)) throw new Error('Subscription snapshot did not include metadata');
  return { subscriptionId, headSyncId: sync.headSyncId, items, meta };
}

function upsertsOfUpdate(
  message: WireMessage,
): Array<{ syncId?: number; value?: Record<string, unknown> }> {
  const event = payloadOf(message).event;
  if (!isRecordValue(event) || !Array.isArray(event.upserts)) return [];
  const result: Array<{ syncId?: number; value?: Record<string, unknown> }> = [];
  for (const entry of event.upserts) {
    if (!isRecordValue(entry)) continue;
    result.push({
      ...(typeof entry.syncId === 'number' ? { syncId: entry.syncId } : {}),
      ...(isRecordValue(entry.value) ? { value: entry.value } : {}),
    });
  }
  return result;
}

describe('recovery integration across subprocess, transport and storage boundaries', () => {
  test.each(['before', 'after'] as const)(
    'recovers the exact study card after a crash %s journal append without replaying a write',
    async (phase) => {
      const dataDir = await makeDataDir();
      const first = await startRecoveryChild(dataDir);
      const writer = await connectClient(first.url);
      await authenticate(writer);
      sendGraphTransaction(writer, 'seed', 'study-client', 1, {
        kind: 'upsertConcept',
        concept: { id: 'axes', title: 'Coordinate axes' },
      });
      expect(payloadOf(await transactionResponseFor(writer, 'seed')).status).toBe('accepted');
      const sessionId = 'crash-study';
      const opened = await sendLlmSettings(writer, 'open', 'studyAction', {
        kind: 'start',
        action: 'placement',
        conceptId: 'axes',
        sessionId,
        operationId: 'open',
      });
      expect(opened.error).toBeNull();
      const { step } = StudyResultSchema.parse(opened.result);
      const confirmation = {
        sessionId,
        kind: 'confirm',
        stepId: step!.id,
        revision: step!.revision,
        outcome: 'correct',
        operationId: 'confirm',
      };
      await first.armBarrier(phase);
      writer.send({
        type: 'llm.settings.request',
        requestId: 'rate',
        action: 'studyAction',
        args: confirmation,
      });
      const barrier = await first.waitForBarrier(phase);
      await first.kill(`study crash ${phase} journal append`);
      await writer.waitClosed();

      const restarted = await startRecoveryChild(dataDir);
      const reader = await connectClient(restarted.url);
      await authenticate(reader);
      const response = await readChat(reader, 'chatTranscript', { sessionId }, { subscribe: {} });
      const snapshot = ChatTranscriptSnapshotSchema.parse(response.snapshot);
      if (phase === 'after') {
        expect(snapshot.activeStep).toBeUndefined();
        expect(snapshot.messages).toMatchObject([
          {
            role: 'study',
            step: { id: step!.id, phase: 'completed', outcome: 'correct', syncId: barrier.syncId },
          },
        ]);
      } else {
        expect(snapshot.activeStep).toEqual(step);
        expect(snapshot.messages).toMatchObject([{ role: 'study', step }]);
      }
      const graph = collectionSnapshotOf(await subscribeLearning(reader, 'graph', 'read-back'));
      expect(graph.items[0]?.value.attemptCount).toBe(phase === 'after' ? 1 : 0);
      expect(await readLearningJournalRecords(dataDir)).toHaveLength(phase === 'after' ? 2 : 1);
      // An explicit retry either retrieves the existing receipt or records the still-open step.
      const retried = await sendLlmSettings(reader, 'retry', 'studyAction', confirmation);
      expect(retried.error).toBeNull();
      expect(retried.result).toMatchObject({
        step: { id: step!.id, phase: 'completed', outcome: 'correct' },
      });
      expect(await readLearningJournalRecords(dataDir)).toHaveLength(2);
    },
  );
  test('kills before durable append, restarts the same root and replays the same identity once', async () => {
    const dataDir = await makeDataDir();
    const first = await startRecoveryChild(dataDir);
    let client = await connectClient(first.url);
    await authenticate(client);
    await first.armBarrier('before');
    sendGraphTransaction(client, 'before-commit-1', 'before-client', 1, {
      kind: 'upsertConcept',
      concept: { id: 'a', title: 'Concept A', topic: 'math' },
    });
    const barrier = await first.waitForBarrier('before', 'before-durable-append barrier');
    expect(barrier).toMatchObject({
      syncId: 1,
      clientId: 'before-client',
      transactionId: 1,
    });
    await first.kill('kill before durable append');
    await client.waitClosed();
    expect(await readLearningJournalRecords(dataDir)).toEqual([]);

    const restarted = await startRecoveryChild(dataDir);
    client = await connectClient(restarted.url);
    await authenticate(client);
    const graphSubscription = collectionSnapshotOf(
      await subscribeLearning(client, 'graph', 'before-graph-sub'),
    );
    const planSubscription = collectionSnapshotOf(
      await subscribeLearning(client, 'plan', 'before-plan-sub'),
    );
    expect(graphSubscription).toMatchObject({ headSyncId: 0, items: [] });
    expect(planSubscription).toMatchObject({ headSyncId: 0, items: [] });

    sendGraphTransaction(client, 'before-commit-replay', 'before-client', 1, {
      kind: 'upsertConcept',
      concept: { id: 'a', title: 'Concept A', topic: 'math' },
    });
    const replay = await transactionResponseFor(client, 'before-commit-replay');
    expect(payloadOf(replay)).toMatchObject({ status: 'accepted', syncId: 1, error: null });

    const graphUpdate = await client.next(
      (message) => message.type === 'learning.graph.update' && payloadOf(message).syncId === 1,
    );
    expect(payloadOf(graphUpdate).subscriptionId).toBe(graphSubscription.subscriptionId);
    expect(upsertsOfUpdate(graphUpdate).some((entry) => entry.value?.id === 'a')).toBe(true);
    const planUpdate = await client.next(
      (message) => message.type === 'learning.plan.update' && payloadOf(message).syncId === 1,
    );
    expect(payloadOf(planUpdate).subscriptionId).toBe(planSubscription.subscriptionId);
    expect(upsertsOfUpdate(planUpdate).some((entry) => entry.value?.conceptId === 'a')).toBe(true);

    const records = await readLearningJournalRecords(dataDir);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      seq: 1,
      outcome: 'accepted',
      syncId: 1,
      maxSyncId: 1,
      receipt: { clientId: 'before-client', transactionId: 1 },
    });

    sendGraphTransaction(client, 'before-commit-replay-2', 'before-client', 1, {
      kind: 'upsertConcept',
      concept: { id: 'a', title: 'Concept A', topic: 'math' },
    });
    const replayAgain = await transactionResponseFor(client, 'before-commit-replay-2');
    expect(payloadOf(replayAgain)).toMatchObject({ status: 'accepted', syncId: 1, error: null });
    expect(await readLearningJournalRecords(dataDir)).toHaveLength(1);
    expect(
      client.hasMessage(
        (message) =>
          message.type === 'learning.graph.update' || message.type === 'learning.plan.update',
      ),
    ).toBe(false);
  });

  test('recovers a durably committed transaction after a lost acknowledgement with graph and plan subscriptions', async () => {
    const dataDir = await makeDataDir();
    const first = await startRecoveryChild(dataDir);
    let client = await connectClient(first.url);
    await authenticate(client);
    sendGraphTransaction(client, 'seed-1', 'seed-client', 1, {
      kind: 'upsertConcept',
      concept: { id: 'a', title: 'Concept A', topic: 'math' },
    });
    expect(payloadOf(await transactionResponseFor(client, 'seed-1'))).toMatchObject({
      status: 'accepted',
      syncId: 1,
      error: null,
    });

    const attempt = {
      conceptId: 'a',
      mode: 'recall',
      outcome: 'partial',
      selfExplanation: 'missed one step',
    };
    await first.armBarrier('after');
    sendAttemptTransaction(client, 'after-commit-1', 'after-client', 1, attempt);
    const barrier = await first.waitForBarrier('after', 'after-durable-append barrier');
    expect(barrier).toMatchObject({
      syncId: 2,
      clientId: 'after-client',
      transactionId: 1,
      status: 'committed',
    });
    expect(client.hasMessage((message) => payloadOf(message).requestId === 'after-commit-1')).toBe(
      false,
    );
    await first.kill('kill after durable append before reply');
    await client.waitClosed();

    const committed = await readLearningJournalRecords(dataDir);
    expect(committed).toHaveLength(2);
    expect(committed[0]).toMatchObject({ seq: 1, outcome: 'accepted', syncId: 1 });
    expect(committed[1]).toMatchObject({
      seq: 2,
      outcome: 'accepted',
      syncId: 2,
      maxSyncId: 2,
      receipt: { clientId: 'after-client', transactionId: 1 },
    });

    const restarted = await startRecoveryChild(dataDir);
    client = await connectClient(restarted.url);
    await authenticate(client);
    const graphSubscription = collectionSnapshotOf(
      await subscribeLearning(client, 'graph', 'after-graph-sub'),
    );
    const planSubscription = collectionSnapshotOf(
      await subscribeLearning(client, 'plan', 'after-plan-sub'),
    );
    expect(graphSubscription.headSyncId).toBe(2);
    expect(graphSubscription.items).toHaveLength(1);
    expect(graphSubscription.items[0]).toMatchObject({
      syncId: 2,
      value: { id: 'a', mastery: 'learning', attemptCount: 1 },
    });
    expect(planSubscription.headSyncId).toBe(2);
    expect(planSubscription.items).toHaveLength(1);
    expect(planSubscription.items[0]).toMatchObject({
      syncId: 2,
      value: { conceptId: 'a', reason: 'relearn' },
    });

    sendAttemptTransaction(client, 'after-replay-1', 'after-client', 1, attempt);
    expect(payloadOf(await transactionResponseFor(client, 'after-replay-1'))).toMatchObject({
      status: 'accepted',
      syncId: 2,
      error: null,
    });
    expect(await readLearningJournalRecords(dataDir)).toHaveLength(2);
    expect(
      client.hasMessage(
        (message) =>
          message.type === 'learning.graph.update' || message.type === 'learning.plan.update',
      ),
    ).toBe(false);

    sendAttemptTransaction(client, 'after-conflict-1', 'after-client', 1, {
      ...attempt,
      outcome: 'correct',
    });
    expect(payloadOf(await transactionResponseFor(client, 'after-conflict-1'))).toMatchObject({
      status: 'rejected',
      syncId: null,
      error: { code: 'conflict', domainCode: 'sync.transaction_conflict' },
    });
    expect(await readLearningJournalRecords(dataDir)).toHaveLength(2);

    sendGraphTransaction(client, 'after-new-1', 'after-client', 2, {
      kind: 'upsertConcept',
      concept: { id: 'b', title: 'Concept B', topic: 'history' },
    });
    expect(payloadOf(await transactionResponseFor(client, 'after-new-1'))).toMatchObject({
      status: 'accepted',
      syncId: 3,
      error: null,
    });
    const graphUpdate = await client.next(
      (message) => message.type === 'learning.graph.update' && payloadOf(message).syncId === 3,
    );
    expect(payloadOf(graphUpdate).subscriptionId).toBe(graphSubscription.subscriptionId);
    expect(upsertsOfUpdate(graphUpdate).some((entry) => entry.value?.id === 'b')).toBe(true);
    const planUpdate = await client.next(
      (message) => message.type === 'learning.plan.update' && payloadOf(message).syncId === 3,
    );
    expect(payloadOf(planUpdate).subscriptionId).toBe(planSubscription.subscriptionId);
    expect(upsertsOfUpdate(planUpdate).some((entry) => entry.value?.conceptId === 'b')).toBe(true);
  });

  test('overlaps matching and conflicting requests before commit with one effect and one position', async () => {
    const dataDir = await makeDataDir();
    const child = await startRecoveryChild(dataDir);
    const client = await connectClient(child.url);
    await authenticate(client);
    const intent = {
      kind: 'upsertConcept',
      concept: { id: 'a', title: 'Concept A', topic: 'math' },
    };
    await child.armBarrier('before');
    sendGraphTransaction(client, 'overlap-first', 'overlap-client', 1, intent);
    const barrier = await child.waitForBarrier('before', 'overlap before-commit barrier');
    expect(barrier).toMatchObject({
      syncId: 1,
      clientId: 'overlap-client',
      transactionId: 1,
    });

    sendGraphTransaction(client, 'overlap-match', 'overlap-client', 1, intent);
    await child.waitForDispatch('overlap-match');
    sendGraphTransaction(client, 'overlap-conflict', 'overlap-client', 1, {
      kind: 'upsertConcept',
      concept: { id: 'a', title: 'Changed', topic: 'math' },
    });
    expect(payloadOf(await transactionResponseFor(client, 'overlap-conflict'))).toMatchObject({
      status: 'rejected',
      syncId: null,
      error: { code: 'conflict', domainCode: 'sync.transaction_conflict' },
    });
    expect(client.hasMessage((message) => payloadOf(message).requestId === 'overlap-match')).toBe(
      false,
    );

    await child.releaseBarrier();
    expect(payloadOf(await transactionResponseFor(client, 'overlap-first'))).toMatchObject({
      status: 'accepted',
      syncId: 1,
      error: null,
    });
    expect(payloadOf(await transactionResponseFor(client, 'overlap-match'))).toMatchObject({
      status: 'accepted',
      syncId: 1,
      error: null,
    });
    const records = await readLearningJournalRecords(dataDir);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      seq: 1,
      outcome: 'accepted',
      syncId: 1,
      maxSyncId: 1,
      receipt: { clientId: 'overlap-client', transactionId: 1 },
    });

    sendGraphTransaction(client, 'overlap-conflict-after', 'overlap-client', 1, {
      kind: 'upsertConcept',
      concept: { id: 'a', title: 'Other', topic: 'math' },
    });
    expect(payloadOf(await transactionResponseFor(client, 'overlap-conflict-after'))).toMatchObject(
      {
        status: 'rejected',
        syncId: null,
        error: { code: 'conflict', domainCode: 'sync.transaction_conflict' },
      },
    );
    expect(await readLearningJournalRecords(dataDir)).toHaveLength(1);
  });

  test('repeated route disconnect cleans graph and plan subscriptions on the live daemon', async () => {
    const dataDir = await makeDataDir();
    const child = await startRecoveryChild(dataDir);
    const cycles = 5;
    for (let cycle = 0; cycle < cycles; cycle += 1) {
      child.markPhase(`route disconnect cycle ${cycle}: connect`);
      const client = await connectClient(child.url);
      await authenticate(client);
      if (cycle === 0) {
        sendGraphTransaction(client, 'route-seed-1', 'route-seed-client', 1, {
          kind: 'upsertConcept',
          concept: { id: 'a', title: 'Concept A', topic: 'math' },
        });
        expect(payloadOf(await transactionResponseFor(client, 'route-seed-1'))).toMatchObject({
          status: 'accepted',
          syncId: 1,
          error: null,
        });
      }
      const graphSubscription = collectionSnapshotOf(
        await subscribeLearning(client, 'graph', `route-graph-${cycle}`),
      );
      const planSubscription = collectionSnapshotOf(
        await subscribeLearning(client, 'plan', `route-plan-${cycle}`),
      );
      expect(graphSubscription.headSyncId).toBe(1);
      expect(graphSubscription.items.map((item) => item.value.id)).toEqual(['a']);
      expect(planSubscription.headSyncId).toBe(1);
      expect(planSubscription.items.map((item) => item.value.conceptId)).toEqual(['a']);
      expect(await child.diagnostics()).toMatchObject({ owners: 2, journalSeq: 1, concepts: 1 });

      child.markPhase(`route disconnect cycle ${cycle}: terminate connection`);
      client.ws.terminate();
      await client.waitClosed();
      const detached = await child.waitForDetached(
        `detached after route disconnect cycle ${cycle}`,
      );
      expect(detached.owners).toBe(0);
      expect(await child.diagnostics()).toMatchObject({
        owners: 0,
        journalSeq: 1,
        concepts: 1,
      });
    }
  });
});

describe('runtime LLM provider secret resolution', () => {
  test('resolves stored provider secrets for built-in status probes and catalog refresh', async () => {
    const secret = 'runtime-provider-secret-value';
    const expectedAuthorization = `Bearer ${secret}`;
    const authorizations: Array<string | undefined> = [];
    const server = createServer((request, response) => {
      authorizations.push(request.headers.authorization);
      if (request.headers.authorization !== expectedAuthorization) {
        response.writeHead(401, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'authentication required' }));
        return;
      }
      if (request.method === 'GET' && request.url?.endsWith('/models')) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ data: [{ id: 'secret-model', name: 'Secret Model' }] }));
        return;
      }
      response.writeHead(404);
      response.end();
    });
    const listening = deferred<void>();
    server.once('error', (error) => listening.reject(error));
    server.listen(0, '127.0.0.1', () => listening.resolve(undefined));
    await listening.promise;
    const address = server.address();
    if (typeof address !== 'object' || address === null) {
      throw new Error('Auth test provider server did not bind a port');
    }
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;
    try {
      const { url } = await startRuntime();
      const client = await connectClient(url);
      await authenticate(client);
      const sendSettings = (requestId: string, action: string, args: unknown) =>
        sendLlmSettings(client, requestId, action, args);
      const configured = await sendSettings('provider-auth-config', 'setProviderConfig', {
        config: {
          id: 'auth-provider',
          type: 'openai-compatible',
          label: 'Auth Provider',
          enabled: true,
          settings: { baseUrl, model: 'secret-model' },
          tools: { enabled: false, disabledTools: [] },
        },
      });
      expect(configured.error).toBeNull();
      const secretSaved = await sendSettings('provider-auth-secret', 'setSecret', {
        target: 'provider',
        id: 'auth-provider',
        key: 'apiKey',
        value: secret,
      });
      expect(secretSaved.error).toBeNull();
      const refreshed = await sendSettings('provider-auth-refresh', 'refreshCatalog', {
        configId: 'auth-provider',
      });
      expect(refreshed.error).toBeNull();
      expect(refreshed).toMatchObject({
        result: {
          snapshot: {
            status: { state: 'ready' },
            catalog: { models: [{ id: 'secret-model' }] },
          },
        },
      });
      expect(JSON.stringify(refreshed)).not.toContain(secret);
      expect(authorizations).toContain(expectedAuthorization);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });
});
