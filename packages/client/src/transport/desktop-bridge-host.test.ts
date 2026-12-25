// New file (not derived from Paseo): WebSocketSyncHost tests over an explicit desktop bridge
// channel with no browser URL or HTTP origin.

import { describe, expect, test } from 'vitest';
import {
  RUNTIME_PROTOCOL_VERSION,
  RUNTIME_HELLO_TYPE,
  RUNTIME_UNSUBSCRIBE_TYPE,
  RUNTIME_WELCOME_TYPE,
} from '@ophinion/protocol/runtime/descriptor';
import type { SyncUpdatePayload } from '@ophinion/protocol/sync/descriptor';
import { createManualScheduler, type ManualScheduler } from '../sync/test-utils/fake-host.js';
import { WebSocketSyncHost, type WebSocketChannel, type WebSocketLike } from './index.js';

const flush = async (turns = 10): Promise<void> => {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
};

class FakeBridgeSocket implements WebSocketLike {
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  readonly sent: string[] = [];
  closed = false;
  sendError: Error | null = null;

  send(data: string): void {
    if (this.sendError) throw this.sendError;
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
  }

  open(): void {
    this.onopen?.({ type: 'open' });
  }

  emit(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  error(event: unknown = new Error('bridge failure')): void {
    this.onerror?.(event);
  }

  serverClose(event: unknown = { type: 'close' }): void {
    this.onclose?.(event);
  }

  jsonSent(): Record<string, unknown>[] {
    return this.sent.map((frame) => {
      const value: unknown = JSON.parse(frame);
      if (typeof value !== 'object' || value === null) throw new Error('Frame is not an object');
      return value as Record<string, unknown>;
    });
  }

  lastJson(): Record<string, unknown> {
    const last = this.jsonSent().at(-1);
    if (!last) throw new Error('No frame sent');
    return last;
  }
}

class FakeBridgeChannel implements WebSocketChannel {
  readonly sockets: FakeBridgeSocket[] = [];
  connects = 0;
  throwOnConnect: Error | null = null;

  connect(): WebSocketLike {
    this.connects += 1;
    if (this.throwOnConnect) throw this.throwOnConnect;
    const socket = new FakeBridgeSocket();
    this.sockets.push(socket);
    return socket;
  }

