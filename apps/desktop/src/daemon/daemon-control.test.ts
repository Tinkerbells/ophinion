import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { DESKTOP_PROTOCOL_VERSION } from '../bridge-protocol.js';
import type { InstanceRecord } from '../connection.js';
import {
  DaemonIdentityChangedError,
  requestDaemonShutdown,
  stopExternalDaemonInstance,
  stopOwnedDaemonProcess,
  type DaemonShutdownTarget,
  type OwnedDaemonProcess,
} from './daemon-control.js';

const ENDPOINT = { kind: 'unix' as const, path: '/data/runtime/daemon.sock' };
const TARGET: DaemonShutdownTarget = { endpoint: ENDPOINT, token: 'runtime-token' };
const RETIRED_V2_PROTOCOL_VERSION = 2;
const RECORD: InstanceRecord = {
  pid: 4242,
  startedAt: '2026-01-01T00:00:00.000Z',
  endpoint: ENDPOINT,
  protocolVersion: DESKTOP_PROTOCOL_VERSION,
  serverVersion: '0.0.0',
  desktopManaged: true,
};

function createFakeProcess(initiallyExited = false) {
  let exited = initiallyExited;
  const kills: Array<NodeJS.Signals | number | undefined> = [];
  let exitOnKill = true;
  const process: OwnedDaemonProcess = {
    pid: 4242,
    hasExited: () => exited,
    waitForExit: async () => exited,
    kill(signal) {
      kills.push(signal);
      if (exitOnKill) exited = true;
    },
  };
  return {
    process,
    kills,
    markExited() {
      exited = true;
    },
    setExitOnKill(value: boolean) {
      exitOnKill = value;
    },
  };
}

describe('owned daemon stop', () => {
  it('returns immediately when the process already exited', async () => {
    const fake = createFakeProcess(true);
    let requested = false;
    const result = await stopOwnedDaemonProcess({
      process: fake.process,
      connection: TARGET,
      requestShutdown: async () => {
        requested = true;
      },
    });
    expect(result).toEqual({ graceful: false, forced: false, exited: true });
    expect(requested).toBe(false);
    expect(fake.kills).toEqual([]);
  });

  it('stops gracefully through the authenticated shutdown request', async () => {
    const fake = createFakeProcess();
    const requests: DaemonShutdownTarget[] = [];
    const result = await stopOwnedDaemonProcess({
      process: fake.process,
      connection: TARGET,
      requestShutdown: async (target) => {
        requests.push(target);
        fake.markExited();
      },
    });
    expect(requests).toEqual([TARGET]);
    expect(result).toEqual({ graceful: true, forced: false, exited: true });
    expect(fake.kills).toEqual([]);
  });

  it('force-terminates with SIGKILL when the daemon ignores shutdown on POSIX', async () => {
    const fake = createFakeProcess();
    const result = await stopOwnedDaemonProcess({
      process: fake.process,
      connection: TARGET,
      deadlineMs: 20,
      forceExitTimeoutMs: 100,
      platform: 'linux',
      requestShutdown: async () => undefined,
    });
    expect(result).toEqual({ graceful: false, forced: true, exited: true });
    expect(fake.kills).toEqual(['SIGKILL']);
  });

  it('uses unconditional Windows termination when forced', async () => {
    const fake = createFakeProcess();
    const result = await stopOwnedDaemonProcess({
      process: fake.process,
      connection: TARGET,
      deadlineMs: 20,
      forceExitTimeoutMs: 100,
      platform: 'win32',
      requestShutdown: async () => undefined,
    });
    expect(result).toEqual({ graceful: false, forced: true, exited: true });
    expect(fake.kills).toEqual(['SIGTERM']);
  });

  it('forces termination without waiting when no authenticated connection exists', async () => {
    const fake = createFakeProcess();
    let requested = false;
    const result = await stopOwnedDaemonProcess({
      process: fake.process,
      connection: null,
      platform: 'linux',
      requestShutdown: async () => {
        requested = true;
      },
    });
    expect(requested).toBe(false);
    expect(result).toEqual({ graceful: false, forced: true, exited: true });
    expect(fake.kills).toEqual(['SIGKILL']);
  });

  it('reports an unexited process when forced termination does not finish in time', async () => {
    const fake = createFakeProcess();
    fake.setExitOnKill(false);
    const result = await stopOwnedDaemonProcess({
      process: fake.process,
      connection: null,
      platform: 'linux',
      forceExitTimeoutMs: 10,
    });
    expect(result).toEqual({ graceful: false, forced: true, exited: false });
  });
});

