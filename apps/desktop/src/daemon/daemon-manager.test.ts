import { describe, expect, it } from 'vitest';
import { DESKTOP_PROTOCOL_VERSION } from '../bridge-protocol.js';
import type { InstanceRecord } from '../connection.js';
import type { DaemonShutdownTarget, StopDaemonResult } from './daemon-control.js';
import { DaemonIdentityChangedError, DaemonStopError } from './daemon-control.js';
import type { BundledDaemon, DaemonExitInfo } from './daemon-launcher.js';
import {
  createDaemonManager,
  DaemonStartCancelledError,
  decideDaemonStartup,
  decideDaemonStop,
  IncompatibleDaemonError,
  OwnedDaemonExitedError,
  type StopExternalManagedInput,
} from './daemon-manager.js';
import type { DaemonStatusSink } from './daemon-status-reporter.js';

const ENDPOINT = { kind: 'unix' as const, path: '/data/runtime/daemon.sock' };
const RETIRED_V2_PROTOCOL_VERSION = 2;

function record(overrides: Partial<InstanceRecord> = {}): InstanceRecord {
  return {
    pid: 4100,
    startedAt: '2026-01-01T00:00:00.000Z',
    endpoint: ENDPOINT,
    protocolVersion: DESKTOP_PROTOCOL_VERSION,
    serverVersion: '0.0.0',
    desktopManaged: false,
    ...overrides,
  };
}

interface StatusEvent {
  readonly kind: string;
  readonly args: readonly unknown[];
}

function createStatusRecorder(): { events: StatusEvent[]; sink: DaemonStatusSink } {
  const events: StatusEvent[] = [];
  const sink: DaemonStatusSink = {
    starting: (...args) => events.push({ kind: 'starting', args }),
    running: (...args) => events.push({ kind: 'running', args }),
    stopped: (...args) => events.push({ kind: 'stopped', args }),
    errored: (...args) => events.push({ kind: 'errored', args }),
  };
  return { events, sink };
}

