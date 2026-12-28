/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import {
  RUNTIME_ERROR_TYPE,
  RUNTIME_HELLO_TYPE,
  RUNTIME_PROTOCOL_VERSION,
  RUNTIME_REQUEST_ID_MAX_LENGTH,
  RUNTIME_UNSUBSCRIBE_TYPE,
  RUNTIME_WELCOME_TYPE,
} from '@ophinion/protocol/runtime/descriptor';
import type { SyncErrorEnvelope, SyncUpdatePayload } from '@ophinion/protocol/sync/descriptor';
import { SyncRpcError, type SyncSubscription } from '../sync/host.js';
import { createManualScheduler, type ManualScheduler } from '../sync/test-utils/fake-host.js';
import {
  WebSocketSyncHost,
  type WebSocketConstructor,
  type WebSocketLike,
  type WebSocketSyncHostOptions,
} from './index.js';

const WS_SCHEME = 'ws';
const DEFAULT_URL = `${WS_SCHEME}://127.0.0.1/runtime`;
const RETIRED_V2_PROTOCOL_VERSION = 2;

const flush = async (turns = 10): Promise<void> => {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
};

class FakeWebSocket implements WebSocketLike {
  readonly url: string;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  readonly sent: string[] = [];
  readonly closeCalls: Array<{ code: number | undefined; reason: string | undefined }> = [];
  closed = false;
  sendError: Error | null = null;

  constructor(url: string) {
    this.url = url;
  }

  send(data: string): void {
    if (this.sendError) throw this.sendError;
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closed = true;
    this.closeCalls.push({ code, reason });
  }

  open(): void {
    this.onopen?.({ type: 'open' });
  }

  message(data: unknown): void {
    this.onmessage?.({ data });
  }

  emit(frame: unknown): void {
    this.message(JSON.stringify(frame));
  }

  error(event: unknown = new Error('socket failure')): void {
    this.onerror?.(event);
  }

  serverClose(event: unknown = { type: 'close' }): void {
    this.onclose?.(event);
  }

  jsonSent(): Record<string, unknown>[] {
    return this.sent.map((frame) => parseFrame(frame));
  }

  lastJson(): Record<string, unknown> {
    const frames = this.jsonSent();
    const last = frames.at(-1);
    if (!last) throw new Error('No frame sent');
    return last;
  }
}

function parseFrame(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text);
  if (typeof value !== 'object' || value === null) {
    throw new Error('Frame is not a JSON object');
  }
  return value as Record<string, unknown>;
}

type HarnessOptions = Partial<Omit<WebSocketSyncHostOptions, 'scheduler'>> & {
  scheduler?: ManualScheduler;
};

interface Harness {
  host: WebSocketSyncHost;
  sockets: FakeWebSocket[];
  scheduler: ManualScheduler;
  errors: Array<{ error: unknown; context: string }>;
}

function createHarness(overrides: HarnessOptions = {}): Harness {
  const { scheduler: providedScheduler, ...hostOptions } = overrides;
  const scheduler = providedScheduler ?? createManualScheduler();
  const sockets: FakeWebSocket[] = [];
  const errors: Array<{ error: unknown; context: string }> = [];
  const onError =
    hostOptions.onError ??
    ((error: unknown, context: string) => {
      errors.push({ error, context });
    });
  const host = new WebSocketSyncHost({
    url: DEFAULT_URL,
    token: 'secret-token',
    clientId: 'client-test',
    requestTimeoutMs: 100,
    ...hostOptions,
    scheduler,
    webSocketFactory: (url) => {
      const socket = new FakeWebSocket(url);
      sockets.push(socket);
      return socket;
    },
    onError,
  });
  return { host, sockets, scheduler, errors };
}

function helloRequestId(socket: FakeWebSocket): string {
  const hello = socket.lastJson();
  if (typeof hello.requestId !== 'string') throw new Error('hello requestId missing');
  return hello.requestId;
}

function openAndWelcome(
  harness: Harness,
  connectionId = 'conn-1',
): { socket: FakeWebSocket; hello: Record<string, unknown> } {
  const socket = harness.sockets.at(-1);
  if (!socket) throw new Error('No socket created');
  socket.open();
  const hello = socket.lastJson();
  const requestId = hello.requestId;
  if (typeof requestId !== 'string') throw new Error('hello requestId missing');
  socket.emit({
    type: RUNTIME_WELCOME_TYPE,
    payload: {
      requestId,
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
      serverVersion: '0.1.0',
      connectionId,
    },
  });
  return { socket, hello };
}

interface TestFrame {
  requestId?: string;
  subscriptionId?: string;
  snapshot?: { value: string };
  error?: SyncErrorEnvelope | null;
}

