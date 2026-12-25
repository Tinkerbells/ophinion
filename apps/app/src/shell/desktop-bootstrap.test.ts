// New file (not derived from Paseo): app desktop bootstrap tests with a fake preload bridge.

import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  RUNTIME_PROTOCOL_VERSION,
  RUNTIME_WELCOME_TYPE,
} from '@ophinion/protocol/runtime/descriptor';
import {
  DESKTOP_BRIDGE_COMMANDS,
  type DesktopBridgeEvent,
  type DesktopConnectionDetails,
  type OphinionDesktopApi,
} from '@ophinion/client/transport';
import {
  DESKTOP_DAEMON_UNAVAILABLE_REASON,
  DESKTOP_UNAVAILABLE_REASON,
  DESKTOP_UNAVAILABLE_STATUS,
  DesktopBootstrap,
  readDesktopBridge,
  sanitizeDesktopReason,
  type DesktopShellStatus,
} from './desktop-bootstrap.js';
import { ShellModel } from './model.js';
import {
  UNAVAILABLE_WORKSPACE_REASON,
  UnavailableWorkspaceSource,
  type WorkspaceSource,
} from './workspace-source.js';

// The UI barrel pulls React Native surfaces; pure shell helpers are enough here.
vi.mock('@ophinion/ui', async () => {
  const registry = await import('../../../../packages/ui/src/components/ui/shell/registry');
  const safeReason = await import('../../../../packages/ui/src/components/ui/shell/safe-reason');
  const attachmentUri =
    await import('../../../../packages/ui/src/components/ui/shell/composer-attachment-uri');
  return { ...registry, ...safeReason, ...attachmentUri };
});

const flush = async (turns = 12): Promise<void> => {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
};

const TOKEN = 'bootstrap-secret-token';
const ENDPOINT = { kind: 'unix' as const, path: '/home/user/.ophinion/daemon.sock' };

interface Invocation {
  readonly command: string;
  readonly payload: unknown;
}

class FakeDesktopApi implements OphinionDesktopApi {
  readonly invocations: Invocation[] = [];
  readonly listeners = new Set<(event: DesktopBridgeEvent) => void>();
  statusResponse: unknown = { state: 'running', ownership: 'owned' };
  connectionResponse: unknown = { endpoint: ENDPOINT, token: TOKEN };
  connectionError: Error | null = null;
  deferConnection = false;
  private readonly pendingConnections: Array<(value: unknown) => void> = [];