function createFakeBundledDaemon(ownedRecord: InstanceRecord) {
  let exited = false;
  const listeners = new Set<(info: DaemonExitInfo) => void>();
  const handle: BundledDaemon = {
    pid: ownedRecord.pid,
    identity: { pid: ownedRecord.pid, startedAt: ownedRecord.startedAt },
    record: ownedRecord,
    endpoint: ownedRecord.endpoint,
    hasExited: () => exited,
    waitForExit: async () => exited,
    kill() {
      exited = true;
    },
    onExit(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return {
    handle,
    markExited() {
      exited = true;
      for (const listener of [...listeners]) listener({ code: 1, signal: null });
    },
    reset() {
      exited = false;
      listeners.clear();
    },
    listenerCount: () => listeners.size,
  };
}

function createHarness(initialLive: InstanceRecord | null) {
  let live: InstanceRecord | null = initialLive;
  let token = 'runtime-token';
  let tokenError: unknown;
  const status = createStatusRecorder();
  const calls = {
    startBundled: 0,
    stopOwnedProcess: [] as Array<{
      process: BundledDaemon;
      connection: DaemonShutdownTarget | null;
      deadlineMs?: number;
    }>,
    stopExternalManaged: [] as StopExternalManagedInput[],
  };
  const ownedRecord = record({
    pid: 5000,
    startedAt: '2026-02-02T00:00:00.000Z',
    desktopManaged: true,
  });
  const fakeBundled = createFakeBundledDaemon(ownedRecord);
  let stopOwnedResult: StopDaemonResult = { graceful: true, forced: false, exited: true };
  let stopExternalResult: StopDaemonResult = { graceful: true, forced: false, exited: true };
  const manager = createDaemonManager({
    dataDir: '/data',
    supportedProtocolVersion: DESKTOP_PROTOCOL_VERSION,
    status: status.sink,
    readLiveInstance: async () => live,
    readToken: async () => {
      if (tokenError !== undefined) throw tokenError;
      return token;
    },
    startBundled: async () => {
      calls.startBundled += 1;
      fakeBundled.reset();
      return fakeBundled.handle;
    },
    stopOwnedProcess: async (input) => {
      calls.stopOwnedProcess.push(input);
      if (stopOwnedResult.exited) fakeBundled.handle.kill();
      return stopOwnedResult;
    },
    stopExternalManaged: async (input) => {
      calls.stopExternalManaged.push(input);
      return stopExternalResult;
    },
  });
  return {
    manager,
    status,
    calls,
    fakeBundled,
    ownedRecord,
    setLive(value: InstanceRecord | null) {
      live = value;
    },
    setToken(value: string) {
      token = value;
    },
    failToken(error: unknown) {
      tokenError = error;
    },
    setStopOwnedResult(result: StopDaemonResult) {
      stopOwnedResult = result;
    },
    setStopExternalResult(result: StopDaemonResult) {
      stopExternalResult = result;
    },
  };
}

describe('daemon startup decisions', () => {
  it('classifies every live-record branch', () => {
    expect(decideDaemonStartup(null, DESKTOP_PROTOCOL_VERSION)).toEqual({ kind: 'start' });
    expect(decideDaemonStartup(record(), DESKTOP_PROTOCOL_VERSION)).toEqual({
      kind: 'attach',
      record: record(),
    });
    expect(
      decideDaemonStartup(
        record({ protocolVersion: RETIRED_V2_PROTOCOL_VERSION, desktopManaged: false }),
        DESKTOP_PROTOCOL_VERSION,
      ),
    ).toEqual({
      kind: 'incompatible',
      record: record({ protocolVersion: RETIRED_V2_PROTOCOL_VERSION, desktopManaged: false }),
    });
    expect(
      decideDaemonStartup(
        record({ protocolVersion: RETIRED_V2_PROTOCOL_VERSION, desktopManaged: true }),
        DESKTOP_PROTOCOL_VERSION,
      ),
    ).toEqual({
      kind: 'replace-managed',
      record: record({ protocolVersion: RETIRED_V2_PROTOCOL_VERSION, desktopManaged: true }),
    });
  });

  it('classifies stop safety by captured identity', () => {
    const captured = { pid: 4100, startedAt: '2026-01-01T00:00:00.000Z' };
    expect(decideDaemonStop(captured, null)).toBe('already-gone');
    expect(decideDaemonStop(captured, record())).toBe('stop');
    expect(decideDaemonStop(captured, record({ pid: 9999 }))).toBe('identity-changed');
    expect(decideDaemonStop(captured, record({ startedAt: '2026-03-03T00:00:00.000Z' }))).toBe(
      'identity-changed',
    );
  });
});

describe('daemon manager decisions', () => {
  it('starts the bundled daemon when none is live and tracks captured identity', async () => {
    const harness = createHarness(null);
    const session = await harness.manager.start();

    expect(session.ownership).toBe('owned');
    expect(session.identity).toEqual({ pid: 5000, startedAt: '2026-02-02T00:00:00.000Z' });
    expect(harness.calls.startBundled).toBe(1);
    expect(harness.status.events).toEqual([
      { kind: 'starting', args: ['none'] },
      { kind: 'running', args: ['owned'] },
    ]);
  });

  it('attaches to a compatible live daemon without ownership or starting another', async () => {
    const live = record();
    const harness = createHarness(live);
    const session = await harness.manager.start();

    expect(session.ownership).toBe('attached');
    expect(session.identity).toEqual({ pid: live.pid, startedAt: live.startedAt });
    expect(harness.calls.startBundled).toBe(0);
    expect(harness.status.events).toEqual([
      { kind: 'starting', args: ['none'] },
      { kind: 'running', args: ['attached'] },
    ]);
    await expect(harness.manager.stopOwned()).resolves.toBeNull();
    expect(harness.calls.stopOwnedProcess).toEqual([]);
  });

  it('reports an incompatible non-managed daemon without stopping it', async () => {
    const live = record({
      protocolVersion: RETIRED_V2_PROTOCOL_VERSION,
      desktopManaged: false,
    });
    const harness = createHarness(live);
    const error = await harness.manager.start().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(IncompatibleDaemonError);
    expect(harness.calls.startBundled).toBe(0);
    expect(harness.calls.stopExternalManaged).toEqual([]);
    expect(harness.status.events.at(-1)).toEqual({
      kind: 'errored',
      args: ['none', error],
    });
    expect((error as IncompatibleDaemonError).safeReason).toBe(
      'The local daemon uses an incompatible protocol version.',
    );
  });

  it('replaces an incompatible desktop-managed daemon and starts the bundled one', async () => {
    const incompatible = record({
      protocolVersion: RETIRED_V2_PROTOCOL_VERSION,
      desktopManaged: true,
    });
    const harness = createHarness(incompatible);
    // The first start() loop sees the incompatible record, replaceManaged re-reads it, stops it,
    // then the next iteration re-reads the live state.
    const readCount = { value: 0 };
    const manager = createDaemonManager({
      dataDir: '/data',
      supportedProtocolVersion: DESKTOP_PROTOCOL_VERSION,
      status: harness.status.sink,
      readLiveInstance: async () => {
        readCount.value += 1;
        if (readCount.value >= 3) return null;
        return incompatible;
      },
      readToken: async () => 'runtime-token',
      startBundled: async () => {
        harness.calls.startBundled += 1;
        return harness.fakeBundled.handle;
      },
      stopOwnedProcess: async (input) => {
        harness.calls.stopOwnedProcess.push(input);
        return { graceful: true, forced: false, exited: true };
      },
      stopExternalManaged: async (input) => {
        harness.calls.stopExternalManaged.push(input);
        return { graceful: true, forced: false, exited: true };
      },
    });

    const session = await manager.start();
    expect(session.ownership).toBe('owned');
    expect(harness.calls.stopExternalManaged).toEqual([
      { record: incompatible, token: 'runtime-token' },
    ]);
    expect(harness.calls.startBundled).toBe(1);
    expect(harness.status.events.at(-1)).toEqual({ kind: 'running', args: ['owned'] });
  });

  it('refuses replacement when the managed daemon identity changed before stopping', async () => {
    const first = record({
      protocolVersion: RETIRED_V2_PROTOCOL_VERSION,
      desktopManaged: true,
    });
    const second = record({
      protocolVersion: RETIRED_V2_PROTOCOL_VERSION,
      desktopManaged: true,
      pid: 9999,
      startedAt: '2026-04-04T00:00:00.000Z',
    });
    let reads = 0;
    const status = createStatusRecorder();
    const stopExternal: StopExternalManagedInput[] = [];
    const manager = createDaemonManager({
      dataDir: '/data',
      status: status.sink,
      readLiveInstance: async () => {
        reads += 1;
        return reads === 1 ? first : second;
      },
      readToken: async () => 'runtime-token',
      startBundled: async () => {
        throw new Error('should not start');
      },
      stopOwnedProcess: async () => ({ graceful: true, forced: false, exited: true }),
      stopExternalManaged: async (input) => {
        stopExternal.push(input);
        return { graceful: true, forced: false, exited: true };
      },
    });

    const error = await manager.start().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DaemonIdentityChangedError);
    expect(stopExternal).toEqual([]);
    expect(status.events.at(-1)).toEqual({ kind: 'errored', args: ['none', error] });
  });

  it('refuses a stale-identity stop for an owned daemon', async () => {
    const harness = createHarness(null);
    await harness.manager.start();
    harness.setLive(record({ pid: 7777, startedAt: '2026-05-05T00:00:00.000Z' }));

    const error = await harness.manager.stopOwned().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DaemonIdentityChangedError);
    expect(harness.calls.stopOwnedProcess).toEqual([]);
    expect(harness.status.events.at(-1)).toEqual({ kind: 'errored', args: ['none', error] });
  });

  it('stops the owned daemon with its captured token and clears the session', async () => {
    const harness = createHarness(null);
    await harness.manager.start();
    harness.setLive(harness.ownedRecord);

    const result = await harness.manager.stopOwned();
    expect(result).toEqual({ graceful: true, forced: false, exited: true });
    expect(harness.calls.stopOwnedProcess).toHaveLength(1);
    expect(harness.calls.stopOwnedProcess[0]).toMatchObject({
      connection: { endpoint: ENDPOINT, token: 'runtime-token' },
    });
    expect(harness.manager.getSession()).toBeNull();
    expect(harness.fakeBundled.listenerCount()).toBe(0);
    expect(harness.status.events.at(-1)).toEqual({ kind: 'stopped', args: ['none'] });
  });

  it('forces the owned daemon when the token cannot be read and reports a failed stop', async () => {
    const harness = createHarness(null);
    await harness.manager.start();
    harness.setLive(harness.ownedRecord);
    harness.failToken(new Error('token file unreadable'));
    harness.setStopOwnedResult({ graceful: false, forced: true, exited: true });

    const result = await harness.manager.stopOwned();
    expect(result).toEqual({ graceful: false, forced: true, exited: true });
    expect(harness.calls.stopOwnedProcess[0]?.connection).toBeNull();

    const failing = createHarness(null);
    await failing.manager.start();
    failing.setLive(failing.ownedRecord);
    failing.setStopOwnedResult({ graceful: false, forced: true, exited: false });
    const error = await failing.manager.stopOwned().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DaemonStopError);
    expect(failing.status.events.at(-1)).toEqual({ kind: 'errored', args: ['none', error] });
  });

  it('reports an owned daemon that has already exited instead of a running session', async () => {
    const alreadyExited = record({
      pid: 6000,
      startedAt: '2026-06-06T00:00:00.000Z',
      desktopManaged: true,
    });
    const status = createStatusRecorder();
    const handle = createFakeBundledDaemon(alreadyExited).handle;
    handle.hasExited = () => true;
    let startCount = 0;
    const manager = createDaemonManager({
      dataDir: '/data',
      supportedProtocolVersion: DESKTOP_PROTOCOL_VERSION,
      status: status.sink,
      readLiveInstance: async () => null,
      readToken: async () => 'runtime-token',
      startBundled: async () => {
        startCount += 1;
        return handle;
      },
      stopOwnedProcess: async () => ({ graceful: true, forced: false, exited: true }),
      stopExternalManaged: async () => ({ graceful: true, forced: false, exited: true }),
    });

    const error = await manager.start().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OwnedDaemonExitedError);
    expect(startCount).toBe(1);
    expect(manager.getSession()).toBeNull();
    expect(status.events).toEqual([
      { kind: 'starting', args: ['none'] },
      { kind: 'errored', args: ['none', error] },
    ]);
  });

  it('cancels an in-flight start when stopOwned is requested', async () => {
    const status = createStatusRecorder();
    const entered = Promise.withResolvers<AbortSignal | undefined>();
    const startGate = Promise.withResolvers<BundledDaemon>();
    let stopCalls = 0;
    const manager = createDaemonManager({
      dataDir: '/data',
      supportedProtocolVersion: DESKTOP_PROTOCOL_VERSION,
      status: status.sink,
      readLiveInstance: async () => null,
      readToken: async () => 'runtime-token',
      startBundled: async (signal) => {
        entered.resolve(signal);
        signal?.addEventListener('abort', () => startGate.reject(new Error('aborted')));
        return await startGate.promise;
      },
      stopOwnedProcess: async () => {
        stopCalls += 1;
        return { graceful: false, forced: true, exited: true };
      },
      stopExternalManaged: async () => ({ graceful: true, forced: false, exited: true }),
    });

    const starting = manager.start().catch((caught: unknown) => caught);
    const signal = await entered.promise;
    expect(signal?.aborted).toBe(false);
    await expect(manager.stopOwned()).resolves.toBeNull();
    expect(signal?.aborted).toBe(true);
    expect(await starting).toBeInstanceOf(DaemonStartCancelledError);
    expect(manager.getSession()).toBeNull();
    expect(stopCalls).toBe(0);
    expect(status.events.at(-1)).toEqual({ kind: 'stopped', args: ['none'] });
  });

  it('reaps a daemon handle that resolves after start cancellation', async () => {
    const status = createStatusRecorder();
    const ownedRecord = record({
      pid: 6100,
      startedAt: '2026-07-07T00:00:00.000Z',
      desktopManaged: true,
    });
    const fake = createFakeBundledDaemon(ownedRecord);
    const entered = Promise.withResolvers<void>();
    const startGate = Promise.withResolvers<BundledDaemon>();
    const stopped: Array<{ process: BundledDaemon; connection: DaemonShutdownTarget | null }> = [];
    const manager = createDaemonManager({
      dataDir: '/data',
      supportedProtocolVersion: DESKTOP_PROTOCOL_VERSION,
      status: status.sink,
      readLiveInstance: async () => null,
      readToken: async () => 'runtime-token',
      startBundled: async (signal) => {
        expect(signal).toBeDefined();
        entered.resolve();
        return await startGate.promise;
      },
      stopOwnedProcess: async (input) => {
        stopped.push({ process: input.process, connection: input.connection });
        input.process.kill();
        return { graceful: false, forced: true, exited: true };
      },
      stopExternalManaged: async () => ({ graceful: true, forced: false, exited: true }),
    });

    const starting = manager.start().catch((caught: unknown) => caught);
    await entered.promise;
    const stopping = manager.stopOwned();
    startGate.resolve(fake.handle);
    await expect(stopping).resolves.toBeNull();
    expect(await starting).toBeInstanceOf(DaemonStartCancelledError);
    expect(stopped).toEqual([{ process: fake.handle, connection: null }]);
    expect(fake.handle.hasExited()).toBe(true);
    expect(manager.getSession()).toBeNull();
    expect(status.events.at(-1)).toEqual({ kind: 'stopped', args: ['none'] });
  });

  it('reports unexpected owned exit and recovers on a later start', async () => {
    const harness = createHarness(null);
    await harness.manager.start();
    harness.fakeBundled.markExited();
    expect(harness.manager.getSession()).toBeNull();
    const exitEvent = harness.status.events.at(-1);
    expect(exitEvent).toEqual({
      kind: 'errored',
      args: ['none', expect.any(OwnedDaemonExitedError)],
    });

    await harness.manager.start();
    expect(harness.calls.startBundled).toBe(2);
    expect(harness.status.events.at(-1)).toEqual({ kind: 'running', args: ['owned'] });
  });
});
