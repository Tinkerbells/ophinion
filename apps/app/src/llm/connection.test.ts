// New file (not derived from Paseo): tests for the shared-window LLM connection.

import { afterEach, describe, expect, test, vi } from 'vitest';
import type {
  WebSocketLike,
  WebSocketSyncHost,
  WebSocketSyncHostStatus,
} from '@ophinion/client/transport';
import type { SyncSubscription } from '@ophinion/client/sync';
import type {
  SharedConnectionStatus,
  SharedDaemonState,
  SharedHostSource,
} from '../learning/connection-source';
import { LlmConnection } from './connection';

class FakeSyncHost {
  status: WebSocketSyncHostStatus = 'connecting';
  daemonId: string | null = null;
  disposed = false;
  readonly listeners = new Set<() => void>();
  readonly requests: unknown[] = [];

  observe<T extends { subscriptionId?: string }>(): SyncSubscription<T> {
    return {
      subscriptionId: null,
      subscribe: () => () => {},
      release: () => {},
    };
  }

  request(message: unknown): Promise<Record<string, unknown>> {
    this.requests.push(message);
    return new Promise(() => {});
  }

  addStatusListener(listener: (status: WebSocketSyncHostStatus) => void): () => void {
    return addListener(this.listeners, () => {
      listener(this.status);
    });
  }

  emitStatus(status: WebSocketSyncHostStatus): void {
    this.status = status;
    for (const listener of Array.from(this.listeners)) listener();
  }

  dispose(): void {
    this.disposed = true;
    this.status = 'closed';
    this.listeners.clear();
  }
}

function asHost(fake: FakeSyncHost): WebSocketSyncHost {
  return fake as unknown as WebSocketSyncHost;
}

function addListener(set: Set<() => void>, listener: () => void): () => void {
  set.add(listener);
  return () => {
    set.delete(listener);
  };
}

class FakeSharedSource implements SharedHostSource {
  readonly isDesktop = true;
  host: WebSocketSyncHost | null = null;
  status: SharedConnectionStatus = {
    bridgeAvailable: true,
    daemon: { state: 'starting' },
    transport: 'connecting',
    reason: null,
  };
  readonly listeners = new Set<() => void>();

  addConnectionListener(listener: () => void): () => void {
    return addListener(this.listeners, listener);
  }

  setStatus(patch: {
    readonly bridgeAvailable?: boolean;
    readonly daemon?: { readonly state: SharedDaemonState };
    readonly transport?: SharedConnectionStatus['transport'];
    readonly reason?: string | null;
  }): void {
    this.status = {
      bridgeAvailable: patch.bridgeAvailable ?? this.status.bridgeAvailable,
      daemon: patch.daemon ?? this.status.daemon,
      transport: patch.transport ?? this.status.transport,
      reason: patch.reason !== undefined ? patch.reason : this.status.reason,
    };
    this.emit();
  }

  setHost(host: WebSocketSyncHost | null): void {
    this.host = host;
    this.status = {
      bridgeAvailable: true,
      daemon: { state: host === null ? 'starting' : 'running' },
      transport: host === null ? 'connecting' : host.status,
      reason: null,
    };
    this.emit();
  }

  emit(): void {
    for (const listener of Array.from(this.listeners)) listener();
  }
}

class StubSocket implements WebSocketLike {
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  readonly sent: string[] = [];
  closed = false;

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
  }
}

