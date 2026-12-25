import { createServer, type Server as HttpServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  MAX_TRANSPORT_FRAME_BYTES,
  type DesktopBridgeEvent,
  type DesktopTransportEvent,
} from './bridge-protocol.js';
import { createDesktopIpcRegistry } from './desktop-ipc.js';
import { createLocalTransportManager, type TransportWebSocket } from './local-transport.js';

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      // Best-effort cleanup between tests.
    }
  }
});

interface ServerConnection {
  ws: WebSocket;
  waitForMessage(timeoutMs?: number): Promise<string>;
  waitForClose(timeoutMs?: number): Promise<void>;
}

interface TestServer {
  nextConnection(timeoutMs?: number): Promise<ServerConnection>;
  close(): Promise<void>;
}

function waitOnQueue<T>(
  values: T[],
  waiters: Array<{ resolve: (value: T) => void }>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const existing = values.shift();
  if (existing !== undefined) return Promise.resolve(existing);
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const entry = {
    resolve: (value: T) => {
      clearTimeout(timer);
      resolve(value);
    },
  };
  const timer = setTimeout(() => {
    const index = waiters.indexOf(entry);
    if (index >= 0) waiters.splice(index, 1);
    reject(new Error(`Timed out waiting for ${label}`));
  }, timeoutMs);
  waiters.push(entry);
  return promise;
}

