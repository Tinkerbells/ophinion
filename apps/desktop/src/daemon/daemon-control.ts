/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef,
 * packages/desktop/src/daemon/runtime-paths.ts and daemon-control stop flow
 * (authenticated graceful shutdown with forced fallback).
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import { WebSocket } from 'ws';
import { DESKTOP_PROTOCOL_VERSION, type DesktopEndpoint } from '../bridge-protocol.js';
import type { InstanceRecord } from '../connection.js';
import { isRecord } from '../guards.js';
import { sameDaemonIdentity, type DaemonIdentity } from './daemon-identity.js';

export const DAEMON_SHUTDOWN_REQUEST_TIMEOUT_MS = 5_000;
export const DAEMON_QUIT_DEADLINE_MS = 10_000;
export const DAEMON_FORCE_EXIT_TIMEOUT_MS = 5_000;
const EXIT_POLL_INTERVAL_MS = 50;

export type DaemonControlErrorCode = 'connect' | 'closed' | 'rejected' | 'timeout';

/** Control-plane failure with a bounded reason safe to report without token material. */
export class DaemonControlError extends Error {
  readonly code: DaemonControlErrorCode;
  readonly safeReason: string;

  constructor(code: DaemonControlErrorCode, safeReason: string) {
    super(safeReason);
    this.name = 'DaemonControlError';
    this.code = code;
    this.safeReason = safeReason;
  }
}

export class DaemonIdentityChangedError extends Error {
  readonly safeReason = 'The local daemon changed while it was being stopped.';

  constructor() {
    super('The local daemon changed while it was being stopped.');
    this.name = 'DaemonIdentityChangedError';
  }
}

export class DaemonStopError extends Error {
  readonly safeReason: string;

  constructor(safeReason = 'The local daemon could not be stopped.') {
    super(safeReason);
    this.name = 'DaemonStopError';
    this.safeReason = safeReason;
  }
}

export interface DaemonShutdownTarget {
  readonly endpoint: DesktopEndpoint;
  readonly token: string;
}

export interface RequestDaemonShutdownOptions {
  readonly timeoutMs?: number;
}

function defaultCreateWebSocket(endpoint: DesktopEndpoint): WebSocket {
  return new WebSocket('ws://localhost/ws', {
    createConnection: () => connect(endpoint.path),
    perMessageDeflate: false,
  });
}

function rawDataToText(data: Buffer | ArrayBuffer | Buffer[]): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function controlPayloadMatches(
  payload: unknown,
  requestId: string,
  kind: 'welcome' | 'shutdown',
): boolean {
  if (!isRecord(payload) || payload.requestId !== requestId) return false;
  return kind === 'welcome'
    ? payload.protocolVersion === DESKTOP_PROTOCOL_VERSION
    : payload.shuttingDown === true;
}

/**
 * Sends an authenticated `runtime.shutdown` request over a short-lived connection and waits for
 * the `runtime.shutdown.response` acknowledgement. The token never appears in error messages.
 */