  get last(): FakeBridgeSocket {
    const socket = this.sockets.at(-1);
    if (!socket) throw new Error('No bridge socket opened');
    return socket;
  }
}

interface Harness {
  readonly host: WebSocketSyncHost;
  readonly channel: FakeBridgeChannel;
  readonly scheduler: ManualScheduler;
  readonly errors: Array<{ error: unknown; context: string }>;
  readonly statuses: string[];
}

function createHarness(
  options: {
    scheduler?: ManualScheduler;
    requestTimeoutMs?: number;
    maxPendingRequests?: number;
  } = {},
): Harness {
  const scheduler = options.scheduler ?? createManualScheduler();
  const channel = new FakeBridgeChannel();
  const errors: Array<{ error: unknown; context: string }> = [];
  const statuses: string[] = [];
  const host = new WebSocketSyncHost({
    desktopBridge: channel,
    token: 'bridge-secret-token',
    clientId: 'bridge-client',
    requestTimeoutMs: options.requestTimeoutMs ?? 100,
    maxPendingRequests: options.maxPendingRequests,
    scheduler,
    backoff: { initialMs: 10, maxMs: 40, factor: 2 },
    onError: (error, context) => errors.push({ error, context }),
    onStatusChange: (status) => statuses.push(status),
  });
  return { host, channel, scheduler, errors, statuses };
}

function openAndWelcome(harness: Harness, connectionId = 'bridge-conn-1'): FakeBridgeSocket {
  const socket = harness.channel.last;
  socket.open();
  const hello = socket.lastJson();
  expect(hello.type).toBe(RUNTIME_HELLO_TYPE);
  expect(hello.token).toBe('bridge-secret-token');
  expect(hello.protocolVersion).toBe(RUNTIME_PROTOCOL_VERSION);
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
  return socket;
}

interface TestFrame {
  requestId?: string;
  subscriptionId?: string;
  snapshot?: { value: string };
  error?: null;
}

describe('WebSocketSyncHost desktop bridge channel', () => {
  test('requires exactly one transport source', () => {
    expect(
      () =>
        new WebSocketSyncHost({
          token: 'token',
          webSocketFactory: () => new FakeBridgeSocket(),
        }),
    ).toThrow(TypeError);
    expect(
      () =>
        new WebSocketSyncHost({
          url: 'ws://127.0.0.1/runtime',
          desktopBridge: new FakeBridgeChannel(),
          token: 'token',
        }),
    ).toThrow(TypeError);
  });

  test('handshake, request correlation and subscriptions run over a bridge-provided socket', async () => {
    const harness = createHarness();
    const { host, channel } = harness;
    expect(host.status).toBe('connecting');
    expect(channel.connects).toBe(1);
    const socket = openAndWelcome(harness);
    await flush();
    expect(host.status).toBe('connected');
    expect(harness.statuses).toEqual(['connecting', 'connected']);

    const pending = host.request(
      { type: 'test.sync.request', args: { list: 'a' } },
      'test.sync.response',
    );
    await flush();
    const request = socket.lastJson();
    expect(request).toMatchObject({ type: 'test.sync.request', args: { list: 'a' } });
    const requestId = request.requestId;
    if (typeof requestId !== 'string') throw new Error('requestId missing');
    socket.emit({
      type: 'test.sync.response',
      payload: { requestId, snapshot: { value: 'one' }, error: null },
    });
    await expect(pending).resolves.toMatchObject({ snapshot: { value: 'one' } });

    const updates: SyncUpdatePayload<unknown>[] = [];
    const sub = host.observe<TestFrame>(async (accept) => {
      const payload = await host.request(
        { type: 'test.sync.request', args: { list: 'b' }, subscribe: {} },
        'test.sync.response',
      );
      const frame = payload as unknown as TestFrame;
      if (!frame.subscriptionId) throw new Error('subscriptionId missing');
      accept(frame);
      return frame;
    });
    sub.subscribe({ snapshot: () => {}, update: (frame) => updates.push(frame) });
    await flush();
    const subRequest = socket.lastJson();
    const subRequestId = subRequest.requestId;
    if (typeof subRequestId !== 'string') throw new Error('subscription requestId missing');
    const frame: TestFrame = {
      requestId: subRequestId,
      subscriptionId: 'sub-bridge',
      snapshot: { value: 'two' },
      error: null,
    };
    socket.emit({ type: 'test.sync.response', payload: frame });
    await flush();
    expect(sub.subscriptionId).toBe('sub-bridge');
    socket.emit({
      type: 'test.sync.update',
      payload: {
        subscriptionId: 'sub-bridge',
        epoch: 'e1',
        prevSyncId: 1,
        syncId: 2,
        event: { kind: 'update' },
      },
    });
    expect(updates).toHaveLength(1);
    sub.release();
    await flush();
    expect(socket.lastJson()).toMatchObject({
      type: RUNTIME_UNSUBSCRIBE_TYPE,
      subscriptionId: 'sub-bridge',
    });
    host.dispose();
  });

  test('rejects requests before the channel is ready instead of queueing them', async () => {
    const harness = createHarness();
    const { host, channel } = harness;
    expect(host.status).toBe('connecting');
    await expect(
      host.request({ type: 'test.sync.request', args: {} }, 'test.sync.response'),
    ).rejects.toMatchObject({ envelope: { code: 'unavailable', retryable: true } });

    const socket = channel.last;
    socket.open();
    expect(socket.sent).toHaveLength(1);
    await expect(
      host.request({ type: 'test.sync.request', args: {} }, 'test.sync.response'),
    ).rejects.toMatchObject({ envelope: { code: 'unavailable', retryable: true } });
    expect(socket.sent).toHaveLength(1);
    host.dispose();
  });

  test('preserves request timeouts and the pending request cap over the bridge', async () => {
    const harness = createHarness({ maxPendingRequests: 1, requestTimeoutMs: 50 });
    const { host, socket } = { host: harness.host, socket: openAndWelcome(harness) };
    await flush();

    const pending = host.request({ type: 'test.sync.request', args: {} }, 'test.sync.response');
    await expect(
      host.request({ type: 'test.sync.request', args: {} }, 'test.sync.response'),
    ).rejects.toMatchObject({
      envelope: {
        code: 'unavailable',
        retryable: true,
        message: 'Pending request limit of 1 reached',
      },
    });
    expect(harness.scheduler.pending).toBe(1);
    harness.scheduler.runNext();
    await expect(pending).rejects.toMatchObject({ envelope: { code: 'timeout', retryable: true } });
    expect(socket.sent).toHaveLength(2);
    host.dispose();
  });

  test('channel close rejects pending requests, clears timers and reports reconnecting', async () => {
    const harness = createHarness();
    const { host, socket } = { host: harness.host, socket: openAndWelcome(harness) };
    await flush();

    const pending = host.request({ type: 'test.sync.request', args: {} }, 'test.sync.response');
    const observerErrors: unknown[] = [];
    const sub = host.observe<TestFrame>(async (accept) => {
      const payload = await host.request(
        { type: 'test.sync.request', args: {}, subscribe: {} },
        'test.sync.response',
      );
      const frame = payload as TestFrame;
      if (frame.subscriptionId) accept(frame);
      return frame;
    });
    sub.subscribe({
      snapshot: () => {},
      update: () => {},
      error: (error) => observerErrors.push(error),
    });
    await flush();
    const requestId = socket.lastJson().requestId;
    if (typeof requestId !== 'string') throw new Error('requestId missing');
    socket.emit({
      type: 'test.sync.response',
      payload: {
        requestId: socket.jsonSent().find((frame) => frame.subscribe !== undefined)?.requestId,
        subscriptionId: 'sub-1',
        snapshot: { value: 'one' },
        error: null,
      },
    });
    await flush();

    const timersBefore = harness.scheduler.pending;
    expect(timersBefore).toBeGreaterThan(0);
    socket.serverClose();
    await expect(pending).rejects.toMatchObject({
      envelope: { code: 'unavailable', retryable: true },
    });
    expect(observerErrors).toHaveLength(1);
    expect(host.status).toBe('reconnecting');
    // Pending request timers are released; only the reconnect timer remains.
    expect(harness.scheduler.pending).toBe(1);
    expect(sub.subscriptionId).toBeNull();
    host.dispose();
  });

  test('caps reconnect backoff when channel open failures repeat', async () => {
    const harness = createHarness();
    const { host, channel, scheduler } = harness;
    const first = channel.last;
    first.serverClose();
    await flush();
    expect(scheduler.lastDelay).toBe(10);

    channel.throwOnConnect = new Error('bridge unavailable');
    scheduler.runNext();
    expect(channel.connects).toBe(2);
    expect(scheduler.lastDelay).toBe(20);
    scheduler.runNext();
    expect(channel.connects).toBe(3);
    expect(scheduler.lastDelay).toBe(40);
    scheduler.runNext();
    expect(channel.connects).toBe(4);
    expect(scheduler.lastDelay).toBe(40);
    expect(harness.errors.filter((entry) => entry.context === 'socket open')).toHaveLength(3);
    host.dispose();
    expect(scheduler.pending).toBe(0);
  });

  test('reconnects through the channel with capped backoff and re-authenticates', async () => {
    const harness = createHarness();
    const { host, channel } = harness;
    const first = openAndWelcome(harness, 'bridge-conn-1');
    await flush();
    expect(host.status).toBe('connected');
    const firstHello = first.lastJson();

    first.serverClose();
    await flush();
    expect(host.status).toBe('reconnecting');
    expect(channel.connects).toBe(1);
    expect(harness.scheduler.lastDelay).toBe(10);

    harness.scheduler.runNext();
    expect(channel.connects).toBe(2);
    const second = channel.last;
    second.open();
    const secondHello = second.lastJson();
    expect(secondHello.type).toBe(RUNTIME_HELLO_TYPE);
    expect(secondHello.token).toBe(firstHello.token);
    expect(secondHello.protocolVersion).toBe(RUNTIME_PROTOCOL_VERSION);
    expect(secondHello.requestId).not.toBe(firstHello.requestId);
    expect(host.status).toBe('reconnecting');

    const requestId = secondHello.requestId;
    if (typeof requestId !== 'string') throw new Error('hello requestId missing');
    second.emit({
      type: RUNTIME_WELCOME_TYPE,
      payload: {
        requestId,
        protocolVersion: RUNTIME_PROTOCOL_VERSION,
        serverVersion: '0.1.0',
        connectionId: 'bridge-conn-2',
      },
    });
    await flush();
    expect(host.status).toBe('connected');

    const pending = host.request({ type: 'test.sync.request', args: {} }, 'test.sync.response');
    await flush();
    const request = second.lastJson();
    if (typeof request.requestId !== 'string') throw new Error('requestId missing');
    second.emit({
      type: 'test.sync.response',
      payload: {
        requestId: request.requestId,
        snapshot: { value: 'after-reconnect' },
        error: null,
      },
    });
    await expect(pending).resolves.toMatchObject({ snapshot: { value: 'after-reconnect' } });
    host.dispose();
  });

  test('disposal closes the bridge socket, rejects pending work and stops reconnecting', async () => {
    const harness = createHarness();
    const { host, channel, scheduler } = harness;
    const socket = openAndWelcome(harness);
    await flush();
    const observerErrors: unknown[] = [];
    const sub = host.observe<TestFrame>(async (accept) => {
      const payload = await host.request(
        { type: 'test.sync.request', args: {}, subscribe: {} },
        'test.sync.response',
      );
      const frame = payload as TestFrame;
      if (frame.subscriptionId) accept(frame);
      return frame;
    });
    sub.subscribe({
      snapshot: () => {},
      update: () => {},
      error: (error) => observerErrors.push(error),
    });
    const pending = host.request({ type: 'test.sync.request', args: {} }, 'test.sync.response');
    await flush();
    const isSubscribe = (frame: Record<string, unknown>) => frame.subscribe !== undefined;
    const subRequestId = socket.jsonSent().find(isSubscribe)?.requestId;
    if (typeof subRequestId !== 'string') throw new Error('subscription requestId missing');
    socket.emit({
      type: 'test.sync.response',
      payload: {
        requestId: subRequestId,
        subscriptionId: 'sub-1',
        snapshot: { value: 'one' },
        error: null,
      },
    });
    await flush();

    host.dispose();
    expect(socket.closed).toBe(true);
    expect(socket.onopen).toBeNull();
    expect(socket.onmessage).toBeNull();
    expect(socket.onerror).toBeNull();
    expect(socket.onclose).toBeNull();
    await expect(pending).rejects.toMatchObject({
      envelope: { code: 'unavailable', retryable: true },
    });
    expect(observerErrors).toHaveLength(0);
    expect(sub.subscriptionId).toBeNull();
    expect(host.status).toBe('closed');
    expect(scheduler.pending).toBe(0);
    scheduler.runAll();
    expect(channel.connects).toBe(1);
    const sentBefore = socket.sent.length;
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
    expect(socket.sent).toHaveLength(sentBefore);
  });
});
