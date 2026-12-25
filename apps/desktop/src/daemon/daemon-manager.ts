/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef,
 * packages/desktop/src/daemon/daemon-manager.ts (daemon discovery, attach, start and
 * replacement decisions with captured instance ownership).
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { DESKTOP_PROTOCOL_VERSION } from '../bridge-protocol.js';
import type { InstanceRecord } from '../connection.js';
import {
  DaemonIdentityChangedError,
  DaemonStopError,
  type DaemonShutdownTarget,
  type StopDaemonResult,
} from './daemon-control.js';
import { sameDaemonIdentity, type DaemonIdentity } from './daemon-identity.js';
import type { BundledDaemon } from './daemon-launcher.js';
import { safeDaemonStatusReason, type DaemonStatusSink } from './daemon-status-reporter.js';

export class IncompatibleDaemonError extends Error {
  readonly safeReason = 'The local daemon uses an incompatible protocol version.';

  constructor() {
    super('The local daemon uses an incompatible protocol version.');
    this.name = 'IncompatibleDaemonError';
  }
}

export class OwnedDaemonExitedError extends Error {
  readonly safeReason = 'The local daemon stopped unexpectedly.';

  constructor() {
    super('The local daemon stopped unexpectedly.');
    this.name = 'OwnedDaemonExitedError';
  }
}

export class DaemonLifecycleError extends Error {
  readonly safeReason: string;

  constructor(safeReason: string) {
    super(safeReason);
    this.name = 'DaemonLifecycleError';
    this.safeReason = safeReason;
  }
}

export class DaemonStartCancelledError extends Error {
  readonly safeReason = 'The local daemon start was cancelled.';

  constructor() {
    super('The local daemon start was cancelled.');
    this.name = 'DaemonStartCancelledError';
  }
}

export type DaemonStartupDecision =
  | { readonly kind: 'start' }
  | { readonly kind: 'attach'; readonly record: InstanceRecord }
  | { readonly kind: 'replace-managed'; readonly record: InstanceRecord }
  | { readonly kind: 'incompatible'; readonly record: InstanceRecord };

/** Decides how the desktop host uses the live daemon record for its data directory. */
export function decideDaemonStartup(
  record: InstanceRecord | null,
  supportedProtocolVersion: number,
): DaemonStartupDecision {
  if (record === null) return { kind: 'start' };
  if (record.protocolVersion === supportedProtocolVersion) {
    return { kind: 'attach', record };
  }
  if (record.desktopManaged) {
    return { kind: 'replace-managed', record };
  }
  return { kind: 'incompatible', record };
}

export type DaemonStopDecision = 'stop' | 'already-gone' | 'identity-changed';

/** Refuses a stop when the current record names a different instance. */
export function decideDaemonStop(
  captured: DaemonIdentity,
  current: InstanceRecord | null,
): DaemonStopDecision {
  if (current === null) return 'already-gone';
  if (!sameDaemonIdentity(captured, current)) return 'identity-changed';
  return 'stop';
}

export interface DaemonSession {
  readonly ownership: 'owned' | 'attached';
  readonly identity: DaemonIdentity;
  readonly record: InstanceRecord;
}

export interface StopExternalManagedInput {
  readonly record: InstanceRecord;
  readonly token: string;
  readonly deadlineMs?: number;
}

export interface DaemonManagerDependencies {
  readonly dataDir: string;
  readonly supportedProtocolVersion?: number;
  readonly deadlineMs?: number;
  readLiveInstance(): Promise<InstanceRecord | null>;
  readToken(): Promise<string>;
  startBundled(signal?: AbortSignal): Promise<BundledDaemon>;
  stopOwnedProcess(input: {
    readonly process: BundledDaemon;
    readonly connection: DaemonShutdownTarget | null;
    readonly deadlineMs?: number;
  }): Promise<StopDaemonResult>;
  stopExternalManaged(input: StopExternalManagedInput): Promise<StopDaemonResult>;
  readonly status: DaemonStatusSink;
}

