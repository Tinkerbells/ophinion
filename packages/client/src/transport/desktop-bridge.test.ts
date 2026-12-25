// New file (not derived from Paseo): tests for the renderer desktop bridge adapter over the
// preload namespace, including event mapping, send/close commands and disposal.

import { describe, expect, test } from 'vitest';
import {
  RUNTIME_PROTOCOL_VERSION,
  RUNTIME_WELCOME_TYPE,
} from '@ophinion/protocol/runtime/descriptor';
import {
  DESKTOP_BRIDGE_COMMANDS,
  WebSocketSyncHost,
  createDesktopBridgeConnection,
  type DesktopBridgeEvent,
  type DesktopConnectionDetails,
  type OphinionDesktopApi,
} from './index.js';

const flush = async (turns = 10): Promise<void> => {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
};

interface Invocation {
  readonly command: string;
  readonly payload: unknown;
}

class FakeDesktopApi implements OphinionDesktopApi {
  readonly invocations: Invocation[] = [];
  readonly listeners = new Set<(event: DesktopBridgeEvent) => void>();
  connection: unknown = {
    endpoint: { kind: 'unix', path: '/home/user/.ophinion/daemon.sock' },
    token: 'desktop-secret-token',
  } satisfies DesktopConnectionDetails;
  openResponse: unknown | Error = { sessionId: 'session-1' };
  deferOpen = false;
  sendError: Error | null = null;
  closeError: Error | null = null;
  private readonly deferredOpens: Array<{
    resolve: (value: unknown) => void;
    reject: (error: unknown) => void;
  }> = [];

  invoke(command: string, payload?: unknown): Promise<unknown> {
    this.invocations.push({ command, payload });
    if (command === DESKTOP_BRIDGE_COMMANDS.connectionGet) {
      return this.connection instanceof Error
        ? Promise.reject(this.connection)
        : Promise.resolve(this.connection);
    }
    if (command === DESKTOP_BRIDGE_COMMANDS.transportOpen) {
      if (this.deferOpen) {
        return new Promise((resolve, reject) => {
          this.deferredOpens.push({ resolve, reject });
        });
      }
      return this.openResponse instanceof Error
        ? Promise.reject(this.openResponse)
        : Promise.resolve(this.openResponse);
    }
    if (command === DESKTOP_BRIDGE_COMMANDS.transportSend) {
      return this.sendError === null ? Promise.resolve(null) : Promise.reject(this.sendError);
    }
    if (command === DESKTOP_BRIDGE_COMMANDS.transportClose) {
      return this.closeError === null ? Promise.resolve(null) : Promise.reject(this.closeError);
    }
    return Promise.resolve(null);
  }

