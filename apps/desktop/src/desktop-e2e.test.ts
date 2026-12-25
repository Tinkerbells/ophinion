import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  RUNTIME_PING_TYPE,
  RUNTIME_PONG_TYPE,
  RUNTIME_PROTOCOL_VERSION,
} from '@ophinion/protocol/runtime/descriptor';
import {
  DESKTOP_BRIDGE_COMMANDS,
  WebSocketSyncHost,
  createDesktopBridgeConnection,
  type DesktopBridgeConnection,
  type DesktopBridgeEvent as ClientDesktopBridgeEvent,
  type OphinionDesktopApi,
} from '@ophinion/client/transport';
import type { DesktopBridgeEvent } from './bridge-protocol.js';
import { createDesktopConnectionProvider } from './connection.js';
import {
  stopExternalDaemonInstance,
  stopOwnedDaemonProcess,
  type StopDaemonResult,
} from './daemon/daemon-control.js';
import {
  daemonInstanceRecordPath,
  readDaemonInstanceRecord,
  type BundledDaemon,
} from './daemon/daemon-launcher.js';
import { createDaemonManager } from './daemon/daemon-manager.js';
import { createDaemonStatusReporter } from './daemon/daemon-status-reporter.js';
import { createQuitLifecycle } from './daemon/quit-lifecycle.js';
import {
  createTempDataDir,
  forceKillHandles,
  pathExists,
  removeTempDataDir,
  startTestDaemon,
  waitForCondition,
} from './daemon/daemon-test-fixtures.js';
import { createDesktopIpcRegistry, type DesktopIpcRegistry } from './desktop-ipc.js';
import { createDesktopStatusStore } from './desktop-status.js';

const handles: BundledDaemon[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await forceKillHandles(handles.splice(0));
  await Promise.all(dirs.splice(0).map((dir) => removeTempDataDir(dir)));
});

const WAIT_TIMEOUT_MS = 10_000;