function startUnixWebSocketServer(socketPath: string): Promise<TestServer> {
  const httpServer: HttpServer = createServer();
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  const pendingConnections: ServerConnection[] = [];
  const connectionWaiters: Array<{ resolve: (connection: ServerConnection) => void }> = [];

  httpServer.on('upgrade', (request, socket, head) => {
    wss.handleUpgrade(request, socket, head, (ws) => {
      const messages: string[] = [];
      const messageWaiters: Array<{ resolve: (message: string) => void }> = [];
      const closeWaiters: Array<{ resolve: () => void }> = [];
      let closed = false;
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        const text = data.toString();
        const waiter = messageWaiters.shift();
        if (waiter) waiter.resolve(text);
        else messages.push(text);
      });
      ws.on('close', () => {
        closed = true;
        for (const waiter of closeWaiters.splice(0)) waiter.resolve();
      });
      const connection: ServerConnection = {
        ws,
        waitForMessage: (timeoutMs = 5000) =>
          waitOnQueue(messages, messageWaiters, timeoutMs, 'server message'),
        waitForClose: (timeoutMs = 5000) => {
          if (closed) return Promise.resolve();
          const { promise, resolve, reject } = Promise.withResolvers<void>();
          const timer = setTimeout(() => {
            const index = closeWaiters.indexOf(entry);
            if (index >= 0) closeWaiters.splice(index, 1);
            reject(new Error('Timed out waiting for server connection close'));
          }, timeoutMs);
          const entry = {
            resolve: () => {
              clearTimeout(timer);
              resolve();
            },
          };
          closeWaiters.push(entry);
          return promise;
        },
      };
      const waiter = connectionWaiters.shift();
      if (waiter) waiter.resolve(connection);
      else pendingConnections.push(connection);
    });
  });

  const listening = Promise.withResolvers<void>();
  httpServer.once('error', listening.reject);
  httpServer.listen(socketPath, () => listening.resolve());
  cleanup.push(async () => {
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  return listening.promise.then(() => ({
    nextConnection: (timeoutMs = 5000) =>
      waitOnQueue(
        pendingConnections,
        connectionWaiters,
        timeoutMs,
        'local daemon websocket connection',
      ),
    close: async () => {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  }));
}

function createWindowRecorder(id: number) {
  const events: DesktopBridgeEvent[] = [];
  const waiters: Array<{
    predicate: (event: DesktopBridgeEvent) => boolean;
    resolve: (event: DesktopBridgeEvent) => void;
  }> = [];

  function sendEvent(event: DesktopBridgeEvent): void {
    events.push(event);
    for (const waiter of [...waiters]) {
      if (!waiter.predicate(event)) continue;
      const index = waiters.indexOf(waiter);
      if (index >= 0) waiters.splice(index, 1);
      waiter.resolve(event);
    }
  }

  function waitForEvent(
    predicate: (event: DesktopBridgeEvent) => boolean,
    timeoutMs = 5000,
  ): Promise<DesktopBridgeEvent> {
    const existing = events.find(predicate);
    if (existing) return Promise.resolve(existing);
    const { promise, resolve, reject } = Promise.withResolvers<DesktopBridgeEvent>();
    const waiter = { predicate, resolve };
    const timer = setTimeout(() => {
      const index = waiters.indexOf(waiter);
      if (index >= 0) waiters.splice(index, 1);
      reject(new Error('Timed out waiting for desktop bridge event'));
    }, timeoutMs);
    waiters.push({
      predicate,
      resolve: (event) => {
        clearTimeout(timer);
        resolve(event);
      },
    });
    return promise;
  }

  return { id, events, sendEvent, waitForEvent };
}

function transportEventOf(
  event: DesktopBridgeEvent,
  sessionId: string,
  type: DesktopTransportEvent['type'],
): boolean {
  return event.kind === 'transport' && event.sessionId === sessionId && event.event.type === type;
}

describe('desktop main transport over a real local socket', () => {
  it('bounds inbound frames and releases a session that receives an oversized frame', () => {
    const openListeners: Array<() => void> = [];
    const messageListeners: Array<
      (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => void
    > = [];
    let readyState = 0;
    const ws: TransportWebSocket = {
      get readyState() {
        return readyState;
      },
      once(event, listener) {
        if (event === 'open') openListeners.push(listener);
      },
      on(event, listener) {
        if (event === 'message') {
          messageListeners.push(
            listener as (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => void,
          );
        }
      },
      send(_data, callback) {
        callback();
      },
      close() {
        readyState = 3;
      },
      terminate() {
        readyState = 3;
      },
    };
    const emitted: Array<{ sessionId: string; event: DesktopTransportEvent }> = [];
    const manager = createLocalTransportManager({
      emitEvent: (sessionId, event) => emitted.push({ sessionId, event }),
      createWebSocket: () => ws,
    });
    const sessionId = manager.open({ kind: 'unix', path: '/ophinion-test/fake.sock' });
    readyState = 1;
    for (const listener of openListeners) listener();
    expect(emitted).toEqual([{ sessionId, event: { type: 'open' } }]);

    const oversized = Buffer.alloc(MAX_TRANSPORT_FRAME_BYTES + 1, 0x61);
    for (const listener of messageListeners) listener(oversized, false);
    expect(emitted.at(-1)).toEqual({
      sessionId,
      event: { type: 'error', message: 'Desktop transport frame exceeds the size limit.' },
    });
    expect(manager.hasSession(sessionId)).toBe(false);
    expect(readyState).toBe(3);
  });
  it('forwards text frames, closes sessions, rejects errors and cleans up windows', async () => {
    const socketDir = mkdtempSync(path.join(tmpdir(), 'ophinion-sock-'));
    cleanup.push(() => rmSync(socketDir, { recursive: true, force: true }));
    const socketPath = path.join(socketDir, 'daemon.sock');

    const server = await startUnixWebSocketServer(socketPath);
    cleanup.push(() => server.close());

    const endpoint = { kind: 'unix' as const, path: socketPath };
    const window = createWindowRecorder(1);
    const registry = createDesktopIpcRegistry({
      getStatus: () => ({ state: 'running', ownership: 'attached' }),
      getConnection: async () => ({ endpoint, token: 'runtime-token' }),
    });
    const handle = registry.registerWindow({ webContentsId: 1, sendEvent: window.sendEvent });
    cleanup.push(() => handle.dispose());

    const connectionPromise = server.nextConnection();
    const opened = (await registry.invoke(1, 'desktop.transport.open', { endpoint })) as {
      sessionId: string;
    };
    const connection = await connectionPromise;
    expect(opened.sessionId).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
    await window.waitForEvent((event) => transportEventOf(event, opened.sessionId, 'open'));

    const requestFrame = JSON.stringify({ type: 'runtime.hello', requestId: 'r1' });
    await expect(
      registry.invoke(1, 'desktop.transport.send', {
        sessionId: opened.sessionId,
        data: requestFrame,
      }),
    ).resolves.toBeNull();
    expect(await connection.waitForMessage()).toBe(requestFrame);

    const responseFrame = JSON.stringify({ type: 'runtime.welcome', payload: { ok: true } });
    connection.ws.send(responseFrame);
    const messageEvent = await window.waitForEvent((event) =>
      transportEventOf(event, opened.sessionId, 'message'),
    );
    expect(messageEvent).toEqual({
      kind: 'transport',
      sessionId: opened.sessionId,
      event: { type: 'message', data: responseFrame },
    });

    await registry.invoke(1, 'desktop.transport.close', { sessionId: opened.sessionId });
    await connection.waitForClose();
    await expect(
      registry.invoke(1, 'desktop.transport.send', {
        sessionId: opened.sessionId,
        data: requestFrame,
      }),
    ).rejects.toThrow('Desktop transport session not found.');

    // Server-side close maps to a close event.
    const closeConnectionPromise = server.nextConnection();
    const second = (await registry.invoke(1, 'desktop.transport.open', { endpoint })) as {
      sessionId: string;
    };
    const closeConnection = await closeConnectionPromise;
    await window.waitForEvent((event) => transportEventOf(event, second.sessionId, 'open'));
    closeConnection.ws.close(4001, 'daemon stopping');
    const closeEvent = await window.waitForEvent((event) =>
      transportEventOf(event, second.sessionId, 'close'),
    );
    expect(closeEvent).toEqual({
      kind: 'transport',
      sessionId: second.sessionId,
      event: { type: 'close', code: 4001, reason: 'daemon stopping' },
    });

    // Binary frames are rejected and release the session.
    const binaryConnectionPromise = server.nextConnection();
    const third = (await registry.invoke(1, 'desktop.transport.open', { endpoint })) as {
      sessionId: string;
    };
    const binaryConnection = await binaryConnectionPromise;
    await window.waitForEvent((event) => transportEventOf(event, third.sessionId, 'open'));
    binaryConnection.ws.send(Buffer.from([1, 2, 3]), { binary: true });
    const errorEvent = await window.waitForEvent((event) =>
      transportEventOf(event, third.sessionId, 'error'),
    );
    expect(errorEvent).toMatchObject({
      kind: 'transport',
      sessionId: third.sessionId,
      event: { type: 'error', message: 'Binary transport frames are not supported.' },
    });
    await expect(
      registry.invoke(1, 'desktop.transport.send', {
        sessionId: third.sessionId,
        data: '{}',
      }),
    ).rejects.toThrow('Desktop transport session not found.');

    // Disposing the window closes its live socket and unregisters it.
    const disposeConnectionPromise = server.nextConnection();
    await registry.invoke(1, 'desktop.transport.open', { endpoint });
    const disposeConnection = await disposeConnectionPromise;
    handle.dispose();
    await disposeConnection.waitForClose();
    await expect(registry.invoke(1, 'desktop.status.get')).rejects.toThrow(
      'Desktop bridge window is not registered.',
    );
  });

  it('rejects transport opens when the daemon refuses the socket connection', async () => {
    const socketDir = mkdtempSync(path.join(tmpdir(), 'ophinion-sock-'));
    cleanup.push(() => rmSync(socketDir, { recursive: true, force: true }));
    const socketPath = path.join(socketDir, 'missing.sock');
    const endpoint = { kind: 'unix' as const, path: socketPath };
    const window = createWindowRecorder(1);
    const registry = createDesktopIpcRegistry({
      getStatus: () => ({ state: 'running', ownership: 'attached' }),
      getConnection: async () => ({ endpoint, token: 'runtime-token' }),
    });
    const handle = registry.registerWindow({ webContentsId: 1, sendEvent: window.sendEvent });
    cleanup.push(() => handle.dispose());

    const opened = (await registry.invoke(1, 'desktop.transport.open', { endpoint })) as {
      sessionId: string;
    };
    const errorEvent = await window.waitForEvent((event) =>
      transportEventOf(event, opened.sessionId, 'error'),
    );
    expect(errorEvent).toMatchObject({
      kind: 'transport',
      sessionId: opened.sessionId,
      event: { type: 'error' },
    });
    await expect(
      registry.invoke(1, 'desktop.transport.send', { sessionId: opened.sessionId, data: '{}' }),
    ).rejects.toThrow('Desktop transport session not found.');
  });
});