function installStubWebSocket(): StubSocket[] {
  const sockets: StubSocket[] = [];
  class StubWebSocket {
    constructor(url: string) {
      const socket = new StubSocket(url);
      sockets.push(socket);
      return socket as unknown as StubWebSocket;
    }
  }
  vi.stubGlobal('WebSocket', StubWebSocket);
  return sockets;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('LlmConnection shared desktop host', () => {
  test('borrows the shell host, never opens a socket and detaches cleanly', () => {
    const socketSpy = vi.fn();
    class ForbiddenSocket {
      constructor() {
        socketSpy();
        throw new Error('The LLM connection must not open its own socket on desktop');
      }
    }
    vi.stubGlobal('WebSocket', ForbiddenSocket);
    const source = new FakeSharedSource();
    const firstHost = new FakeSyncHost();
    firstHost.status = 'connected';
    firstHost.daemonId = 'daemon-1';
    source.host = asHost(firstHost);
    source.status = {
      bridgeAvailable: true,
      daemon: { state: 'running' },
      transport: 'connected',
      reason: null,
    };

    const connection = new LlmConnection({ sharedHost: source });
    expect(connection.desktop).toBe(true);
    expect(connection.status).toBe('connecting');
    expect(connection.stores).toBeNull();

    let notifications = 0;
    const unsubscribe = connection.addChangeListener(() => {
      notifications += 1;
    });
    connection.startShared();
    expect(connection.status).toBe('ready');
    expect(connection.isConnected).toBe(true);
    expect(connection.daemonId).toBe('daemon-1');
    expect(connection.scopeKey).toBe('daemon:daemon-1');
    expect(connection.stores).not.toBeNull();
    expect(connection.controller).not.toBeNull();
    expect(connection.settings).not.toBeNull();
    expect(connection.sessionGeneration).toBe(1);
    expect(firstHost.disposed).toBe(false);
    expect(socketSpy).not.toHaveBeenCalled();
    expect(notifications).toBeGreaterThan(0);

    firstHost.emitStatus('reconnecting');
    expect(connection.status).toBe('reconnecting');
    expect(connection.sessionGeneration).toBe(1);
    expect(connection.stores).not.toBeNull();

    firstHost.emitStatus('connected');
    expect(connection.status).toBe('ready');
    expect(connection.sessionGeneration).toBe(1);
    expect(connection.stores).not.toBeNull();

    const epochBeforeSwitch = connection.clearEpoch;
    const secondHost = new FakeSyncHost();
    secondHost.status = 'connected';
    secondHost.daemonId = 'daemon-2';
    source.setHost(asHost(secondHost));
    expect(connection.status).toBe('ready');
    expect(connection.daemonId).toBe('daemon-2');
    expect(connection.scopeKey).toBe('daemon:daemon-2');
    expect(connection.sessionGeneration).toBe(2);
    expect(connection.clearEpoch).toBeGreaterThan(epochBeforeSwitch);
    expect(secondHost.disposed).toBe(false);

    unsubscribe();
    connection.dispose();
    expect(connection.status).toBe('disconnected');
    expect(connection.stores).toBeNull();
    expect(connection.daemonId).toBeNull();
    expect(secondHost.disposed).toBe(false);
    expect(firstHost.disposed).toBe(false);
    expect(secondHost.listeners.size).toBe(0);
    expect(source.listeners.size).toBe(0);

    const before = connection.status;
    source.emit();
    expect(connection.status).toBe(before);
  });

  test('maps missing bridge/host states without opening a socket', () => {
    vi.stubGlobal(
      'WebSocket',
      class {
        constructor() {
          throw new Error('unexpected socket');
        }
      },
    );
    const source = new FakeSharedSource();
    const connection = new LlmConnection({ sharedHost: source });
    connection.startShared();
    expect(connection.status).toBe('connecting');
    expect(connection.stores).toBeNull();

    source.setStatus({
      daemon: { state: 'stopped' },
      transport: 'closed',
      reason: 'The local daemon is stopped.',
    });
    expect(connection.status).toBe('error');
    expect(connection.error).toBe('The local daemon is stopped.');

    const host = new FakeSyncHost();
    host.status = 'connected';
    host.daemonId = 'daemon-3';
    source.setHost(asHost(host));
    expect(connection.status).toBe('ready');
    expect(connection.daemonId).toBe('daemon-3');
    connection.dispose();
  });

  test('keeps the same daemon scope when a host is replaced with the same identity', () => {
    const source = new FakeSharedSource();
    const firstHost = new FakeSyncHost();
    firstHost.status = 'connected';
    firstHost.daemonId = 'daemon-same';
    source.host = asHost(firstHost);
    source.status = {
      bridgeAvailable: true,
      daemon: { state: 'running' },
      transport: 'connected',
      reason: null,
    };
    const connection = new LlmConnection({ sharedHost: source });
    connection.startShared();
    expect(connection.scopeKey).toBe('daemon:daemon-same');
    const epochBeforeHostReplacement = connection.clearEpoch;
    const secondHost = new FakeSyncHost();
    secondHost.status = 'connected';
    secondHost.daemonId = 'daemon-same';
    source.setHost(asHost(secondHost));
    expect(connection.scopeKey).toBe('daemon:daemon-same');
    expect(connection.sessionGeneration).toBe(2);
    expect(connection.clearEpoch).toBe(epochBeforeHostReplacement);
    connection.dispose();
  });
});

describe('LlmConnection direct session connection', () => {
  test('validates endpoints and tokens before opening a socket and never leaks the token', () => {
    const sockets = installStubWebSocket();
    const connection = new LlmConnection();
    expect(connection.status).toBe('disconnected');
    expect(connection.desktop).toBe(false);

    const secret = 'super-secret-token-value';
    const invalid: Array<[string, string]> = [
      ['', secret],
      ['   ', secret],
      ['not a url', secret],
      ['http://127.0.0.1:4317', secret],
      ['ws://example.test:4317', secret],
      ['ws://user:pass@127.0.0.1:4317', secret],
      ['ws://127.0.0.1:4317/?token=embedded', secret],
      ['ws://127.0.0.1:4317/#fragment', secret],
      ['ws://127.0.0.1:4317', '   '],
      ['ws://127.0.0.1:4317', 'x'.repeat(5000)],
    ];
    for (const [endpoint, token] of invalid) {
      connection.connect(endpoint, token);
      expect(connection.status).toBe('error');
      expect(connection.error?.trim().length).toBeGreaterThan(0);
      expect(connection.error).not.toContain(secret);
      expect(connection.error).not.toContain('pass');
      expect(connection.stores).toBeNull();
    }
    expect(sockets).toHaveLength(0);
    connection.dispose();
    expect(connection.status).toBe('disconnected');
    expect(connection.error).toBeNull();
  });

  test('accepts a secure endpoint, keeps the token out of the URL and disposes the owned host', () => {
    const sockets = installStubWebSocket();
    const connection = new LlmConnection();
    const secret = 'token-in-memory-only';
    connection.connect('wss://daemon.example.test:4317/runtime', secret);
    expect(connection.status).toBe('connecting');
    expect(connection.error).toBeNull();
    expect(sockets).toHaveLength(1);
    expect(sockets[0]?.url).toBe('wss://daemon.example.test:4317/runtime');
    expect(sockets[0]?.url).not.toContain(secret);
    expect(connection.redact(`failed with ${secret}`)).not.toContain(secret);

    connection.dispose();
    expect(connection.status).toBe('disconnected');
    expect(sockets[0]?.closed).toBe(true);
  });

  test('refuses explicit direct connection on desktop builds', () => {
    const sockets = installStubWebSocket();
    const source = new FakeSharedSource();
    const connection = new LlmConnection({ sharedHost: source });
    connection.connect('wss://daemon.example.test:4317', 'secret');
    expect(connection.status).toBe('error');
    expect(connection.error).toContain('desktop');
    expect(sockets).toHaveLength(0);
    connection.dispose();
  });
});
