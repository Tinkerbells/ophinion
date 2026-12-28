import { readFile, writeFile } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { DESKTOP_PROTOCOL_VERSION, type DesktopStatus } from '../bridge-protocol.js';
import { createDesktopConnectionProvider, type InstanceRecord } from '../connection.js';
import {
  requestDaemonShutdown,
  stopExternalDaemonInstance,
  stopOwnedDaemonProcess,
  type StopDaemonResult,
} from './daemon-control.js';
import {
  daemonInstanceRecordPath,
  readDaemonInstanceRecord,
  type BundledDaemon,
} from './daemon-launcher.js';
import { createDaemonManager } from './daemon-manager.js';
import type { DaemonStatusSink } from './daemon-status-reporter.js';
import { createQuitLifecycle } from './quit-lifecycle.js';
import {
  createTempDataDir,
  forceKillHandles,
  pathExists,
  removeTempDataDir,
  startTestDaemon,
  waitForCondition,
  type TestDaemon,
} from './daemon-test-fixtures.js';

const handles: BundledDaemon[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await forceKillHandles(handles.splice(0));
  await Promise.all(dirs.splice(0).map((dir) => removeTempDataDir(dir)));
});

interface StatusEvent {
  readonly kind: string;
  readonly args: readonly unknown[];
}

function createStatusRecorder(): {
  events: StatusEvent[];
  statuses: DesktopStatus[];
  sink: DaemonStatusSink;
} {
  const events: StatusEvent[] = [];
  const statuses: DesktopStatus[] = [];
  const sink: DaemonStatusSink = {
    starting: (...args) => events.push({ kind: 'starting', args }),
    running: (ownership) => {
      statuses.push({ state: 'running', ownership });
      events.push({ kind: 'running', args: [ownership] });
    },
    stopped: (...args) => events.push({ kind: 'stopped', args }),
    errored: (...args) => events.push({ kind: 'errored', args }),
  };
  return { events, statuses, sink };
}

function createRealManager(
  dataDir: string,
  overrides: {
    startBundled?: () => Promise<BundledDaemon>;
    deadlineMs?: number;
  } = {},
) {
  const provider = createDesktopConnectionProvider({ dataDir });
  const status = createStatusRecorder();
  let stopResult: StopDaemonResult | null = null;
  const manager = createDaemonManager({
    dataDir,
    ...(overrides.deadlineMs !== undefined ? { deadlineMs: overrides.deadlineMs } : {}),
    status: status.sink,
    readLiveInstance: provider.readLiveInstance,
    readToken: provider.readToken,
    startBundled:
      overrides.startBundled ??
      (async () => {
        const daemon = await startTestDaemon(dataDir);
        handles.push(daemon.handle);
        return daemon.handle;
      }),
    stopOwnedProcess: async (input) => {
      const result = await stopOwnedDaemonProcess(input);
      stopResult = result;
      return result;
    },
    stopExternalManaged: async (input) =>
      await stopExternalDaemonInstance({
        record: input.record,
        token: input.token,
        readRecord: () => readDaemonInstanceRecord(dataDir),
        ...(input.deadlineMs !== undefined ? { deadlineMs: input.deadlineMs } : {}),
      }),
  });
  return { manager, provider, status, getStopResult: () => stopResult };
}

async function shutdownDaemon(daemon: TestDaemon): Promise<void> {
  if (daemon.handle.hasExited()) return;
  const token = await daemon.readToken();
  await requestDaemonShutdown({ endpoint: daemon.endpoint, token }).catch(() => undefined);
  if (!(await daemon.handle.waitForExit(7_000))) {
    daemon.handle.kill('SIGKILL');
    await daemon.handle.waitForExit(3_000);
  }
}