export function requestDaemonShutdown(
  target: DaemonShutdownTarget,
  options: RequestDaemonShutdownOptions = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? DAEMON_SHUTDOWN_REQUEST_TIMEOUT_MS;
  const helloRequestId = `desktop-hello-${randomUUID()}`;
  const shutdownRequestId = `desktop-shutdown-${randomUUID()}`;
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  let settled = false;
  let ws: WebSocket | undefined;

  const finish = (error?: DaemonControlError): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    try {
      ws?.terminate();
    } catch {
      // The socket may already be closed.
    }
    if (error) reject(error);
    else resolve();
  };

  const timer = setTimeout(() => {
    finish(
      new DaemonControlError(
        'timeout',
        'The local daemon did not acknowledge the shutdown request.',
      ),
    );
  }, timeoutMs);
  timer.unref?.();

  try {
    ws = defaultCreateWebSocket(target.endpoint);
  } catch {
    finish(new DaemonControlError('connect', 'The local daemon shutdown request failed.'));
  }

  if (ws !== undefined) {
    const socket = ws;
    socket.once('open', () => {
      try {
        socket.send(
          JSON.stringify({
            type: 'runtime.hello',
            requestId: helloRequestId,
            clientId: 'desktop-control',
            token: target.token,
            protocolVersion: DESKTOP_PROTOCOL_VERSION,
          }),
        );
      } catch {
        finish(new DaemonControlError('connect', 'The local daemon shutdown request failed.'));
      }
    });

    socket.on('message', (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
      if (isBinary) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawDataToText(data));
      } catch {
        return;
      }
      if (!isRecord(parsed) || typeof parsed.type !== 'string') return;
      if (parsed.type === 'runtime.welcome') {
        if (!controlPayloadMatches(parsed.payload, helloRequestId, 'welcome')) {
          finish(
            new DaemonControlError('rejected', 'The local daemon returned an invalid handshake.'),
          );
          return;
        }
        try {
          socket.send(JSON.stringify({ type: 'runtime.shutdown', requestId: shutdownRequestId }));
        } catch {
          finish(new DaemonControlError('connect', 'The local daemon shutdown request failed.'));
        }
        return;
      }
      if (parsed.type === 'runtime.shutdown.response') {
        if (!controlPayloadMatches(parsed.payload, shutdownRequestId, 'shutdown')) {
          finish(
            new DaemonControlError(
              'rejected',
              'The local daemon returned an invalid shutdown response.',
            ),
          );
          return;
        }
        finish();
        return;
      }
      if (parsed.type === 'runtime.error') {
        finish(
          new DaemonControlError('rejected', 'The local daemon rejected the shutdown request.'),
        );
      }
    });

    socket.on('close', () => {
      if (!settled) {
        finish(
          new DaemonControlError('closed', 'The local daemon connection closed before shutdown.'),
        );
      }
    });
    socket.on('error', () => {
      finish(new DaemonControlError('connect', 'The local daemon shutdown request failed.'));
    });
  }

  return promise;
}

export interface OwnedDaemonProcess {
  readonly pid: number;
  hasExited(): boolean;
  waitForExit(timeoutMs: number): Promise<boolean>;
  kill(signal?: NodeJS.Signals | number): void;
}

export interface StopOwnedDaemonInput {
  readonly process: OwnedDaemonProcess;
  readonly connection: DaemonShutdownTarget | null;
  readonly deadlineMs?: number;
  readonly forceExitTimeoutMs?: number;
  readonly platform?: NodeJS.Platform;
  readonly requestShutdown?: (
    target: DaemonShutdownTarget,
    options?: RequestDaemonShutdownOptions,
  ) => Promise<void>;
}

export interface StopDaemonResult {
  readonly graceful: boolean;
  readonly forced: boolean;
  readonly exited: boolean;
}

/**
 * Stops a daemon this desktop host launched: authenticated graceful shutdown, bounded deadline,
 * then forced termination (SIGKILL on POSIX, unconditional termination on Windows) with an exit
 * wait. A missing connection falls back to forced termination because no graceful request can be
 * authenticated.
 */
export async function stopOwnedDaemonProcess(
  input: StopOwnedDaemonInput,
): Promise<StopDaemonResult> {
  if (input.process.hasExited()) {
    return { graceful: false, forced: false, exited: true };
  }

  const deadlineMs = input.deadlineMs ?? DAEMON_QUIT_DEADLINE_MS;
  const startedAt = Date.now();
  const remaining = (): number => Math.max(0, deadlineMs - (Date.now() - startedAt));
  let exited = false;

  if (input.connection !== null) {
    const requestShutdown = input.requestShutdown ?? requestDaemonShutdown;
    try {
      await requestShutdown(input.connection, {
        timeoutMs: Math.min(DAEMON_SHUTDOWN_REQUEST_TIMEOUT_MS, Math.max(1, remaining())),
      });
    } catch {
      // Fall through to the bounded exit wait and forced fallback.
    }
    exited = await input.process.waitForExit(remaining());
  }

  if (exited) {
    return { graceful: true, forced: false, exited: true };
  }

  const signal: NodeJS.Signals =
    (input.platform ?? process.platform) === 'win32' ? 'SIGTERM' : 'SIGKILL';
  try {
    input.process.kill(signal);
  } catch {
    // The process may have exited between the check and the kill.
  }
  const forceExitTimeoutMs = input.forceExitTimeoutMs ?? DAEMON_FORCE_EXIT_TIMEOUT_MS;
  const exitedAfterForce = await input.process.waitForExit(forceExitTimeoutMs);
  return { graceful: false, forced: true, exited: exitedAfterForce };
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
  return promise;
}

