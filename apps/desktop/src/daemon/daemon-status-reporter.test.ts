import { describe, expect, it } from 'vitest';
import { DESKTOP_PROTOCOL_VERSION, type DesktopStatus } from '../bridge-protocol.js';
import { DesktopConnectionError, type InstanceRecord } from '../connection.js';
import { createDesktopIpcRegistry } from '../desktop-ipc.js';
import { createDesktopStatusStore } from '../desktop-status.js';
import type { StopDaemonResult } from './daemon-control.js';
import type { BundledDaemon, DaemonExitInfo } from './daemon-launcher.js';
import { createDaemonManager } from './daemon-manager.js';
import {
  createDaemonStatusReporter,
  safeDaemonStatusReason,
  type DaemonStatusSink,
} from './daemon-status-reporter.js';

describe('safe daemon status reasons', () => {
  it('uses bounded messages from known errors', () => {
    expect(
      safeDaemonStatusReason(
        new DesktopConnectionError('unavailable', 'The local daemon is not running.'),
      ),
    ).toBe('The local daemon is not running.');
    expect(
      safeDaemonStatusReason({ safeReason: 'The local daemon exited before becoming ready.' }),
    ).toBe('The local daemon exited before becoming ready.');
  });

  it('never exposes arbitrary error text, tokens or stack traces', () => {
    const rawError = new Error('connect failed token=super-secret\n    at Object.<anonymous>');
    const reason = safeDaemonStatusReason(rawError);
    expect(reason).toBe('The local daemon is unavailable.');
    expect(reason).not.toContain('super-secret');
    expect(reason).not.toMatch(/\n|\bat\s/u);

    const leakedSafeReason = {
      safeReason: 'Shutdown rejected token=super-secret\n    at run (/app/main.cjs:1:1)',
    };
    const sanitized = safeDaemonStatusReason(leakedSafeReason);
    expect(sanitized).toBe('Shutdown rejected [redacted]');
    expect(sanitized).not.toContain('super-secret');
    expect(sanitized).not.toMatch(/\n|\bat\s/u);

    const opaque = safeDaemonStatusReason({
      safeReason: `Failed with ${'a'.repeat(43)}`,
    });
    expect(opaque).not.toContain('a'.repeat(43));
    expect(opaque).toContain('[redacted]');
  });
});

describe('daemon status reporter', () => {
  it('reports every state and ownership transition to store listeners', () => {
    const store = createDesktopStatusStore({ state: 'starting', ownership: 'none' });
    const reporter = createDaemonStatusReporter(store);
    const reported: DesktopStatus[] = [];
    store.subscribe((status) => reported.push(status));

    reporter.starting('none');
    reporter.running('owned');
    reporter.errored('none', new Error('token=secret\n    at stack'));
    reporter.running('attached');
    reporter.running('owned');
    reporter.stopped('none', 'The local daemon stopped.');

    expect(reported).toEqual([
      { state: 'starting', ownership: 'none' },
      { state: 'running', ownership: 'owned' },
      { state: 'errored', ownership: 'none', reason: 'The local daemon is unavailable.' },
      { state: 'running', ownership: 'attached' },
      { state: 'running', ownership: 'owned' },
      { state: 'stopped', ownership: 'none', reason: 'The local daemon stopped.' },
    ]);
    expect(reporter.status()).toEqual(reported.at(-1));
  });

  it('sanitizes reasons passed to stopped', () => {
    const store = createDesktopStatusStore({ state: 'starting', ownership: 'none' });
    const reporter = createDaemonStatusReporter(store);
    reporter.stopped('none', 'Secret token=abc123 leaked\nstack trace');
    expect(store.get()).toEqual({
      state: 'stopped',
      ownership: 'none',
      reason: 'Secret [redacted] leaked',
    });
  });
});

const ENDPOINT = { kind: 'unix' as const, path: '/data/runtime/daemon.sock' };

function ownedRecord(pid: number): InstanceRecord {
  return {
    pid,
    startedAt: `2026-01-01T00:00:0${pid % 10}.000Z`,
    endpoint: ENDPOINT,
    protocolVersion: DESKTOP_PROTOCOL_VERSION,
    serverVersion: '0.0.0',
    desktopManaged: true,
  };
}

function fakeBundledDaemon(record: InstanceRecord) {
  let exited = false;
  const listeners = new Set<(info: DaemonExitInfo) => void>();
  const handle: BundledDaemon = {
    pid: record.pid,
    identity: { pid: record.pid, startedAt: record.startedAt },
    record,
    endpoint: record.endpoint,
    hasExited: () => exited,
    waitForExit: async () => exited,
    kill() {
      exited = true;
    },
    onExit(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    handle,
    markExited() {
      exited = true;
      for (const listener of [...listeners]) listener({ code: 1, signal: null });
    },
  };
}

describe('daemon status wired to the application window', () => {
  it('broadcasts every manager transition and keeps error reasons safe', async () => {
    const store = createDesktopStatusStore({ state: 'starting', ownership: 'none' });
    const reporter = createDaemonStatusReporter(store);
    const registry = createDesktopIpcRegistry({
      getStatus: () => store.get(),
      getConnection: async () => {
        throw new DesktopConnectionError('unavailable', 'The local daemon is not running.');
      },
    });
    store.subscribe((status) => registry.broadcastStatus(status));
    const received: DesktopStatus[] = [];
    registry.registerWindow({
      webContentsId: 7,
      sendEvent: (event) => {
        if (event.kind === 'status') received.push(event.status);
      },
    });

    let live: InstanceRecord | null = null;
    let nextPid = 5000;
    const stopResult: StopDaemonResult = { graceful: true, forced: false, exited: true };
    let bundled = fakeBundledDaemon(ownedRecord(nextPid));
    const status: DaemonStatusSink = reporter;
    const manager = createDaemonManager({
      dataDir: '/data',
      status,
      readLiveInstance: async () => live,
      readToken: async () => 'runtime-token',
      startBundled: async () => {
        nextPid += 1;
        bundled = fakeBundledDaemon(ownedRecord(nextPid));
        live = bundled.handle.record;
        return bundled.handle;
      },
      stopOwnedProcess: async () => {
        bundled.handle.kill();
        return stopResult;
      },
      stopExternalManaged: async () => ({ graceful: true, forced: false, exited: true }),
    });

    await manager.start();
    bundled.markExited();
    live = null;
    await manager.start();
    await manager.stopOwned();

    // Verify the renderer-facing status.get mirrors the latest transition as well.
    await expect(registry.invoke(7, 'desktop.status.get')).resolves.toEqual({
      state: 'stopped',
      ownership: 'none',
    });
    expect(received.map((status) => status.state)).toEqual([
      'starting',
      'running',
      'errored',
      'starting',
      'running',
      'stopped',
    ]);
    expect(received[2]).toEqual({
      state: 'errored',
      ownership: 'none',
      reason: 'The local daemon stopped unexpectedly.',
    });
    expect(received[1]).toEqual({ state: 'running', ownership: 'owned' });
    expect(received[5]).toEqual({ state: 'stopped', ownership: 'none' });
  });
});