describe('desktop daemon lifecycle with a real daemon', () => {
  it('attaches to a compatible live daemon from a real instance record without ownership', async () => {
    const dataDir = await createTempDataDir();
    dirs.push(dataDir);
    const external = await startTestDaemon(dataDir);
    handles.push(external.handle);
    const { manager, status } = createRealManager(dataDir, {
      startBundled: async () => {
        throw new Error('attached mode must not start a second daemon');
      },
    });

    const session = await manager.start();
    expect(session.ownership).toBe('attached');
    expect(session.identity).toEqual(external.handle.identity);
    expect(session.record).toMatchObject({
      pid: external.handle.pid,
      startedAt: external.handle.record.startedAt,
      desktopManaged: true,
    });
    expect(status.events).toEqual([
      { kind: 'starting', args: ['none'] },
      { kind: 'running', args: ['attached'] },
    ]);

    await expect(manager.stopOwned()).resolves.toBeNull();
    expect(external.handle.hasExited()).toBe(false);
    expect(await pathExists(daemonInstanceRecordPath(dataDir))).toBe(true);
    await shutdownDaemon(external);
  }, 20_000);

  it('replaces a real lingering desktop-managed daemon with an incompatible record', async () => {
    const dataDir = await createTempDataDir();
    dirs.push(dataDir);
    const old = await startTestDaemon(dataDir);
    handles.push(old.handle);
    const recordPath = daemonInstanceRecordPath(dataDir);
    const stored = JSON.parse(await readFile(recordPath, 'utf8')) as InstanceRecord;
    await writeFile(
      recordPath,
      `${JSON.stringify({ ...stored, protocolVersion: DESKTOP_PROTOCOL_VERSION - 1, desktopManaged: true })}\n`,
      'utf8',
    );

    const replacementHandles: BundledDaemon[] = [];
    const { manager, status } = createRealManager(dataDir, {
      deadlineMs: 5_000,
      startBundled: async () => {
        const replacement = await startTestDaemon(dataDir);
        handles.push(replacement.handle);
        replacementHandles.push(replacement.handle);
        return replacement.handle;
      },
    });

    const session = await manager.start();
    expect(session.ownership).toBe('owned');
    expect(old.handle.hasExited()).toBe(true);
    const newHandle = replacementHandles[0];
    expect(newHandle).toBeDefined();
    if (newHandle === undefined) throw new Error('Replacement daemon was not started');
    expect(newHandle.pid).not.toBe(old.handle.pid);
    expect(session.identity).toEqual(newHandle.identity);
    expect(status.events.at(-1)).toEqual({ kind: 'running', args: ['owned'] });
    const currentRecord = await readDaemonInstanceRecord(dataDir);
    expect(currentRecord).toMatchObject({
      pid: newHandle.pid,
      protocolVersion: DESKTOP_PROTOCOL_VERSION,
      desktopManaged: true,
    });

    const result = await manager.stopOwned();
    expect(result).toEqual({ graceful: true, forced: false, exited: true });
    await waitForCondition(async () => !(await pathExists(recordPath)));
  }, 20_000);

  it('refuses a live non-managed daemon with an older protocol record and leaves it running', async () => {
    const dataDir = await createTempDataDir();
    dirs.push(dataDir);
    const external = await startTestDaemon(dataDir);
    handles.push(external.handle);
    const recordPath = daemonInstanceRecordPath(dataDir);
    const stored = JSON.parse(await readFile(recordPath, 'utf8')) as InstanceRecord;
    await writeFile(
      recordPath,
      `${JSON.stringify({ ...stored, protocolVersion: DESKTOP_PROTOCOL_VERSION - 1, desktopManaged: false })}\n`,
      'utf8',
    );
    const { manager } = createRealManager(dataDir, {
      startBundled: async () => {
        throw new Error('an incompatible external daemon must not be replaced');
      },
    });

    await expect(manager.start()).rejects.toMatchObject({
      name: 'IncompatibleDaemonError',
      safeReason: 'The local daemon uses an incompatible protocol version.',
    });
    expect(external.handle.hasExited()).toBe(false);
    await shutdownDaemon(external);
  }, 20_000);

  it('stops the owned daemon gracefully during quit and removes its instance record', async () => {
    const dataDir = await createTempDataDir();
    dirs.push(dataDir);
    const { manager, status, getStopResult } = createRealManager(dataDir);
    const session = await manager.start();
    expect(session.ownership).toBe('owned');

    const exits: number[] = [];
    let closeCalls = 0;
    const lifecycle = createQuitLifecycle({
      app: {
        exit(code) {
          exits.push(code);
        },
      },
      closeTransportSessions: () => {
        closeCalls += 1;
      },
      stopOwnedDaemon: () => manager.stopOwned(),
    });
    lifecycle.handleBeforeQuit({ preventDefault: () => undefined });
    await lifecycle.whenComplete();

    expect(exits).toEqual([0]);
    expect(closeCalls).toBe(1);
    expect(getStopResult()).toEqual({ graceful: true, forced: false, exited: true });
    expect(manager.getSession()).toBeNull();
    const recordPath = daemonInstanceRecordPath(dataDir);
    await waitForCondition(async () => !(await pathExists(recordPath)));
    expect(status.events.at(-1)).toEqual({ kind: 'stopped', args: ['none'] });
    expect(status.statuses).toEqual([{ state: 'running', ownership: 'owned' }]);
  }, 20_000);

  it('force-terminates a real daemon that ignores the graceful shutdown request', async () => {
    const dataDir = await createTempDataDir();
    dirs.push(dataDir);
    const daemon = await startTestDaemon(dataDir);
    handles.push(daemon.handle);
    const token = await daemon.readToken();

    const result = await stopOwnedDaemonProcess({
      process: daemon.handle,
      connection: { endpoint: daemon.endpoint, token },
      deadlineMs: 250,
      forceExitTimeoutMs: 5_000,
      platform: process.platform,
      requestShutdown: async () => undefined,
    });

    expect(result).toEqual({ graceful: false, forced: true, exited: true });
    expect(daemon.handle.hasExited()).toBe(true);
  }, 20_000);

  it('keeps an attached real daemon running during quit', async () => {
    const dataDir = await createTempDataDir();
    dirs.push(dataDir);
    const external = await startTestDaemon(dataDir);
    handles.push(external.handle);
    const { manager } = createRealManager(dataDir, {
      startBundled: async () => {
        throw new Error('attached mode must not start a second daemon');
      },
    });
    const session = await manager.start();
    expect(session.ownership).toBe('attached');

    const exits: number[] = [];
    let closeCalls = 0;
    const lifecycle = createQuitLifecycle({
      app: {
        exit(code) {
          exits.push(code);
        },
      },
      closeTransportSessions: () => {
        closeCalls += 1;
      },
      stopOwnedDaemon: () => manager.stopOwned(),
    });
    lifecycle.handleBeforeQuit({ preventDefault: () => undefined });
    await lifecycle.whenComplete();

    expect(exits).toEqual([0]);
    expect(closeCalls).toBe(1);
    expect(external.handle.hasExited()).toBe(false);
    expect(await pathExists(daemonInstanceRecordPath(dataDir))).toBe(true);
    await shutdownDaemon(external);
  }, 20_000);
});