function observeTest(host: WebSocketSyncHost): SyncSubscription<TestFrame> {
  return host.observe<TestFrame>(async (accept) => {
    const payload = await host.request(
      { type: 'test.sync.request', args: { list: 'l' }, subscribe: {} },
      'test.sync.response',
    );
    const frame = payload as unknown as TestFrame;
    if (!frame.subscriptionId) throw new Error('subscriptionId missing');
    accept(frame);
    return frame;
  });
}

function lastRequestId(socket: FakeWebSocket): string {
  const frame = socket.lastJson();
  if (typeof frame.requestId !== 'string') throw new Error('requestId missing');
  return frame.requestId;
}

async function acceptObserve(
  socket: FakeWebSocket,
  subscriptionId = 'sub-1',
  value = 'one',
): Promise<TestFrame> {
  const payload: TestFrame = {
    requestId: lastRequestId(socket),
    subscriptionId,
    snapshot: { value },
    error: null,
  };
  socket.emit({ type: 'test.sync.response', payload });
  await flush();
  return payload;
}

describe('WebSocketSyncHost', () => {
  test('handshake: sends flat runtime.hello and connects only after runtime.welcome', () => {
    const statuses: string[] = [];
    const { host, sockets } = createHarness({
      onStatusChange: (status) => statuses.push(status),
    });
    expect(host.status).toBe('connecting');
    expect(sockets).toHaveLength(1);
    const socket = sockets[0]!;
    expect(socket.url).toBe(DEFAULT_URL);
    expect(socket.sent).toHaveLength(0);
    socket.open();
    const hello = socket.lastJson();
    expect(hello).toMatchObject({
      type: RUNTIME_HELLO_TYPE,
      clientId: 'client-test',
      token: 'secret-token',
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
    });
    expect(typeof hello.requestId).toBe('string');
    expect(host.status).toBe('connecting');
    expect(statuses).toEqual(['connecting']);
    socket.emit({
      type: RUNTIME_WELCOME_TYPE,
      payload: {
        requestId: hello.requestId,
        protocolVersion: RUNTIME_PROTOCOL_VERSION,
        serverVersion: '0.1.0',
        connectionId: 'conn-1',
      },
    });
    expect(host.status).toBe('connected');
    expect(statuses).toEqual(['connecting', 'connected']);
    host.connect();
    expect(sockets).toHaveLength(1);
    host.dispose();
  });

  test('welcome exposes a stable optional daemonId and ignores malformed values safely', () => {
    const first = createHarness();
    const firstSocket = first.sockets[0]!;
    firstSocket.open();
    const firstHello = firstSocket.lastJson();
    expect(first.host.daemonId).toBeNull();
    firstSocket.emit({
      type: RUNTIME_WELCOME_TYPE,
      payload: {
        requestId: firstHello.requestId,
        protocolVersion: RUNTIME_PROTOCOL_VERSION,
        serverVersion: '0.1.0',
        connectionId: 'conn-1',
        daemonId: 'daemon-identity-1234567890',
      },
    });
    expect(first.host.status).toBe('connected');
    expect(first.host.daemonId).toBe('daemon-identity-1234567890');
    firstSocket.serverClose();
    expect(first.host.status).toBe('reconnecting');
    expect(first.host.daemonId).toBeNull();
    first.host.dispose();
    expect(first.host.daemonId).toBeNull();

    const missing = createHarness();
    openAndWelcome(missing);
    expect(missing.host.daemonId).toBeNull();
    missing.host.dispose();

    const malformed = createHarness();
    const malformedSocket = malformed.sockets[0]!;
    malformedSocket.open();
    const hello = malformedSocket.lastJson();
    malformedSocket.emit({
      type: RUNTIME_WELCOME_TYPE,
      payload: {
        requestId: hello.requestId,
        protocolVersion: RUNTIME_PROTOCOL_VERSION,
        serverVersion: '0.1.0',
        connectionId: 'conn-1',
        daemonId: '   ',
      },
    });
    expect(malformed.host.status).toBe('connected');
    expect(malformed.host.daemonId).toBeNull();
    malformed.host.dispose();
  });

  test('handshake protocol version mismatch reports unsupported, closes and stops reconnect', () => {
    const { host, sockets, errors, scheduler } = createHarness();
    const socket = sockets[0]!;
    socket.open();
    const hello = socket.lastJson();
    socket.emit({
      type: RUNTIME_WELCOME_TYPE,
      payload: {
        requestId: hello.requestId,
        protocolVersion: RUNTIME_PROTOCOL_VERSION + 1,
        serverVersion: '0.1.0',
        connectionId: 'conn-1',
      },
    });
    expect(host.status).toBe('closed');
    expect(socket.closed).toBe(true);
    expect(scheduler.pending).toBe(0);
    expect(errors).toHaveLength(1);
    const error = errors[0]!.error;
    expect(error).toBeInstanceOf(SyncRpcError);
    expect((error as SyncRpcError).envelope).toMatchObject({
      code: 'unsupported',
      retryable: false,
      domainCode: 'protocol_version',
    });
    host.connect();
    expect(host.status).toBe('connecting');
    expect(sockets).toHaveLength(2);
    host.dispose();
  });

  test('handshake refuses a retired v2 welcome and stops reconnect', () => {
    const { host, sockets, errors, scheduler } = createHarness();
    const socket = sockets[0]!;
    socket.open();
    const hello = socket.lastJson();
    socket.emit({
      type: RUNTIME_WELCOME_TYPE,
      payload: {
        requestId: hello.requestId,
        protocolVersion: RETIRED_V2_PROTOCOL_VERSION,
        serverVersion: '0.1.0',
        connectionId: 'conn-v2',
      },
    });
    expect(host.status).toBe('closed');
    expect(socket.closed).toBe(true);
    expect(scheduler.pending).toBe(0);
    expect(errors).toHaveLength(1);
    const error = errors[0]!.error;
    expect(error).toBeInstanceOf(SyncRpcError);
    expect((error as SyncRpcError).envelope).toMatchObject({
      code: 'unsupported',
      retryable: false,
      domainCode: 'protocol_version',
    });
    expect(scheduler.runAll()).toBe(0);
    host.dispose();
  });

  test('handshake refuses an older v2 daemon protocol error without reconnecting', () => {
    const { host, sockets, errors, scheduler } = createHarness();
    const socket = sockets[0]!;
    socket.open();
    const requestId = helloRequestId(socket);
    socket.emit({
      type: RUNTIME_ERROR_TYPE,
      payload: {
        requestId,
        error: {
          code: 'unsupported',
          message: 'Unsupported runtime protocol version',
          retryable: false,
          domainCode: 'protocol_version',
        },
      },
    });
    expect(host.status).toBe('closed');
    expect(socket.closed).toBe(true);
    expect(scheduler.pending).toBe(0);
    expect(errors).toHaveLength(1);
    const error = errors[0]!.error;
    expect(error).toBeInstanceOf(SyncRpcError);
    expect((error as SyncRpcError).envelope).toMatchObject({
      code: 'unsupported',
      retryable: false,
      domainCode: 'protocol_version',
    });
    expect(scheduler.runAll()).toBe(0);
    host.dispose();
  });

  test('non-retryable unauthorized handshake stops until explicit connect', () => {
    const { host, sockets, errors, scheduler } = createHarness();
    const socket = sockets[0]!;
    socket.open();
    const requestId = helloRequestId(socket);
    socket.emit({
      type: RUNTIME_ERROR_TYPE,
      payload: {
        requestId,
        error: { code: 'unauthorized', message: 'bad token', retryable: false },
      },
    });
    expect(host.status).toBe('closed');
    expect(socket.closed).toBe(true);
    expect(scheduler.pending).toBe(0);
    expect(errors).toHaveLength(1);
    const error = errors[0]!.error;
    expect(error).toBeInstanceOf(SyncRpcError);
    expect((error as SyncRpcError).envelope.code).toBe('unauthorized');
    expect(scheduler.runAll()).toBe(0);
    expect(sockets).toHaveLength(1);
    host.connect();
    expect(host.status).toBe('connecting');
    expect(sockets).toHaveLength(2);
    host.dispose();
  });

  test('retryable handshake failure reports and reconnects with backoff', () => {
    const { host, sockets, errors, scheduler } = createHarness({
      backoff: { initialMs: 10, maxMs: 40, factor: 2 },
    });
    const socket = sockets[0]!;
    socket.open();
    const requestId = helloRequestId(socket);
    socket.emit({
      type: RUNTIME_ERROR_TYPE,
      payload: {
        requestId,
        error: { code: 'unavailable', message: 'busy', retryable: true },
      },
    });
    expect(host.status).toBe('reconnecting');
    expect(socket.closed).toBe(true);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.error).toBeInstanceOf(SyncRpcError);
    expect(scheduler.pending).toBe(1);
    expect(scheduler.lastDelay).toBe(10);
    scheduler.runNext();
    expect(sockets).toHaveLength(2);
    expect(host.status).toBe('reconnecting');
    sockets[1]!.open();
    expect(sockets[1]!.lastJson()).toMatchObject({ type: RUNTIME_HELLO_TYPE });
    host.dispose();
  });

  test('request correlation, type mismatch, raw payload resolution and runtime.error rejection', async () => {
    const harness = createHarness();
    const { socket } = openAndWelcome(harness);
    const { host, scheduler } = harness;

    const promise = host.request(
      { type: 'test.sync.request', args: { list: 'l' } },
      'test.sync.response',
      { requestId: 'r1', timeout: 50 },
    );
    const frame = socket.lastJson();
    expect(frame).toMatchObject({
      type: 'test.sync.request',
      requestId: 'r1',
      args: { list: 'l' },
    });
    expect('payload' in frame).toBe(false);

    let settled = false;
    void promise.then(() => {
      settled = true;
    });
    await flush();
    socket.emit({
      type: 'other.sync.response',
      payload: { requestId: 'r1', snapshot: { bad: true }, error: null },
    });
    await flush();
    expect(settled).toBe(false);

    const raw = {
      requestId: 'r1',
      sync: { mode: 'snapshot', epoch: 'e1', headSyncId: 1 },
      snapshot: { items: [], meta: null },
      error: { code: 'rejected', message: 'business error', retryable: false },
    };
    socket.emit({ type: 'test.sync.response', payload: raw });
    await expect(promise).resolves.toEqual(raw);

    const pending = host.request({ type: 'test.sync.request', args: {} }, 'test.sync.response', {
      requestId: 'r2',
    });
    socket.emit({
      type: RUNTIME_ERROR_TYPE,
      payload: {
        requestId: 'r2',
        error: { code: 'not_found', message: 'missing', retryable: false },
      },
    });
    await expect(pending).rejects.toMatchObject({
      name: 'SyncRpcError',
      envelope: { code: 'not_found', message: 'missing', retryable: false },
    });

    const messageId = host.request(
      { type: 'test.sync.request', args: {}, requestId: 'msg-id' },
      'test.sync.response',
      { requestId: 'opt-id' },
    );
    expect(socket.lastJson().requestId).toBe('msg-id');
    socket.emit({
      type: 'test.sync.response',
      payload: { requestId: 'msg-id', error: null },
    });
    await messageId;

    const optionId = host.request({ type: 'test.sync.request', args: {} }, 'test.sync.response', {
      requestId: 'opt-only',
    });
    expect(socket.lastJson().requestId).toBe('opt-only');
    socket.emit({
      type: 'test.sync.response',
      payload: { requestId: 'opt-only', error: null },
    });
    await optionId;

    const generated = host.request({ type: 'test.sync.request', args: {} }, 'test.sync.response');
    const generatedId = socket.lastJson().requestId;
    expect(typeof generatedId).toBe('string');
    socket.emit({
      type: 'test.sync.response',
      payload: { requestId: generatedId, error: null },
    });
    await generated;

    socket.emit({
      type: 'test.sync.response',
      payload: { requestId: 'r1', error: null },
    });
    expect(scheduler.pending).toBe(0);
    host.dispose();
  });

  test('unavailable when disconnected, timeout, late response, invalid serialization and pending cap', async () => {
    const harness = createHarness({ maxPendingRequests: 2, requestTimeoutMs: 30 });
    const { host, sockets, scheduler } = harness;
    await expect(
      host.request({ type: 'test.sync.request', args: {} }, 'test.sync.response'),
    ).rejects.toMatchObject({ envelope: { code: 'unavailable', retryable: true } });
    expect(sockets[0]!.sent).toHaveLength(0);

    const { socket } = openAndWelcome(harness);
    const circular: Record<string, unknown> = { type: 'test.sync.request' };
    circular.self = circular;
    await expect(
      host.request(circular, 'test.sync.response', { requestId: 'circular' }),
    ).rejects.toMatchObject({ envelope: { code: 'invalid_request', retryable: false } });

    const first = host.request({ type: 'test.sync.request', args: {} }, 'test.sync.response', {
      requestId: 'a',
      timeout: 20,
    });
    const firstResult = first.catch((error: unknown) => error);
    const second = host.request({ type: 'test.sync.request', args: {} }, 'test.sync.response', {
      requestId: 'b',
      timeout: 20,
    });

    await expect(
      host.request({ type: 'test.sync.request', args: {} }, 'test.sync.response', {
        requestId: 'c',
      }),
    ).rejects.toMatchObject({ envelope: { code: 'unavailable', retryable: true } });
    await expect(
      host.request({ type: 'test.sync.request', args: {} }, 'test.sync.response', {
        requestId: 'a',
      }),
    ).rejects.toMatchObject({ envelope: { code: 'conflict', retryable: false } });

    expect(scheduler.pending).toBe(2);
    scheduler.runNext();
    await expect(firstResult).resolves.toMatchObject({
      name: 'SyncRpcError',
      envelope: { code: 'timeout', retryable: true },
    });

    socket.emit({
      type: 'test.sync.response',
      payload: { requestId: 'a', error: null },
    });
    socket.emit({
      type: 'test.sync.response',
      payload: { requestId: 'b', error: null },
    });
    await expect(second).resolves.toEqual({ requestId: 'b', error: null });
    expect(scheduler.pending).toBe(0);

    const third = host.request({ type: 'test.sync.request', args: {} }, 'test.sync.response', {
      requestId: 'c',
    });
    socket.emit({
      type: 'test.sync.response',
      payload: { requestId: 'c', error: null },
    });
    await expect(third).resolves.toEqual({ requestId: 'c', error: null });
    host.dispose();
  });

  test('observe defers request, routes snapshots and updates, validates accept and unsubscribes', async () => {
    const harness = createHarness();
    const { socket } = openAndWelcome(harness);
    const { host, scheduler } = harness;
    const sub = observeTest(host);
    expect(sub.subscriptionId).toBeNull();
    expect(socket.jsonSent()).toHaveLength(1);

    const snapshotsA: TestFrame[] = [];
    const updatesA: SyncUpdatePayload<unknown>[] = [];
    const unobserveA = sub.subscribe({
      snapshot: (payload) => snapshotsA.push(payload),
      update: (frame) => updatesA.push(frame),
    });
    expect(socket.lastJson()).toMatchObject({
      type: 'test.sync.request',
      subscribe: {},
    });
    expect(sub.subscriptionId).toBeNull();
    const accepted = await acceptObserve(socket);
    expect(sub.subscriptionId).toBe('sub-1');
    expect(snapshotsA).toEqual([accepted]);

    const update = {
      subscriptionId: 'sub-1',
      epoch: 'e1',
      prevSyncId: 1,
      syncId: 2,
      event: { value: 'two' },
    };
    socket.emit({ type: 'test.sync.update', payload: update });
    expect(updatesA).toEqual([update]);
    socket.emit({
      type: 'test.sync.update',
      payload: { ...update, subscriptionId: 'other' },
    });
    expect(updatesA).toHaveLength(1);

    const snapshotsB: TestFrame[] = [];
    const updatesB: SyncUpdatePayload<unknown>[] = [];
    const unobserveB = sub.subscribe({
      snapshot: (payload) => snapshotsB.push(payload),
      update: (frame) => updatesB.push(frame),
    });
    expect(snapshotsB).toEqual([accepted]);
    unobserveA();
    socket.emit({ type: 'test.sync.update', payload: update });
    expect(updatesA).toHaveLength(1);
    expect(updatesB).toEqual([update]);
    unobserveB();

    sub.release();
    expect(sub.subscriptionId).toBeNull();
    expect(socket.lastJson()).toMatchObject({
      type: RUNTIME_UNSUBSCRIBE_TYPE,
      subscriptionId: 'sub-1',
    });
    const sentAfterRelease = socket.sent.length;
    sub.release();
    expect(socket.sent).toHaveLength(sentAfterRelease);
    socket.emit({ type: 'test.sync.update', payload: update });
    expect(updatesB).toHaveLength(1);

    const badSub = host.observe<TestFrame>(async (accept) => {
      const bad: TestFrame = { snapshot: { value: 'bad' }, error: null };
      accept(bad);
      return bad;
    });
    const badErrors: unknown[] = [];
    badSub.subscribe({
      snapshot: () => {
        throw new Error('invalid response must not be accepted');
      },
      update: () => {},
      error: (error) => badErrors.push(error),
    });
    await flush();
    expect(badErrors).toHaveLength(1);
    expect(String(badErrors[0])).toContain('subscriptionId');
    expect(badSub.subscriptionId).toBeNull();
    const sentBeforeBadRelease = socket.sent.length;
    badSub.release();
    expect(socket.sent).toHaveLength(sentBeforeBadRelease);

    const errorSub = host.observe<TestFrame>(async (accept) => {
      const bad: TestFrame = {
        subscriptionId: 'bad-sub',
        error: { code: 'rejected', message: 'nope', retryable: false },
      };
      accept(bad);
      return bad;
    });
    const errorCallbacks: unknown[] = [];
    errorSub.subscribe({
      snapshot: () => {},
      update: () => {},
      error: (error) => errorCallbacks.push(error),
    });
    await flush();
    expect(errorCallbacks[0]).toBeInstanceOf(SyncRpcError);
    expect(errorSub.subscriptionId).toBeNull();
    const sentBeforeErrorRelease = socket.sent.length;
    errorSub.release();
    expect(socket.sent).toHaveLength(sentBeforeErrorRelease);
    expect(scheduler.pending).toBe(0);
    host.dispose();
  });

  test('release never throws and reports unsubscribe send failures', async () => {
    const harness = createHarness();
    const { socket } = openAndWelcome(harness);
    const { host, errors } = harness;
    const sub = observeTest(host);
    const updates: SyncUpdatePayload<unknown>[] = [];
    sub.subscribe({ snapshot: () => {}, update: (frame) => updates.push(frame) });
    await acceptObserve(socket);
    const sendError = new Error('send failed');
    socket.sendError = sendError;
    expect(() => sub.release()).not.toThrow();
    expect(sub.subscriptionId).toBeNull();
    expect(
      errors.some((entry) => entry.error === sendError && entry.context === 'unsubscribe'),
    ).toBe(true);
    host.dispose();
  });

  test('connection loss rejects pending, notifies observers, clears subscriptions and reconnects', async () => {
    const harness = createHarness({
      backoff: { initialMs: 100, maxMs: 400, factor: 2 },
    });
    const { socket } = openAndWelcome(harness);
    const { host, sockets, scheduler } = harness;
    const sub = observeTest(host);
    const observerErrors: unknown[] = [];
    sub.subscribe({
      snapshot: () => {},
      update: () => {},
      error: (error) => observerErrors.push(error),
    });
    await acceptObserve(socket);
    expect(sub.subscriptionId).toBe('sub-1');

    const pending = host.request({ type: 'test.sync.request', args: {} }, 'test.sync.response', {
      requestId: 'p1',
      timeout: 1000,
    });
    const pendingResult = pending.catch((error: unknown) => error);
    socket.error(new Error('broken'));
    socket.serverClose();

    await expect(pendingResult).resolves.toMatchObject({
      name: 'SyncRpcError',
      envelope: { code: 'unavailable', retryable: true },
    });
    expect(host.status).toBe('reconnecting');
    expect(observerErrors).toHaveLength(1);
    expect(observerErrors[0]).toBeInstanceOf(SyncRpcError);
    expect((observerErrors[0] as SyncRpcError).envelope).toMatchObject({
      code: 'unavailable',
      retryable: true,
    });
    expect(sub.subscriptionId).toBeNull();
    const sentAfterLoss = socket.sent.length;
    expect(() => sub.release()).not.toThrow();
    expect(socket.sent).toHaveLength(sentAfterLoss);

    await expect(
      host.request({ type: 'test.sync.request', args: {} }, 'test.sync.response'),
    ).rejects.toMatchObject({ envelope: { code: 'unavailable', retryable: true } });
    expect(scheduler.pending).toBe(1);
    expect(scheduler.lastDelay).toBe(100);
    expect(sockets).toHaveLength(1);
    expect(socket.closed).toBe(true);
    socket.emit({
      type: 'test.sync.response',
      payload: { requestId: 'p1', error: null },
    });

    scheduler.runNext();
    expect(sockets).toHaveLength(2);
    expect(host.status).toBe('reconnecting');
    const socket2 = sockets[1]!;
    socket2.open();
    const hello2 = socket2.lastJson();
    expect(hello2).toMatchObject({ type: RUNTIME_HELLO_TYPE, token: 'secret-token' });
    socket2.emit({
      type: RUNTIME_WELCOME_TYPE,
      payload: {
        requestId: hello2.requestId,
        protocolVersion: RUNTIME_PROTOCOL_VERSION,
        serverVersion: '0.1.0',
        connectionId: 'conn-2',
      },
    });
    expect(host.status).toBe('connected');
    expect(scheduler.pending).toBe(0);
    host.dispose();
  });

  test('reconnect backoff grows to its cap and resets after welcome', () => {
    const harness = createHarness({
      backoff: { initialMs: 100, maxMs: 400, factor: 2 },
    });
    const { host, sockets, scheduler } = harness;

    sockets[0]!.open();
    sockets[0]!.serverClose();
    const delays: number[] = [scheduler.lastDelay ?? -1];
    expect(scheduler.pending).toBe(1);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      scheduler.runNext();
      const socket = sockets.at(-1)!;
      expect(host.status).toBe('reconnecting');
      socket.open();
      socket.serverClose();
      delays.push(scheduler.lastDelay ?? -1);
    }
    expect(delays).toEqual([100, 200, 400, 400]);

    scheduler.runNext();
    const socket = sockets.at(-1)!;
    socket.open();
    const hello = socket.lastJson();
    socket.emit({
      type: RUNTIME_WELCOME_TYPE,
      payload: {
        requestId: hello.requestId,
        protocolVersion: RUNTIME_PROTOCOL_VERSION,
        serverVersion: '0.1.0',
        connectionId: 'conn-reset',
      },
    });
    expect(host.status).toBe('connected');
    socket.serverClose();
    expect(host.status).toBe('reconnecting');
    expect(scheduler.lastDelay).toBe(100);
    host.dispose();
    expect(scheduler.pending).toBe(0);
  });

  test('dispose clears timers, sockets, pending and subscriptions and emits closed once', async () => {
    const harness = createHarness();
    const { host, sockets, scheduler } = harness;
    const statuses: string[] = [];
    host.addStatusListener((status) => statuses.push(status));
    const { socket } = openAndWelcome(harness);
    expect(statuses).toEqual(['connected']);

    const sub = observeTest(host);
    const observerErrors: unknown[] = [];
    sub.subscribe({
      snapshot: () => {},
      update: () => {},
      error: (error) => observerErrors.push(error),
    });
    await acceptObserve(socket);
    const pending = host.request({ type: 'test.sync.request', args: {} }, 'test.sync.response', {
      requestId: 'pending',
    });
    const pendingResult = pending.catch((error: unknown) => error);
    expect(scheduler.pending).toBe(1);
    const sentBeforeDispose = socket.sent.length;

    host.dispose();
    expect(host.status).toBe('closed');
    expect(statuses).toEqual(['connected', 'closed']);
    expect(socket.closed).toBe(true);
    expect(socket.onopen).toBeNull();
    expect(socket.onmessage).toBeNull();
    expect(socket.onerror).toBeNull();
    expect(socket.onclose).toBeNull();
    const pendingError = await pendingResult;
    expect(pendingError).toBeInstanceOf(SyncRpcError);
    expect((pendingError as SyncRpcError).envelope).toMatchObject({
      code: 'unavailable',
      retryable: true,
    });
    expect(observerErrors).toHaveLength(0);
    expect(sub.subscriptionId).toBeNull();
    expect(scheduler.pending).toBe(0);
    expect(scheduler.cleared.length).toBeGreaterThan(0);
    expect(socket.sent).toHaveLength(sentBeforeDispose);

    host.dispose();
    expect(statuses).toEqual(['connected', 'closed']);
    host.connect();
    expect(sockets).toHaveLength(1);
    expect(() => sub.release()).not.toThrow();

    const lateSubscription = host.observe<TestFrame>(async () => {
      throw new Error('must not start');
    });
    expect(lateSubscription.subscriptionId).toBeNull();
    lateSubscription.subscribe({ snapshot: () => {}, update: () => {} });
    expect(socket.sent).toHaveLength(sentBeforeDispose);
  });

  test('throwing status listeners, observer callbacks and error reporters are isolated', async () => {
    const reported: Array<{ error: unknown; context: string }> = [];
    const harness = createHarness({
      onError: (error, context) => reported.push({ error, context }),
    });
    const { host } = harness;
    host.addStatusListener(() => {
      throw new Error('status listener failed');
    });
    const statuses: string[] = [];
    host.addStatusListener((status) => statuses.push(status));
    const { socket } = openAndWelcome(harness);
    expect(statuses).toEqual(['connected']);
    expect(reported.some((entry) => entry.context === 'status listener')).toBe(true);

    const sub = observeTest(host);
    const snapshots: TestFrame[] = [];
    const updates: SyncUpdatePayload<unknown>[] = [];
    sub.subscribe({
      snapshot: () => {
        throw new Error('snapshot failed');
      },
      update: () => {
        throw new Error('update failed');
      },
    });
    sub.subscribe({
      snapshot: (payload) => snapshots.push(payload),
      update: (frame) => updates.push(frame),
    });
    await acceptObserve(socket);
    expect(snapshots).toHaveLength(1);
    socket.emit({
      type: 'test.sync.update',
      payload: {
        subscriptionId: 'sub-1',
        epoch: 'e1',
        prevSyncId: 1,
        syncId: 2,
        event: {},
      },
    });
    expect(updates).toHaveLength(1);
    expect(
      reported.filter((entry) => entry.context === 'subscription observer').length,
    ).toBeGreaterThanOrEqual(2);
    host.dispose();

    const throwingHarness = createHarness({
      onError: () => {
        throw new Error('reporter failed');
      },
    });
    const malformedSocket = throwingHarness.sockets[0]!;
    expect(() => malformedSocket.message('{not json')).not.toThrow();
    expect(() => malformedSocket.message(123)).not.toThrow();
    expect(throwingHarness.errors).toHaveLength(0);
    throwingHarness.host.dispose();
  });

  test('supports injected WebSocket constructor and default clientId', () => {
    const sockets: FakeWebSocket[] = [];
    class ConstructorSocket extends FakeWebSocket {
      constructor(url: string) {
        super(url);
        sockets.push(this);
      }
    }
    const host = new WebSocketSyncHost({
      url: `${WS_SCHEME}://constructor/runtime`,
      token: 'token',
      webSocket: ConstructorSocket satisfies WebSocketConstructor,
    });
    expect(sockets).toHaveLength(1);
    expect(host.status).toBe('connecting');
    sockets[0]!.open();
    const hello = sockets[0]!.lastJson();
    expect(hello).toMatchObject({
      type: RUNTIME_HELLO_TYPE,
      token: 'token',
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
    });
    expect(typeof hello.clientId).toBe('string');
    expect(String(hello.clientId).length).toBeGreaterThan(0);
    host.dispose();
  });

  test('validates numeric options', () => {
    expect(
      () =>
        new WebSocketSyncHost({
          url: `${WS_SCHEME}://test`,
          token: 'token',
          requestTimeoutMs: -1,
        }),
    ).toThrow(RangeError);
    expect(
      () =>
        new WebSocketSyncHost({
          url: `${WS_SCHEME}://test`,
          token: 'token',
          maxPendingRequests: 0,
        }),
    ).toThrow(RangeError);
  });

  test('releases a subscription whose initial snapshot resolves after release', async () => {
    const harness = createHarness();
    const { socket } = openAndWelcome(harness);
    const sub = observeTest(harness.host);
    sub.subscribe({ snapshot: () => {}, update: () => {} });
    await flush();
    const requestId = lastRequestId(socket);
    const sentBeforeRelease = socket.sent.length;
    sub.release();
    socket.emit({
      type: 'test.sync.response',
      payload: {
        requestId,
        subscriptionId: 'late-sub',
        snapshot: { value: 'late' },
        error: null,
      },
    });
    await flush();
    const afterRelease = socket.jsonSent().slice(sentBeforeRelease);
    expect(afterRelease).toContainEqual(
      expect.objectContaining({
        type: RUNTIME_UNSUBSCRIBE_TYPE,
        subscriptionId: 'late-sub',
      }),
    );
    harness.host.dispose();
  });

  test('maps subscription error envelopes before requiring a subscription id', async () => {
    const harness = createHarness();
    const { host } = harness;
    const { socket } = openAndWelcome(harness);
    const errors: unknown[] = [];
    const expected = { code: 'unauthorized', message: 'denied', retryable: false } as const;
    const sub = host.observe<TestFrame>(async (accept) => {
      const payload = await host.request(
        { type: 'test.sync.request', args: { list: 'l' }, subscribe: {} },
        'test.sync.response',
      );
      accept(payload as unknown as TestFrame);
      return payload as unknown as TestFrame;
    });
    sub.subscribe({
      snapshot: () => {},
      update: () => {},
      error: (error) => errors.push(error),
    });
    await flush();
    const requestId = lastRequestId(socket);
    socket.emit({
      type: 'test.sync.response',
      payload: { requestId, error: expected },
    });
    await flush();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(SyncRpcError);
    expect((errors[0] as SyncRpcError).envelope).toMatchObject(expected);
    host.dispose();
  });

  test('rejects overlong request ids and empty response types before sending', async () => {
    const harness = createHarness();
    const { host } = harness;
    const { socket } = openAndWelcome(harness);
    const sent = socket.sent.length;
    await expect(
      host.request(
        {
          type: 'test.sync.request',
          requestId: 'x'.repeat(RUNTIME_REQUEST_ID_MAX_LENGTH + 1),
          args: {},
        },
        'test.sync.response',
      ),
    ).rejects.toMatchObject({ envelope: { code: 'invalid_request' } });
    await expect(host.request({ type: 'test.sync.request', args: {} }, '')).rejects.toMatchObject({
      envelope: { code: 'invalid_request' },
    });
    expect(socket.sent).toHaveLength(sent);
    host.dispose();
  });

  test('transport modules do not import MobX or React', () => {
    const files = ['web-socket-host.ts', 'index.ts'];
    for (const file of files) {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8');
      expect(source).not.toMatch(/\bfrom\s+['"](?:mobx|react|react-native)(?:\/|['"])/);
      expect(source).not.toMatch(/\bimport\s*\(\s*['"](?:mobx|react|react-native)/);
      expect(source).not.toMatch(/\brequire\s*\(\s*['"](?:mobx|react|react-native)/);
    }
  });
});