function createWindowBridge(registry: DesktopIpcRegistry): {
  api: OphinionDesktopApi;
  dispose(): void;
} {
  const listeners = new Set<(event: ClientDesktopBridgeEvent) => void>();
  const handle = registry.registerWindow({
    webContentsId: 1,
    sendEvent: (event: DesktopBridgeEvent) => {
      for (const listener of [...listeners]) listener(event);
    },
  });
  return {
    api: {
      invoke: (command, payload) => registry.invoke(1, command, payload),
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    dispose() {
      handle.dispose();
      listeners.clear();
    },
  };
}

async function runDesktopBridgePass(): Promise<void> {
  const dataDir = await createTempDataDir();
  dirs.push(dataDir);
  const provider = createDesktopConnectionProvider({ dataDir });
  const statusStore = createDesktopStatusStore({ state: 'starting', ownership: 'none' });
  const reporter = createDaemonStatusReporter(statusStore);
  const startedDaemons: BundledDaemon[] = [];
  let stopResult: StopDaemonResult | null = null;

  const manager = createDaemonManager({
    dataDir,
    deadlineMs: 5_000,
    status: reporter,
    readLiveInstance: provider.readLiveInstance,
    readToken: provider.readToken,
    startBundled: async () => {
      const daemon = await startTestDaemon(dataDir);
      startedDaemons.push(daemon.handle);
      handles.push(daemon.handle);
      return daemon.handle;
    },
    stopOwnedProcess: async (input) => {
      stopResult = await stopOwnedDaemonProcess(input);
      return stopResult;
    },
    stopExternalManaged: async (input) =>
      await stopExternalDaemonInstance({
        record: input.record,
        token: input.token,
        readRecord: () => readDaemonInstanceRecord(dataDir),
        ...(input.deadlineMs !== undefined ? { deadlineMs: input.deadlineMs } : {}),
      }),
  });

  const registry = createDesktopIpcRegistry({
    getStatus: () => statusStore.get(),
    getConnection: async () => {
      const connection = await provider.getConnection();
      return { endpoint: connection.endpoint, token: connection.token };
    },
  });
  const windowBridge = createWindowBridge(registry);
  let connection: DesktopBridgeConnection | null = null;
  let host: WebSocketSyncHost | null = null;

  try {
    const session = await manager.start();
    expect(session.ownership).toBe('owned');
    expect(statusStore.get()).toEqual({ state: 'running', ownership: 'owned' });
    const daemonHandle = startedDaemons[0];
    if (daemonHandle === undefined) throw new Error('The bundled daemon was not started');

    const record = await readDaemonInstanceRecord(dataDir);
    expect(record).toMatchObject({
      pid: session.identity.pid,
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
      desktopManaged: true,
    });
    expect(record?.endpoint).toEqual(session.record.endpoint);
    const lockPath = path.join(dataDir, 'runtime', 'instance.lock');
    const socketPath =
      session.record.endpoint.kind === 'unix' ? session.record.endpoint.path : null;
    expect(await pathExists(lockPath)).toBe(true);
    if (socketPath !== null) expect(await pathExists(socketPath)).toBe(true);

    connection = await createDesktopBridgeConnection(windowBridge.api);
    expect(connection.endpoint).toEqual(session.record.endpoint);
    expect(await windowBridge.api.invoke(DESKTOP_BRIDGE_COMMANDS.statusGet)).toEqual({
      state: 'running',
      ownership: 'owned',
    });

    host = new WebSocketSyncHost({
      desktopBridge: connection.channel,
      token: connection.token,
      clientId: 'desktop-e2e',
      requestTimeoutMs: 5_000,
      backoff: { initialMs: 20, maxMs: 100 },
    });
    await waitForCondition(
      () => host?.status === 'connected' || host?.status === 'closed',
      WAIT_TIMEOUT_MS,
      25,
    );
    expect(host.status).toBe('connected');

    const sentAt = new Date().toISOString();
    const pong = await host.request({ type: RUNTIME_PING_TYPE, sentAt }, RUNTIME_PONG_TYPE, {
      timeout: 5_000,
    });
    expect(pong).toMatchObject({
      sentAt,
      receivedAt: expect.any(String),
    });

    const graph = await host.request(
      {
        type: 'learning.graph.sync.request',
        args: {},
        subscribe: {},
      },
      'learning.graph.sync.response',
      { timeout: 5_000 },
    );
    expect(graph).toMatchObject({
      error: null,
      subscriptionId: expect.any(String),
      snapshot: { items: [] },
    });

    const exits: number[] = [];
    const lifecycle = createQuitLifecycle({
      app: {
        exit(code) {
          exits.push(code);
        },
      },
      closeTransportSessions: () => {
        host?.dispose();
        connection?.dispose();
        registry.closeAll();
      },
      stopOwnedDaemon: () => manager.stopOwned(),
    });
    lifecycle.handleBeforeQuit({ preventDefault: () => undefined });
    await lifecycle.whenComplete();

    expect(exits).toEqual([0]);
    expect(host.status).toBe('closed');
    expect(stopResult).toEqual({ graceful: true, forced: false, exited: true });
    expect(manager.getSession()).toBeNull();
    expect(daemonHandle.hasExited()).toBe(true);
    expect(statusStore.get()).toEqual({ state: 'stopped', ownership: 'none' });
    await waitForCondition(async () => {
      if (await pathExists(daemonInstanceRecordPath(dataDir))) return false;
      if (await pathExists(lockPath)) return false;
      if (socketPath !== null && (await pathExists(socketPath))) return false;
      return true;
    });
    expect(await pathExists(daemonInstanceRecordPath(dataDir))).toBe(false);
    expect(await pathExists(lockPath)).toBe(false);
    if (socketPath !== null) expect(await pathExists(socketPath)).toBe(false);
  } finally {
    host?.dispose();
    connection?.dispose();
    windowBridge.dispose();
    registry.closeAll();
  }
}

describe('desktop end-to-end over the IPC bridge', () => {
  it.each([1, 2, 3])(
    'connects the real client host through the bridge, requests, and quits cleanly (pass %i)',
    async () => {
      await runDesktopBridgePass();
    },
    30_000,
  );
});
