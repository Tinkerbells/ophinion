import { describe, expect, it } from 'vitest';
import type { InstanceRecord } from '../connection.js';
import {
  DaemonIdentityChangedError,
  stopExternalDaemonInstance,
  stopOwnedDaemonProcess,
  type DaemonShutdownTarget,
  type OwnedDaemonProcess,
} from './daemon-control.js';

const ENDPOINT = { kind: 'unix' as const, path: '/data/runtime/daemon.sock' };
const TARGET: DaemonShutdownTarget = { endpoint: ENDPOINT, token: 'runtime-token' };
const RECORD: InstanceRecord = {
  pid: 4242,
  startedAt: '2026-01-01T00:00:00.000Z',
  endpoint: ENDPOINT,
  protocolVersion: 2,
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