  subscribe(listener: (event: DesktopBridgeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: DesktopBridgeEvent): void {
    for (const listener of Array.from(this.listeners)) listener(event);
  }

  resolvePendingOpen(value: unknown): void {
    const pending = this.deferredOpens.shift();
    pending?.resolve(value);
  }

  rejectPendingOpen(error: unknown): void {
    const pending = this.deferredOpens.shift();
    pending?.reject(error);
  }

  invokePayloads(command: string): unknown[] {
    return this.invocations.filter((item) => item.command === command).map((item) => item.payload);
  }
}

function transport(
  sessionId: string,
  event: Extract<DesktopBridgeEvent, { kind: 'transport' }>['event'],
): DesktopBridgeEvent {
  return { kind: 'transport', sessionId, event };
}

describe('desktop bridge renderer adapter', () => {
  test('creates a connection from the preload namespace and exposes token, endpoint and channel', async () => {
    const api = new FakeDesktopApi();
    const connection = await createDesktopBridgeConnection(api);
    expect(connection.endpoint).toEqual({
      kind: 'unix',
      path: '/home/user/.ophinion/daemon.sock',
    });
    expect(connection.token).toBe('desktop-secret-token');
    expect(api.invokePayloads(DESKTOP_BRIDGE_COMMANDS.connectionGet)).toEqual([undefined]);

    connection.dispose();
    expect(() => connection.channel.connect()).toThrow('disposed');
  });

  test('rejects invalid or missing connection details without leaking secrets', async () => {
    const api = new FakeDesktopApi();
    api.connection = { endpoint: { kind: 'unix', path: '' }, token: 'secret-token' };
    await expect(createDesktopBridgeConnection(api)).rejects.toThrow(
      'Desktop connection details are unavailable.',
    );
    api.connection = new Error('preload failed with token=secret-token');
    const failure = await createDesktopBridgeConnection(api).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe('Desktop connection details are unavailable.');
    expect((failure as Error).message).not.toContain('secret-token');
  });

  test('maps transport open failure to a safe error and releases the listener', async () => {
    const api = new FakeDesktopApi();
    api.openResponse = new Error('open failed token=desktop-secret-token');
    const connection = await createDesktopBridgeConnection(api);
    const socket = connection.channel.connect();
    const errors: Error[] = [];
    socket.onerror = (event) => errors.push(event as Error);
    await flush();
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toBe('Desktop bridge transport session could not be opened.');
    expect(errors[0]?.message).not.toContain('desktop-secret-token');
    expect(api.listeners.size).toBe(0);
    expect(api.invokePayloads(DESKTOP_BRIDGE_COMMANDS.transportClose)).toEqual([]);
    connection.dispose();
  });

  test('local close is idempotent and sends one close command', async () => {
    const api = new FakeDesktopApi();
    const connection = await createDesktopBridgeConnection(api);
    const socket = connection.channel.connect();
    await flush();
    api.emit(transport('session-1', { type: 'open' }));
    socket.close();
    socket.close();
    expect(api.invokePayloads(DESKTOP_BRIDGE_COMMANDS.transportClose)).toEqual([
      { sessionId: 'session-1' },
    ]);
    expect(api.listeners.size).toBe(0);
    connection.dispose();
  });

  test('maps bridge open, message, error and close events onto WebSocketLike callbacks', async () => {
    const api = new FakeDesktopApi();
    const connection = await createDesktopBridgeConnection(api);
    const socket = connection.channel.connect();
    expect(api.invokePayloads(DESKTOP_BRIDGE_COMMANDS.transportOpen)).toEqual([
      { endpoint: { kind: 'unix', path: '/home/user/.ophinion/daemon.sock' } },
    ]);
    expect(api.listeners.size).toBe(1);

    const events: string[] = [];
    socket.onopen = () => events.push('open');
    socket.onmessage = (event) => events.push(`message:${String(event.data)}`);
    socket.onerror = (event) => events.push(`error:${String((event as Error).message)}`);
    socket.onclose = () => events.push('close');

    // An open event arriving before the open invocation resolves is buffered and replayed.
    api.emit(transport('session-1', { type: 'open' }));
    expect(events).toEqual([]);
    await flush();
    expect(events).toEqual(['open']);

    // Events for other sessions are ignored.
    api.emit(transport('session-other', { type: 'message', data: 'ignored' }));
    api.emit(transport('session-1', { type: 'message', data: '{"type":"test"}' }));
    api.emit(transport('session-1', { type: 'error', message: 'bridge dropped' }));
    expect(events).toEqual(['open', 'message:{"type":"test"}', 'error:bridge dropped']);

    socket.send('{"type":"outbound"}');
    expect(api.invokePayloads(DESKTOP_BRIDGE_COMMANDS.transportSend)).toEqual([
      { sessionId: 'session-1', data: '{"type":"outbound"}' },
    ]);
    await flush();

    api.emit(transport('session-1', { type: 'close', code: 1006, reason: 'lost' }));
    expect(events.at(-1)).toBe('close');
    expect(api.listeners.size).toBe(0);
    expect(api.invokePayloads(DESKTOP_BRIDGE_COMMANDS.transportClose)).toEqual([]);
    expect(() => socket.send('after-close')).toThrow('not open');
    connection.dispose();
  });

  test('passes close code and reason and rejects send before open or after close', async () => {
    const api = new FakeDesktopApi();
    const connection = await createDesktopBridgeConnection(api);
    const socket = connection.channel.connect();
    expect(() => socket.send('too-early')).toThrow('not open');

    let closeEvent: unknown = null;
    socket.onclose = (event) => {
      closeEvent = event;
    };
    await flush();
    api.emit(transport('session-1', { type: 'open' }));
    api.emit(transport('session-1', { type: 'close', code: 1011, reason: 'restart' }));
    expect(closeEvent).toEqual({ type: 'close', code: 1011, reason: 'restart' });

    const second = connection.channel.connect();
    expect(second).not.toBe(socket);
    connection.dispose();
  });

  test('maps send failures to an error callback', async () => {
    const api = new FakeDesktopApi();
    const connection = await createDesktopBridgeConnection(api);
    const socket = connection.channel.connect();
    await flush();
    api.emit(transport('session-1', { type: 'open' }));
    const errors: unknown[] = [];
    socket.onerror = (event) => errors.push(event);
    api.sendError = new Error('send rejected');
    socket.send('{"type":"outbound"}');
    await flush();
    expect(errors).toHaveLength(1);
    expect(String((errors[0] as Error).message)).toContain('could not send');
    connection.dispose();
  });

  test('disposal closes the active session, unsubscribes and is idempotent', async () => {
    const api = new FakeDesktopApi();
    const connection = await createDesktopBridgeConnection(api);
    const socket = connection.channel.connect();
    await flush();
    api.emit(transport('session-1', { type: 'open' }));
    expect(api.listeners.size).toBe(1);

    connection.dispose();
    connection.dispose();
    expect(api.invokePayloads(DESKTOP_BRIDGE_COMMANDS.transportClose)).toEqual([
      { sessionId: 'session-1' },
    ]);
    expect(api.listeners.size).toBe(0);
    expect(() => socket.send('after-dispose')).toThrow('not open');
    expect(() => connection.channel.connect()).toThrow('disposed');
  });

  test('close before the open response resolves still closes the session once it opens', async () => {
    const api = new FakeDesktopApi();
    api.deferOpen = true;
    const connection = await createDesktopBridgeConnection(api);
    const socket = connection.channel.connect();
    expect(api.listeners.size).toBe(1);
    socket.close();
    expect(api.listeners.size).toBe(0);
    api.resolvePendingOpen({ sessionId: 'late-session' });
    await flush();
    expect(api.invokePayloads(DESKTOP_BRIDGE_COMMANDS.transportClose)).toEqual([
      { sessionId: 'late-session' },
    ]);
  });

  test('host disposal over the real adapter closes the bridge session and stops frames', async () => {
    const api = new FakeDesktopApi();
    const connection = await createDesktopBridgeConnection(api);
    const host = new WebSocketSyncHost({
      desktopBridge: connection.channel,
      token: connection.token,
      clientId: 'adapter-host',
      requestTimeoutMs: 1000,
    });
    await flush();
    expect(api.invokePayloads(DESKTOP_BRIDGE_COMMANDS.transportOpen)).toHaveLength(1);
    api.emit(transport('session-1', { type: 'open' }));
    await flush();
    const sent = api.invokePayloads(DESKTOP_BRIDGE_COMMANDS.transportSend);
    expect(sent).toHaveLength(1);
    const hello = sent[0] as { sessionId: string; data: string };
    const frame = JSON.parse(hello.data) as Record<string, unknown>;
    expect(frame).toMatchObject({ type: 'runtime.hello', token: connection.token });
    const requestId = frame.requestId;
    if (typeof requestId !== 'string') throw new Error('hello requestId missing');
    api.emit(
      transport('session-1', {
        type: 'message',
        data: JSON.stringify({
          type: RUNTIME_WELCOME_TYPE,
          payload: {
            requestId,
            protocolVersion: RUNTIME_PROTOCOL_VERSION,
            serverVersion: '0.1.0',
            connectionId: 'conn-1',
          },
        }),
      }),
    );
    await flush();
    expect(host.status).toBe('connected');

    host.dispose();
    connection.dispose();
    expect(api.invokePayloads(DESKTOP_BRIDGE_COMMANDS.transportClose)).toEqual([
      { sessionId: 'session-1' },
    ]);
    expect(api.listeners.size).toBe(0);
    const sendsAfter = api.invokePayloads(DESKTOP_BRIDGE_COMMANDS.transportSend);
    expect(sendsAfter).toHaveLength(1);
  });
});