export interface DaemonManager {
  start(): Promise<DaemonSession>;
  stopOwned(): Promise<StopDaemonResult | null>;
  getSession(): DaemonSession | null;
}

interface OwnedSession {
  readonly ownership: 'owned';
  readonly identity: DaemonIdentity;
  readonly record: InstanceRecord;
  readonly handle: BundledDaemon;
  stopping: boolean;
  unsubscribe: () => void;
}

type InternalSession =
  | OwnedSession
  | {
      readonly ownership: 'attached';
      readonly identity: DaemonIdentity;
      readonly record: InstanceRecord;
    };

function isSafeError(error: unknown): error is Error & { safeReason: string } {
  if (!(error instanceof Error)) return false;
  if (!('safeReason' in error)) return false;
  const candidate = error.safeReason;
  return typeof candidate === 'string' && candidate.length > 0;
}

function toSafeError(error: unknown): Error & { safeReason: string } {
  if (isSafeError(error)) return error;
  return new DaemonLifecycleError(safeDaemonStatusReason(error));
}

function publicSession(session: InternalSession): DaemonSession {
  return {
    ownership: session.ownership,
    identity: { ...session.identity },
    record: { ...session.record },
  };
}

/**
 * Owns daemon lifecycle decisions for one data directory. Only the bundled daemon launched here
 * (or a replaced incompatible desktop-managed daemon) is ever stopped; compatible live daemons are
 * attached without ownership and incompatible non-managed daemons are left running.
 */