  invoke(command: string, payload?: unknown): Promise<unknown> {
    this.invocations.push({ command, payload });
    if (command === DESKTOP_BRIDGE_COMMANDS.statusGet) {
      return this.statusResponse instanceof Error
        ? Promise.reject(this.statusResponse)
        : Promise.resolve(this.statusResponse);
    }
    if (command === DESKTOP_BRIDGE_COMMANDS.connectionGet) {
      if (this.connectionError !== null) return Promise.reject(this.connectionError);
      if (this.deferConnection) {
        return new Promise((resolve) => {
          this.pendingConnections.push(resolve);
        });
      }
      return Promise.resolve(this.connectionResponse);
    }
    if (command === DESKTOP_BRIDGE_COMMANDS.transportOpen) {
      return Promise.resolve({ sessionId: 'session-1' });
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

  payloads(command: string): unknown[] {
    return this.invocations.filter((item) => item.command === command).map((item) => item.payload);
  }

  resolvePendingConnection(value: unknown): void {
    this.pendingConnections.shift()?.(value);
  }
}

async function connectFake(api: FakeDesktopApi): Promise<DesktopBootstrap> {
  const bootstrap = new DesktopBootstrap(api);
  await bootstrap.start();
  api.emit({ kind: 'transport', sessionId: 'session-1', event: { type: 'open' } });
  await flush();
  const sent = api.payloads(DESKTOP_BRIDGE_COMMANDS.transportSend);
  if (sent.length !== 1) throw new Error('Expected one hello frame');
  const outbound = sent[0] as { data: string };
  const hello = JSON.parse(outbound.data) as Record<string, unknown>;
  const requestId = hello.requestId;
  if (typeof requestId !== 'string') throw new Error('hello requestId missing');
  api.emit({
    kind: 'transport',
    sessionId: 'session-1',
    event: {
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
    },
  });
  await flush();
  return bootstrap;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('DesktopBootstrap', () => {
  test('keeps the unavailable workspace source and safe unavailable reason without a bridge', async () => {
    const bootstrap = new DesktopBootstrap(null);
    const statuses: DesktopShellStatus[] = [];
    bootstrap.addStatusListener((status) => statuses.push(status));
    expect(bootstrap.status).toEqual(DESKTOP_UNAVAILABLE_STATUS);

    await bootstrap.start();
    expect(bootstrap.status).toEqual(DESKTOP_UNAVAILABLE_STATUS);
    expect(bootstrap.status.bridgeAvailable).toBe(false);
    expect(bootstrap.status.reason).toBe(DESKTOP_UNAVAILABLE_REASON);
    expect(bootstrap.status.daemon).toEqual({
      state: 'stopped',
      ownership: 'none',
      reason: DESKTOP_UNAVAILABLE_REASON,
    });
    expect(statuses).toEqual([]);
    bootstrap.dispose();

    const model = new ShellModel();
    expect(model.desktopStatus).toEqual(DESKTOP_UNAVAILABLE_STATUS);
    const source: WorkspaceSource = new UnavailableWorkspaceSource();
    await expect(
      source.sendMessage('x', 'hello', { modelId: 'model-a' }, new AbortController().signal),
    ).rejects.toThrow(UNAVAILABLE_WORKSPACE_REASON);
  });

  test('reads the preload namespace only when it has invoke and subscribe', () => {
    vi.stubGlobal('window', {});
    expect(readDesktopBridge()).toBeNull();
    const api = new FakeDesktopApi();
    vi.stubGlobal('window', { ophinionDesktop: { invoke: () => Promise.resolve(null) } });
    expect(readDesktopBridge()).toBeNull();
    vi.stubGlobal('window', { ophinionDesktop: api });
    expect(readDesktopBridge()).toBe(api);
  });

  test('opens the bridge connection and reports status through the shell runtime', async () => {
    const api = new FakeDesktopApi();
    const bootstrap = new DesktopBootstrap(api);
    const model = new ShellModel();
    model.setDesktopStatus(bootstrap.status);
    const statuses: DesktopShellStatus[] = [];
    bootstrap.addStatusListener((status) => {
      statuses.push(status);
      model.setDesktopStatus(status);
    });

    await bootstrap.start();
    expect(api.payloads(DESKTOP_BRIDGE_COMMANDS.statusGet)).toEqual([undefined]);
    expect(api.payloads(DESKTOP_BRIDGE_COMMANDS.connectionGet)).toEqual([undefined]);
    expect(api.payloads(DESKTOP_BRIDGE_COMMANDS.transportOpen)).toEqual([{ endpoint: ENDPOINT }]);
    expect(model.desktopStatus).toEqual({
      bridgeAvailable: true,
      daemon: { state: 'running', ownership: 'owned' },
      transport: 'connecting',
      reason: null,
    });

    api.emit({ kind: 'transport', sessionId: 'session-1', event: { type: 'open' } });
    await flush();
    const sent = api.payloads(DESKTOP_BRIDGE_COMMANDS.transportSend);
    expect(sent).toHaveLength(1);
    const outbound = sent[0] as { sessionId: string; data: string };
    expect(outbound.sessionId).toBe('session-1');
    const hello = JSON.parse(outbound.data) as Record<string, unknown>;
    expect(hello).toMatchObject({
      type: 'runtime.hello',
      token: TOKEN,
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
    });
    const requestId = hello.requestId;
    if (typeof requestId !== 'string') throw new Error('hello requestId missing');
    api.emit({
      kind: 'transport',
      sessionId: 'session-1',
      event: {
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
      },
    });
    await flush();

    expect(model.desktopStatus).toEqual({
      bridgeAvailable: true,
      daemon: { state: 'running', ownership: 'owned' },
      transport: 'connected',
      reason: null,
    });
    expect(statuses.map((status) => [status.daemon.state, status.transport])).toEqual([
      ['starting', 'connecting'],
      ['running', 'connecting'],
      ['running', 'connected'],
    ]);
    expect(JSON.stringify(model.desktopStatus)).not.toContain(TOKEN);

    api.emit({
      kind: 'status',
      status: { state: 'errored', ownership: 'owned', reason: 'daemon stopped' },
    });
    expect(model.desktopStatus.daemon).toEqual({
      state: 'errored',
      ownership: 'owned',
      reason: 'daemon stopped',
    });
    expect(model.desktopStatus.reason).toBe('daemon stopped');
    expect(model.desktopStatus.transport).toBe('connected');

    bootstrap.dispose();
    expect(model.desktopStatus.transport).toBe('connected');
  });

  test('sanitizes unsafe status reasons and falls back safely on connection failures', async () => {
    const api = new FakeDesktopApi();
    const bootstrap = new DesktopBootstrap(api);
    await bootstrap.start();

    api.emit({
      kind: 'status',
      status: {
        state: 'errored',
        ownership: 'attached',
        reason: `boom ${TOKEN} path=/home/user/data/x\n    at Stack (file.ts:1:1)`,
      },
    });
    expect(bootstrap.status.daemon.reason).toBe('boom [redacted] path=/home/user/data/x');
    expect(bootstrap.status.daemon.reason).not.toContain(TOKEN);
    expect(bootstrap.status.daemon.reason).not.toContain('at Stack');
    expect(bootstrap.status.reason).toBe('boom [redacted] path=/home/user/data/x');

    api.emit({
      kind: 'status',
      status: {
        state: 'errored',
        ownership: 'attached',
        reason: 'at Frame\nat Other',
      },
    });
    expect(bootstrap.status.daemon.reason).toBe(DESKTOP_DAEMON_UNAVAILABLE_REASON);
    expect(bootstrap.status.reason).toBe(DESKTOP_DAEMON_UNAVAILABLE_REASON);

    api.emit({
      kind: 'status',
      status: { state: 'errored', ownership: 'attached', reason: 'x'.repeat(500) },
    });
    const longReason = bootstrap.status.daemon.reason ?? '';
    expect(longReason.length).toBeLessThanOrEqual(240);
    bootstrap.dispose();

    const failingApi = new FakeDesktopApi();
    failingApi.statusResponse = { state: 'starting', ownership: 'none' };
    failingApi.connectionError = new Error(`failed token=${TOKEN} /home/secret`);
    const failing = new DesktopBootstrap(failingApi);
    await failing.start();
    expect(failing.status.daemon.state).toBe('errored');
    expect(failing.status.daemon.ownership).toBe('none');
    expect(failing.status.reason).toBe(DESKTOP_DAEMON_UNAVAILABLE_REASON);
    expect(failing.status.transport).toBe('closed');
    expect(failingApi.payloads(DESKTOP_BRIDGE_COMMANDS.transportOpen)).toEqual([]);
    expect(failingApi.listeners.size).toBe(1);
    expect(JSON.stringify(failing.status)).not.toContain(TOKEN);
    expect(JSON.stringify(failing.status)).not.toContain('/home/secret');
    failing.dispose();
    expect(failingApi.listeners.size).toBe(0);
  });

  test('retries connection setup when the daemon becomes ready and connects through the bridge', async () => {
    const api = new FakeDesktopApi();
    api.statusResponse = { state: 'starting', ownership: 'none' };
    api.connectionError = new Error('daemon not ready');
    const bootstrap = new DesktopBootstrap(api);
    const statuses: DesktopShellStatus[] = [];
    bootstrap.addStatusListener((status) => statuses.push(status));
    await bootstrap.start();
    expect(bootstrap.status.transport).toBe('closed');
    expect(api.listeners.size).toBe(1);

    api.connectionError = null;
    api.statusResponse = { state: 'running', ownership: 'owned' };
    api.emit({ kind: 'status', status: { state: 'running', ownership: 'owned' } });
    await flush(20);
    expect(api.payloads(DESKTOP_BRIDGE_COMMANDS.transportOpen)).toEqual([{ endpoint: ENDPOINT }]);
    expect(bootstrap.status).toEqual({
      bridgeAvailable: true,
      daemon: { state: 'running', ownership: 'owned' },
      transport: 'connecting',
      reason: null,
    });

    api.emit({ kind: 'transport', sessionId: 'session-1', event: { type: 'open' } });
    await flush();
    const sent = api.payloads(DESKTOP_BRIDGE_COMMANDS.transportSend);
    expect(sent).toHaveLength(1);
    const firstSent = sent[0];
    if (
      typeof firstSent !== 'object' ||
      firstSent === null ||
      !('data' in firstSent) ||
      typeof firstSent.data !== 'string'
    ) {
      throw new Error('hello frame missing');
    }
    const hello = JSON.parse(firstSent.data) as Record<string, unknown>;
    const requestId = hello.requestId;
    if (typeof requestId !== 'string') throw new Error('hello requestId missing');
    api.emit({
      kind: 'transport',
      sessionId: 'session-1',
      event: {
        type: 'message',
        data: JSON.stringify({
          type: RUNTIME_WELCOME_TYPE,
          payload: {
            requestId,
            protocolVersion: RUNTIME_PROTOCOL_VERSION,
            serverVersion: '0.1.0',
            connectionId: 'conn-retry',
          },
        }),
      },
    });
    await flush();
    expect(bootstrap.status.transport).toBe('connected');
    expect(bootstrap.status.reason).toBeNull();
    expect(
      statuses.some(
        (status) => status.daemon.state === 'running' && status.transport === 'connected',
      ),
    ).toBe(true);
    bootstrap.dispose();
    expect(api.listeners.size).toBe(0);
  });

  test('sanitizeDesktopReason scrubs secrets and rejects blank or stack-only input', () => {
    expect(sanitizeDesktopReason(undefined)).toBeNull();
    expect(sanitizeDesktopReason('  ')).toBeNull();
    expect(sanitizeDesktopReason('at Frame')).toBeNull();
    expect(sanitizeDesktopReason('Bearer abc token=xyz secret: q', [])).toBe(
      'Bearer [redacted] token=[redacted] secret=[redacted]',
    );
    expect(sanitizeDesktopReason('token leaked here', ['leaked'])).toBe('token [redacted] here');
  });

  test('disposes the connection, bridge sessions and listeners and ignores later events', async () => {
    const api = new FakeDesktopApi();
    const bootstrap = await connectFake(api);
    const statuses: DesktopShellStatus[] = [];
    bootstrap.addStatusListener((status) => statuses.push(status));
    expect(bootstrap.status.transport).toBe('connected');
    const sendsBefore = api.payloads(DESKTOP_BRIDGE_COMMANDS.transportSend).length;

    bootstrap.dispose();
    bootstrap.dispose();
    expect(api.payloads(DESKTOP_BRIDGE_COMMANDS.transportClose)).toEqual([
      { sessionId: 'session-1' },
    ]);
    expect(api.listeners.size).toBe(0);
    expect(bootstrap.status).toEqual(DESKTOP_UNAVAILABLE_STATUS);
    const statusAfter = bootstrap.status;
    api.emit({
      kind: 'status',
      status: { state: 'running', ownership: 'owned' },
    });
    expect(bootstrap.status).toBe(statusAfter);
    expect(statuses).toEqual([]);
    expect(api.payloads(DESKTOP_BRIDGE_COMMANDS.transportSend)).toHaveLength(sendsBefore);
  });

  test('disposes a connection that resolves after disposal without opening transport', async () => {
    const api = new FakeDesktopApi();
    api.deferConnection = true;
    const bootstrap = new DesktopBootstrap(api);
    const started = bootstrap.start();
    await flush();
    expect(api.payloads(DESKTOP_BRIDGE_COMMANDS.connectionGet)).toEqual([undefined]);

    bootstrap.dispose();
    api.resolvePendingConnection({
      endpoint: ENDPOINT,
      token: TOKEN,
    } satisfies DesktopConnectionDetails);
    await started;
    expect(api.payloads(DESKTOP_BRIDGE_COMMANDS.transportOpen)).toEqual([]);
    expect(api.payloads(DESKTOP_BRIDGE_COMMANDS.transportClose)).toEqual([]);
    expect(api.listeners.size).toBe(0);
  });
});