describe('external desktop-managed daemon stop', () => {
  it('waits for authenticated shutdown without forcing when the process exits', async () => {
    let alive = true;
    const kills: Array<NodeJS.Signals> = [];
    const result = await stopExternalDaemonInstance({
      record: RECORD,
      token: 'runtime-token',
      deadlineMs: 500,
      readRecord: async () => RECORD,
      isAlive: () => alive,
      killProcess: (_pid, signal) => {
        kills.push(signal);
        alive = false;
      },
      requestShutdown: async () => {
        alive = false;
      },
      pollIntervalMs: 1,
    });
    expect(result).toEqual({ graceful: true, forced: false, exited: true });
    expect(kills).toEqual([]);
  });

  it('refuses to force-kill when the current instance record is missing', async () => {
    const kills: Array<NodeJS.Signals> = [];
    await expect(
      stopExternalDaemonInstance({
        record: RECORD,
        token: 'runtime-token',
        deadlineMs: 20,
        readRecord: async () => null,
        isAlive: () => true,
        killProcess: (_pid, signal) => {
          kills.push(signal);
        },
        requestShutdown: async () => undefined,
        pollIntervalMs: 1,
      }),
    ).rejects.toBeInstanceOf(DaemonIdentityChangedError);
    expect(kills).toEqual([]);
  });

  it('refuses to force-kill when the current record names a different instance', async () => {
    const kills: Array<NodeJS.Signals> = [];
    const changed: InstanceRecord = { ...RECORD, startedAt: '2026-01-02T00:00:00.000Z' };
    await expect(
      stopExternalDaemonInstance({
        record: RECORD,
        token: 'runtime-token',
        deadlineMs: 20,
        readRecord: async () => changed,
        isAlive: () => true,
        killProcess: (_pid, signal) => {
          kills.push(signal);
        },
        requestShutdown: async () => undefined,
        pollIntervalMs: 1,
      }),
    ).rejects.toBeInstanceOf(DaemonIdentityChangedError);
    expect(kills).toEqual([]);
  });

  it('force-kills a matching lingering instance after the deadline', async () => {
    let alive = true;
    const kills: Array<NodeJS.Signals> = [];
    const result = await stopExternalDaemonInstance({
      record: RECORD,
      token: 'runtime-token',
      deadlineMs: 20,
      forceExitTimeoutMs: 100,
      platform: 'linux',
      readRecord: async () => RECORD,
      isAlive: () => alive,
      killProcess: (_pid, signal) => {
        kills.push(signal);
        alive = false;
      },
      requestShutdown: async () => undefined,
      pollIntervalMs: 1,
    });
    expect(result).toEqual({ graceful: false, forced: true, exited: true });
    expect(kills).toEqual(['SIGKILL']);
  });

  it('falls back to a forced stop when a retired v2 daemon refuses the shutdown handshake', async () => {
    const oldRecord: InstanceRecord = {
      ...RECORD,
      protocolVersion: RETIRED_V2_PROTOCOL_VERSION,
    };
    let alive = true;
    const kills: Array<NodeJS.Signals> = [];
    const result = await stopExternalDaemonInstance({
      record: oldRecord,
      token: 'runtime-token',
      deadlineMs: 10,
      forceExitTimeoutMs: 100,
      platform: 'linux',
      readRecord: async () => oldRecord,
      isAlive: () => alive,
      killProcess: (_pid, signal) => {
        kills.push(signal);
        alive = false;
      },
      requestShutdown: async () => {
        throw new Error(`Unsupported runtime protocol version ${DESKTOP_PROTOCOL_VERSION}`);
      },
      pollIntervalMs: 1,
    });
    expect(result).toEqual({ graceful: false, forced: true, exited: true });
    expect(kills).toEqual(['SIGKILL']);
  });

  it.skipIf(process.platform === 'win32')(
    'rejects a retired v2 welcome while authenticating the shutdown handshake',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'ophinion-shutdown-'));
      const socketPath = join(dir, 'daemon.sock');
      const server = createServer();
      const wss = new WebSocketServer({ noServer: true });
      server.on('upgrade', (request, socket, head) => {
        wss.handleUpgrade(request, socket, head, (ws) => {
          ws.on('message', (data) => {
            const parsed = JSON.parse(String(data)) as { type?: string; requestId?: string };
            if (parsed.type !== 'runtime.hello' || typeof parsed.requestId !== 'string') return;
            ws.send(
              JSON.stringify({
                type: 'runtime.welcome',
                payload: {
                  requestId: parsed.requestId,
                  protocolVersion: RETIRED_V2_PROTOCOL_VERSION,
                  serverVersion: '0.0.0',
                  connectionId: 'legacy-connection',
                },
              }),
            );
          });
        });
      });
      const listening = Promise.withResolvers<void>();
      server.once('error', listening.reject);
      server.listen(socketPath, listening.resolve);
      await listening.promise;
      try {
        await expect(
          requestDaemonShutdown(
            { endpoint: { kind: 'unix', path: socketPath }, token: 'runtime-token' },
            { timeoutMs: 1_000 },
          ),
        ).rejects.toMatchObject({
          name: 'DaemonControlError',
          code: 'rejected',
          safeReason: 'The local daemon returned an invalid handshake.',
        });
      } finally {
        for (const client of wss.clients) client.terminate();
        const wssClosed = Promise.withResolvers<void>();
        wss.close(() => wssClosed.resolve());
        await wssClosed.promise;
        const serverClosed = Promise.withResolvers<void>();
        server.close(() => serverClosed.resolve());
        server.closeAllConnections?.();
        await serverClosed.promise;
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it('treats an already dead process as exited', async () => {
    let requested = false;
    const result = await stopExternalDaemonInstance({
      record: RECORD,
      token: 'runtime-token',
      readRecord: async () => RECORD,
      isAlive: () => false,
      requestShutdown: async () => {
        requested = true;
      },
    });
    expect(result).toEqual({ graceful: false, forced: false, exited: true });
    expect(requested).toBe(false);
  });
});
