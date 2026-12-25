import { afterEach, describe, expect, it } from 'vitest';
import {
  DesktopBridgeValidationError,
  MAX_TRANSPORT_FRAME_BYTES,
  type DesktopBridgeEvent,
  type DesktopConnection,
  type DesktopStatus,
  type DesktopTransportEvent,
} from './bridge-protocol.js';
import { DesktopConnectionError } from './connection.js';
import { createDesktopIpcRegistry } from './desktop-ipc.js';
import type { LocalTransportManager } from './local-transport.js';

interface FakeManagerState {
  readonly sent: Array<{ sessionId: string; data: string }>;
  readonly sessions: Set<string>;
  closeAllCalls: number;
}

function createFakeTransportFactory() {
  const states: FakeManagerState[] = [];
  const createTransportManager = (
    _emit: (sessionId: string, event: DesktopTransportEvent) => void,
    maxSessions: number,
  ): LocalTransportManager => {
    const state: FakeManagerState = { sent: [], sessions: new Set(), closeAllCalls: 0 };
    states.push(state);
    let counter = 0;
    return {
      open() {
        if (state.sessions.size >= maxSessions) {
          throw new Error('Maximum desktop transport sessions reached.');
        }
        const sessionId = `session-${states.length}-${++counter}`;
        state.sessions.add(sessionId);
        return sessionId;
      },
      async send(sessionId, data) {
        if (!state.sessions.has(sessionId)) {
          throw new Error('Desktop transport session not found.');
        }
        state.sent.push({ sessionId, data });
      },
      close(sessionId) {
        state.sessions.delete(sessionId);
      },
      closeAll() {
        state.closeAllCalls += 1;
        state.sessions.clear();
      },
      sessionCount: () => state.sessions.size,
      hasSession: (sessionId) => state.sessions.has(sessionId),
    };
  };
  return { states, createTransportManager };
}

function createWindowRecorder(id: number) {
  const events: DesktopBridgeEvent[] = [];
  return {
    id,
    events,
    sendEvent: (event: DesktopBridgeEvent) => {
      events.push(event);
    },
  };
}

const ENDPOINT = { kind: 'unix' as const, path: '/ophinion-test/runtime/daemon.sock' };
const CONNECTION: DesktopConnection = { endpoint: ENDPOINT, token: 'runtime-token-value' };

function createHarness(
  overrides: {
    status?: DesktopStatus;
    getConnection?: () => Promise<DesktopConnection>;
    maxSessionsPerWindow?: number;
  } = {},
) {
  const factory = createFakeTransportFactory();
  const status: DesktopStatus = overrides.status ?? {
    state: 'running',
    ownership: 'attached',
  };
  const registry = createDesktopIpcRegistry({
    getStatus: () => status,
    getConnection: overrides.getConnection ?? (async () => CONNECTION),
    maxSessionsPerWindow: overrides.maxSessionsPerWindow,
    createTransportManager: factory.createTransportManager,
  });
  return { registry, factory, status };
}