export function createDaemonManager(dependencies: DaemonManagerDependencies): DaemonManager {
  const supportedProtocolVersion =
    dependencies.supportedProtocolVersion ?? DESKTOP_PROTOCOL_VERSION;
  let session: InternalSession | null = null;
  let startPromise: Promise<DaemonSession> | null = null;
  let startAbort: AbortController | null = null;

  function handleOwnedExit(owned: OwnedSession): void {
    if (session !== owned) return;
    owned.unsubscribe();
    session = null;
    if (owned.stopping) return;
    dependencies.status.errored('none', new OwnedDaemonExitedError());
  }

  async function replaceManaged(record: InstanceRecord): Promise<void> {
    const current = await dependencies.readLiveInstance();
    const decision = decideDaemonStop(record, current);
    if (decision === 'already-gone') return;
    if (decision === 'identity-changed') throw new DaemonIdentityChangedError();

    let token: string;
    try {
      token = await dependencies.readToken();
    } catch (error) {
      throw toSafeError(error);
    }

    const result = await dependencies.stopExternalManaged({
      record,
      token,
      ...(dependencies.deadlineMs !== undefined ? { deadlineMs: dependencies.deadlineMs } : {}),
    });
    if (!result.exited) {
      throw new DaemonStopError('The incompatible local daemon could not be stopped.');
    }
  }

  async function rejectAbortedHandle(handle: BundledDaemon): Promise<void> {
    try {
      const result = await dependencies.stopOwnedProcess({ process: handle, connection: null });
      if (result.exited) return;
    } catch {
      // Fall through to the direct kill/reap fallback.
    }
    try {
      handle.kill(process.platform === 'win32' ? 'SIGTERM' : 'SIGKILL');
    } catch {
      // The process may already have exited.
    }
    await handle.waitForExit(5_000).catch(() => false);
  }

  async function startOwned(signal: AbortSignal): Promise<DaemonSession> {
    const handle = await dependencies.startBundled(signal);
    if (signal.aborted) {
      await rejectAbortedHandle(handle);
      throw new DaemonStartCancelledError();
    }
    if (handle.hasExited()) throw new OwnedDaemonExitedError();
    const owned: OwnedSession = {
      ownership: 'owned',
      identity: { ...handle.identity },
      record: handle.record,
      handle,
      stopping: false,
      unsubscribe: () => undefined,
    };
    owned.unsubscribe = handle.onExit(() => handleOwnedExit(owned));
    session = owned;
    if (handle.hasExited() && session === owned) {
      owned.unsubscribe();
      session = null;
      throw new OwnedDaemonExitedError();
    }
    dependencies.status.running('owned');
    return publicSession(owned);
  }

  async function runStart(signal: AbortSignal): Promise<DaemonSession> {
    dependencies.status.starting('none');
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (signal.aborted) throw new DaemonStartCancelledError();
        const live = await dependencies.readLiveInstance();
        if (signal.aborted) throw new DaemonStartCancelledError();
        const decision = decideDaemonStartup(live, supportedProtocolVersion);
        if (decision.kind === 'attach') {
          session = {
            ownership: 'attached',
            identity: { pid: decision.record.pid, startedAt: decision.record.startedAt },
            record: decision.record,
          };
          dependencies.status.running('attached');
          return publicSession(session);
        }
        if (decision.kind === 'incompatible') {
          throw new IncompatibleDaemonError();
        }
        if (decision.kind === 'replace-managed') {
          await replaceManaged(decision.record);
          continue;
        }
        return await startOwned(signal);
      }
      throw new DaemonStopError('The local daemon could not be replaced.');
    } catch (error) {
      if (signal.aborted) {
        const cancelled = new DaemonStartCancelledError();
        dependencies.status.stopped('none');
        throw cancelled;
      }
      const safe = toSafeError(error);
      dependencies.status.errored('none', safe);
      throw safe;
    }
  }

  function start(): Promise<DaemonSession> {
    if (session !== null) return Promise.resolve(publicSession(session));
    if (startPromise !== null) return startPromise;
    const abort = new AbortController();
    startAbort = abort;
    const promise = runStart(abort.signal);
    startPromise = promise;
    const cleanup = (): void => {
      if (startPromise === promise) startPromise = null;
      if (startAbort === abort) startAbort = null;
    };
    void promise.then(cleanup, cleanup);
    return promise;
  }

  async function stopOwned(): Promise<StopDaemonResult | null> {
    const pendingStart = startPromise;
    if (pendingStart !== null) {
      startAbort?.abort();
      await pendingStart.catch(() => undefined);
    }
    const currentSession = session;
    if (currentSession === null || currentSession.ownership !== 'owned') return null;
    const captured = currentSession.identity;
    const current = await dependencies.readLiveInstance();

    if (decideDaemonStop(captured, current) === 'identity-changed') {
      const error = new DaemonIdentityChangedError();
      dependencies.status.errored('none', error);
      throw error;
    }

    if (current === null && currentSession.handle.hasExited()) {
      currentSession.unsubscribe();
      session = null;
      dependencies.status.stopped('none');
      return { graceful: false, forced: false, exited: true };
    }

    currentSession.stopping = true;
    let connection: DaemonShutdownTarget | null = null;
    if (current !== null) {
      try {
        const token = await dependencies.readToken();
        connection = { endpoint: current.endpoint, token };
      } catch {
        connection = null;
      }
    }

    let result: StopDaemonResult;
    try {
      result = await dependencies.stopOwnedProcess({
        process: currentSession.handle,
        connection,
        ...(dependencies.deadlineMs !== undefined ? { deadlineMs: dependencies.deadlineMs } : {}),
      });
    } catch (error) {
      currentSession.stopping = false;
      const safe = toSafeError(error);
      dependencies.status.errored('none', safe);
      throw safe;
    }

    if (!result.exited) {
      currentSession.stopping = false;
      const error = new DaemonStopError('The local daemon did not exit.');
      dependencies.status.errored('none', error);
      throw error;
    }

    currentSession.unsubscribe();
    session = null;
    dependencies.status.stopped('none');
    return result;
  }

  return {
    start,
    stopOwned,
    getSession() {
      return session === null ? null : publicSession(session);
    },
  };
}