export interface StopExternalDaemonInput {
  readonly record: InstanceRecord;
  readonly token: string | null;
  readonly deadlineMs?: number;
  readonly forceExitTimeoutMs?: number;
  readonly platform?: NodeJS.Platform;
  readonly readRecord: () => Promise<InstanceRecord | null>;
  readonly isAlive?: (pid: number) => boolean;
  readonly killProcess?: (pid: number, signal: NodeJS.Signals) => void;
  readonly requestShutdown?: (
    target: DaemonShutdownTarget,
    options?: RequestDaemonShutdownOptions,
  ) => Promise<void>;
  readonly pollIntervalMs?: number;
}

async function waitForProcessDeath(
  pid: number,
  isAlive: (pid: number) => boolean,
  timeoutMs: number,
  pollIntervalMs: number,
): Promise<boolean> {
  if (!isAlive(pid)) return true;
  if (timeoutMs <= 0) return false;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await delay(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())));
    if (!isAlive(pid)) return true;
  }
  return !isAlive(pid);
}

/**
 * Stops a lingering desktop-managed daemon from a previous desktop session after an incompatible
 * version was detected. The captured identity is re-checked against the current record before any
 * force kill, so a replaced instance is never stopped.
 */
export async function stopExternalDaemonInstance(
  input: StopExternalDaemonInput,
): Promise<StopDaemonResult> {
  const captured: DaemonIdentity = { pid: input.record.pid, startedAt: input.record.startedAt };
  const isAlive = input.isAlive ?? isProcessAlive;
  const pollIntervalMs = input.pollIntervalMs ?? EXIT_POLL_INTERVAL_MS;
  const deadlineMs = input.deadlineMs ?? DAEMON_QUIT_DEADLINE_MS;
  const startedAt = Date.now();
  const remaining = (): number => Math.max(0, deadlineMs - (Date.now() - startedAt));

  if (!isAlive(captured.pid)) {
    return { graceful: false, forced: false, exited: true };
  }

  if (input.token !== null) {
    const requestShutdown = input.requestShutdown ?? requestDaemonShutdown;
    try {
      await requestShutdown(
        { endpoint: input.record.endpoint, token: input.token },
        {
          timeoutMs: Math.min(DAEMON_SHUTDOWN_REQUEST_TIMEOUT_MS, Math.max(1, remaining())),
        },
      );
    } catch {
      // Incompatible daemons may not understand the request; the bounded fallback handles them.
    }
  }

  if (await waitForProcessDeath(captured.pid, isAlive, remaining(), pollIntervalMs)) {
    return { graceful: true, forced: false, exited: true };
  }
  if (!isAlive(captured.pid)) {
    return { graceful: true, forced: false, exited: true };
  }

  const current = await input.readRecord();
  if (current === null || !sameDaemonIdentity(captured, current)) {
    throw new DaemonIdentityChangedError();
  }

  const signal: NodeJS.Signals =
    (input.platform ?? process.platform) === 'win32' ? 'SIGTERM' : 'SIGKILL';
  const killProcess =
    input.killProcess ??
    ((pid: number, sig: NodeJS.Signals) => {
      process.kill(pid, sig);
    });
  try {
    killProcess(captured.pid, signal);
  } catch {
    // The process may have exited between the liveness check and the kill.
  }
  const forceExitTimeoutMs = input.forceExitTimeoutMs ?? DAEMON_FORCE_EXIT_TIMEOUT_MS;
  const exited = await waitForProcessDeath(
    captured.pid,
    isAlive,
    forceExitTimeoutMs,
    pollIntervalMs,
  );
  return { graceful: false, forced: true, exited };
}