describe('desktop IPC registry', () => {
  afterEach(() => {
    // Registries are disposed per test; nothing global to clean.
  });

  it('serves status and connection details only to registered windows', async () => {
    const { registry } = createHarness();
    const window = createWindowRecorder(1);
    registry.registerWindow({ webContentsId: 1, sendEvent: window.sendEvent });

    await expect(registry.invoke(1, 'desktop.status.get')).resolves.toEqual({
      state: 'running',
      ownership: 'attached',
    });
    await expect(registry.invoke(1, 'desktop.connection.get', {})).resolves.toEqual(CONNECTION);
    await expect(registry.invoke(99, 'desktop.status.get')).rejects.toThrow(
      'Desktop bridge window is not registered.',
    );
  });

  it('strips provider metadata and never leaks raw connection errors', async () => {
    const provider = createHarness({
      getConnection: async () =>
        ({
          ...CONNECTION,
          instance: { pid: 123, startedAt: 'now' },
        }) as unknown as DesktopConnection,
    });
    provider.registry.registerWindow({ webContentsId: 1, sendEvent: () => undefined });
    await expect(provider.registry.invoke(1, 'desktop.connection.get')).resolves.toEqual(
      CONNECTION,
    );

    const failing = createHarness({
      getConnection: async () => {
        throw new Error('failed with token=runtime-token-value');
      },
    });
    failing.registry.registerWindow({ webContentsId: 1, sendEvent: () => undefined });
    await expect(failing.registry.invoke(1, 'desktop.connection.get')).rejects.toThrow(
      'Local daemon connection is unavailable.',
    );
    await expect(failing.registry.invoke(1, 'desktop.connection.get')).rejects.not.toThrow(
      'runtime-token-value',
    );

    const safe = createHarness({
      getConnection: async () => {
        throw new DesktopConnectionError('unavailable', 'The local daemon is not running.');
      },
    });
    safe.registry.registerWindow({ webContentsId: 1, sendEvent: () => undefined });
    await expect(safe.registry.invoke(1, 'desktop.connection.get')).rejects.toThrow(
      'The local daemon is not running.',
    );
  });

  it('rejects invalid commands, payloads, sessions and frames', async () => {
    const { registry } = createHarness();
    registry.registerWindow({ webContentsId: 1, sendEvent: () => undefined });
    const oversized = 'a'.repeat(MAX_TRANSPORT_FRAME_BYTES + 1);
    const cases: Array<[string, unknown, unknown]> = [
      ['unknown command', 'desktop.transport.cancel', undefined],
      ['non-string command', 42, undefined],
      ['status with arguments', 'desktop.status.get', { unexpected: true }],
      ['connection with arguments', 'desktop.connection.get', 'token'],
      ['open without payload', 'desktop.transport.open', undefined],
      ['open with missing endpoint', 'desktop.transport.open', {}],
      [
        'open with unknown endpoint kind',
        'desktop.transport.open',
        {
          endpoint: { kind: 'tcp', path: ENDPOINT.path },
        },
      ],
      [
        'open with relative unix path',
        'desktop.transport.open',
        {
          endpoint: { kind: 'unix', path: 'relative.sock' },
        },
      ],
      [
        'open with malformed pipe path',
        'desktop.transport.open',
        {
          endpoint: { kind: 'pipe', path: '/ophinion-test/not-a-pipe' },
        },
      ],
      [
        'open with extra arguments',
        'desktop.transport.open',
        {
          endpoint: ENDPOINT,
          extra: true,
        },
      ],
      ['send with missing session', 'desktop.transport.send', { data: '{}' }],
      [
        'send with binary data',
        'desktop.transport.send',
        {
          sessionId: 'abc',
          data: 123,
        },
      ],
      [
        'send with invalid session id',
        'desktop.transport.send',
        {
          sessionId: '../escape',
          data: '{}',
        },
      ],
      [
        'send with oversized frame',
        'desktop.transport.send',
        {
          sessionId: 'abc',
          data: oversized,
        },
      ],
      ['close with missing session id', 'desktop.transport.close', {}],
      [
        'close with invalid session id',
        'desktop.transport.close',
        {
          sessionId: 'bad id',
        },
      ],
      [
        'close with extra arguments',
        'desktop.transport.close',
        {
          sessionId: 'abc',
          force: true,
        },
      ],
    ];

    for (const [label, command, payload] of cases) {
      await expect(registry.invoke(1, command, payload), label).rejects.toBeInstanceOf(
        DesktopBridgeValidationError,
      );
    }
  });

  it('rejects a transport endpoint that does not match the active daemon', async () => {
    const { registry } = createHarness();
    registry.registerWindow({ webContentsId: 1, sendEvent: () => undefined });
    await expect(
      registry.invoke(1, 'desktop.transport.open', {
        endpoint: { kind: 'unix', path: '/ophinion-test/runtime/other.sock' },
      }),
    ).rejects.toThrow('Desktop transport endpoint does not match the active local daemon.');
  });

  it('bounds sessions per window and scopes them to the sending window', async () => {
    const { registry, factory } = createHarness({ maxSessionsPerWindow: 2 });
    const first = createWindowRecorder(1);
    const second = createWindowRecorder(2);
    registry.registerWindow({ webContentsId: 1, sendEvent: first.sendEvent });
    registry.registerWindow({ webContentsId: 2, sendEvent: second.sendEvent });

    const opened = (await registry.invoke(1, 'desktop.transport.open', {
      endpoint: ENDPOINT,
    })) as { sessionId: string };
    expect(opened.sessionId).toMatch(/^[A-Za-z0-9_-]+$/);
    await expect(
      registry.invoke(1, 'desktop.transport.send', { sessionId: opened.sessionId, data: 'first' }),
    ).resolves.toBeNull();

    await expect(
      registry.invoke(2, 'desktop.transport.send', { sessionId: opened.sessionId, data: 'stolen' }),
    ).rejects.toThrow('Desktop transport session not found.');
    await expect(
      registry.invoke(2, 'desktop.transport.close', { sessionId: opened.sessionId }),
    ).resolves.toBeNull();
    expect(factory.states[0]?.sessions.has(opened.sessionId)).toBe(true);
    expect(factory.states[0]?.sent).toEqual([{ sessionId: opened.sessionId, data: 'first' }]);

    const secondOpen = (await registry.invoke(1, 'desktop.transport.open', {
      endpoint: ENDPOINT,
    })) as { sessionId: string };
    await expect(
      registry.invoke(1, 'desktop.transport.open', { endpoint: ENDPOINT }),
    ).rejects.toThrow('Maximum desktop transport sessions reached.');

    await expect(
      registry.invoke(1, 'desktop.transport.close', { sessionId: secondOpen.sessionId }),
    ).resolves.toBeNull();
    expect(factory.states[0]?.sessions.size).toBe(1);
    await expect(
      registry.invoke(1, 'desktop.transport.send', {
        sessionId: secondOpen.sessionId,
        data: 'closed',
      }),
    ).rejects.toThrow('Desktop transport session not found.');
  });

  it('resets a window transport without unregistering it for navigation and crash cleanup', async () => {
    const { registry, factory } = createHarness();
    const window = createWindowRecorder(1);
    registry.registerWindow({ webContentsId: 1, sendEvent: window.sendEvent });

    const first = (await registry.invoke(1, 'desktop.transport.open', { endpoint: ENDPOINT })) as {
      sessionId: string;
    };
    expect(factory.states[0]?.sessions.size).toBe(1);

    registry.resetWindow(1);
    expect(factory.states[0]?.closeAllCalls).toBe(1);
    expect(registry.windowCount()).toBe(1);
    await expect(
      registry.invoke(1, 'desktop.transport.send', { sessionId: first.sessionId, data: '{}' }),
    ).rejects.toThrow('Desktop transport session not found.');
    await expect(registry.invoke(1, 'desktop.status.get')).resolves.toMatchObject({
      state: 'running',
    });

    const second = (await registry.invoke(1, 'desktop.transport.open', { endpoint: ENDPOINT })) as {
      sessionId: string;
    };
    expect(second.sessionId).not.toBe(first.sessionId);
    expect(factory.states).toHaveLength(2);
    expect(factory.states[1]?.sessions.has(second.sessionId)).toBe(true);
    registry.resetWindow(99);
  });

  it('closes a window session registry on dispose and broadcasts status', () => {
    const { registry, factory } = createHarness();
    const first = createWindowRecorder(1);
    const second = createWindowRecorder(2);
    const firstHandle = registry.registerWindow({ webContentsId: 1, sendEvent: first.sendEvent });
    registry.registerWindow({ webContentsId: 2, sendEvent: second.sendEvent });
    expect(registry.windowCount()).toBe(2);
    expect(() => registry.registerWindow({ webContentsId: 1, sendEvent: () => undefined })).toThrow(
      'Desktop window is already registered.',
    );

    const status: DesktopStatus = {
      state: 'errored',
      ownership: 'none',
      reason: 'The local daemon is unavailable.',
    };
    registry.broadcastStatus(status);
    expect(first.events).toEqual([{ kind: 'status', status }]);
    expect(second.events).toEqual([{ kind: 'status', status }]);

    firstHandle.dispose();
    expect(factory.states[0]?.closeAllCalls).toBe(1);
    expect(registry.windowCount()).toBe(1);
    firstHandle.dispose();
    expect(factory.states[0]?.closeAllCalls).toBe(1);

    registry.broadcastStatus({ state: 'stopped', ownership: 'none' });
    expect(first.events).toHaveLength(1);
    expect(second.events.at(-1)).toEqual({
      kind: 'status',
      status: { state: 'stopped', ownership: 'none' },
    });

    registry.closeAll();
    expect(factory.states[1]?.closeAllCalls).toBe(1);
    expect(registry.windowCount()).toBe(0);
  });

  it('does not register two windows at once and validates broadcast status', () => {
    const { registry } = createHarness();
    registry.registerWindow({ webContentsId: 1, sendEvent: () => undefined });
    expect(() => registry.broadcastStatus({ state: 'bogus' } as unknown as DesktopStatus)).toThrow(
      'Desktop status is invalid.',
    );
  });
});
