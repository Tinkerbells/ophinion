/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef,
 * packages/desktop/src/daemon/node-entrypoint-launcher.ts and runtime-paths.ts
 * (Electron-as-Node daemon launch arguments and paths).
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { appendFile, mkdir, readFile, realpath, rename, stat, unlink } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { WebSocket, type RawData } from 'ws';
import { DESKTOP_PROTOCOL_VERSION, type DesktopEndpoint } from '../bridge-protocol.js';
import { parseInstanceRecord, type InstanceRecord } from '../connection.js';
import { isRecord } from '../guards.js';
import type { DaemonIdentity } from './daemon-identity.js';

export const DAEMON_READINESS_TIMEOUT_MS = 30_000;
export const DAEMON_READINESS_POLL_MS = 50;
export const DAEMON_LOG_MAX_BYTES = 1024 * 1024;

const RUNTIME_DIRECTORY = 'runtime';
const DEFAULT_SOCKET_FILE = 'daemon.sock';
const FALLBACK_DIRECTORY_PREFIX = 'ophinion-runtime-';
const ENDPOINT_HASH_LENGTH = 16;
const MAX_UNIX_SOCKET_PATH_BYTES = 100;
const PIPE_PREFIX = '\\\\.\\pipe\\';
const LOG_REDACTION = '[redacted]';
const MAX_TOKEN_LENGTH = 512;
const STARTED_AT_CLOCK_TOLERANCE_MS = 1_000;

export type DaemonLaunchFailureCode =
  'spawn_failed' | 'exited' | 'timeout' | 'not_ready' | 'cancelled';

/** Launch failure carrying a bounded reason safe to show in the UI. */
export class DaemonLaunchError extends Error {
  readonly code: DaemonLaunchFailureCode;
  readonly safeReason: string;

  constructor(code: DaemonLaunchFailureCode, safeReason: string) {
    super(safeReason);
    this.name = 'DaemonLaunchError';
    this.code = code;
    this.safeReason = safeReason;
  }
}

export interface ResolveDesktopEndpointOptions {
  platform?: NodeJS.Platform;
  tmpDir?: string;
  realpath?: (path: string) => Promise<string>;
}

function endpointHash(canonicalDataDir: string): string {
  return createHash('sha256').update(canonicalDataDir).digest('hex').slice(0, ENDPOINT_HASH_LENGTH);
}

async function canonicalPath(
  path: string,
  realpath: (path: string) => Promise<string>,
): Promise<string> {
  const resolved = resolve(path);
  try {
    return await realpath(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Resolves the per-data-directory IPC endpoint using the same rules as the daemon runtime:
 * `<dataDir>/runtime/daemon.sock` on POSIX unless the path is too long (then an owner-only
 * directory under the system temp directory keyed by a hash of the canonical data directory), or
 * a named pipe keyed by the same hash on Windows.
 */
export async function resolveDesktopDaemonEndpoint(
  dataDir: string,
  options: ResolveDesktopEndpointOptions = {},
): Promise<DesktopEndpoint> {
  const platform = options.platform ?? process.platform;
  const canonical = await canonicalPath(dataDir, options.realpath ?? realpath);
  if (platform === 'win32') {
    return {
      kind: 'pipe',
      path: `${PIPE_PREFIX}ophinion-${endpointHash(canonical)}`,
    };
  }
  const candidate = join(canonical, RUNTIME_DIRECTORY, DEFAULT_SOCKET_FILE);
  if (Buffer.byteLength(candidate, 'utf8') <= MAX_UNIX_SOCKET_PATH_BYTES) {
    return { kind: 'unix', path: candidate };
  }
  const fallback = join(
    options.tmpDir ?? tmpdir(),
    `${FALLBACK_DIRECTORY_PREFIX}${endpointHash(canonical)}`,
  );
  return { kind: 'unix', path: join(fallback, DEFAULT_SOCKET_FILE) };
}

export function daemonLogPath(dataDir: string): string {
  return join(resolve(dataDir), 'daemon.log');
}

export function daemonTokenPath(dataDir: string): string {
  return join(resolve(dataDir), RUNTIME_DIRECTORY, 'token');
}

export function daemonInstanceRecordPath(dataDir: string): string {
  return join(resolve(dataDir), RUNTIME_DIRECTORY, 'instance.json');
}

export interface BundledDaemonPaths {
  readonly entryPath: string;
  readonly runnerPath: string | null;
}

export interface ResolveBundledDaemonPathsInput {
  readonly isPackaged: boolean;
  readonly resourcesPath: string;
  readonly appPath: string;
  readonly desktopDistDir: string;
}

/** Resolves the bundled daemon entry and the unpacked Electron-as-Node runner. */
export function resolveBundledDaemonPaths(
  input: ResolveBundledDaemonPathsInput,
): BundledDaemonPaths {
  if (input.isPackaged) {
    return {
      entryPath: join(input.appPath, 'dist', 'daemon', 'main.mjs'),
      runnerPath: join(
        input.resourcesPath,
        'app.asar.unpacked',
        'dist',
        'daemon',
        'node-entrypoint-runner.cjs',
      ),
    };
  }
  const repoRoot = resolve(input.desktopDistDir, '..', '..', '..');
  return {
    entryPath: join(repoRoot, 'packages', 'daemon', 'dist', 'runtime', 'main.js'),
    runnerPath: null,
  };
}

export interface BuildDaemonLaunchInvocationInput {
  readonly execPath: string;
  readonly isPackaged: boolean;
  readonly runnerPath: string | null;
  readonly entryPath: string;
  readonly dataDir: string;
  readonly endpointPath: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
}

export interface DaemonLaunchInvocation {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}

/**
 * Builds the Electron-as-Node daemon launch. Desktop launches always select the IPC endpoint,
 * mark the instance desktop-managed and clear loopback TCP overrides and any inherited token so
 * the daemon owns `<dataDir>/runtime/token`.
 */
export function buildDaemonLaunchInvocation(
  input: BuildDaemonLaunchInvocationInput,
): DaemonLaunchInvocation {
  const runnerPath = input.runnerPath;
  if (input.isPackaged && runnerPath === null) {
    throw new Error('Packaged node entrypoint runner is required for desktop launches.');
  }

  const env: NodeJS.ProcessEnv = {
    ...(input.baseEnv ?? process.env),
    ELECTRON_RUN_AS_NODE: '1',
    OPHINION_DATA_DIR: input.dataDir,
    OPHINION_DAEMON_ENDPOINT: input.endpointPath,
    OPHINION_DAEMON_DESKTOP_MANAGED: '1',
  };
  delete env.OPHINION_DAEMON_HOST;
  delete env.OPHINION_DAEMON_PORT;
  delete env.OPHINION_DAEMON_TOKEN;

  if (input.isPackaged && runnerPath !== null) {
    return {
      command: input.execPath,
      args: ['--disable-warning=DEP0040', runnerPath, 'node-script', input.entryPath],
      env,
    };
  }

  return {
    command: input.execPath,
    args: [input.entryPath],
    env,
  };
}

export interface DaemonLogCapture {
  write(chunk: string | Buffer): void;
  flush(): Promise<void>;
}

export interface DaemonLogCaptureOptions {
  readonly logPath: string;
  readonly tokenPath?: string;
  readonly maxBytes?: number;
}

function readTokenValue(tokenPath: string | undefined): string | undefined {
  if (!tokenPath) return undefined;
  try {
    const value = readFileSync(tokenPath, 'utf8').trim();
    return value.length > 0 && value.length <= MAX_TOKEN_LENGTH ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Bounded writer for child stdout/stderr: keeps at most one rotated copy and never writes the
 * runtime token. Log write failures are swallowed so they cannot interrupt daemon lifecycle.
 */
export function createDaemonLogCapture(options: DaemonLogCaptureOptions): DaemonLogCapture {
  const logPath = options.logPath;
  const maxBytes = options.maxBytes ?? DAEMON_LOG_MAX_BYTES;
  let cachedToken: string | undefined;
  let pending = Promise.resolve();

  function redact(text: string): string {
    cachedToken ??= readTokenValue(options.tokenPath);
    if (cachedToken === undefined) return text;
    return text.split(cachedToken).join(LOG_REDACTION);
  }

  async function writeChunk(content: string): Promise<void> {
    if (content.length === 0) return;
    await mkdir(dirname(logPath), { recursive: true, mode: 0o700 });
    let bytes = Buffer.byteLength(content, 'utf8');
    let bounded = content;
    if (bytes > maxBytes) {
      bounded = Buffer.from(content, 'utf8')
        .subarray(bytes - maxBytes)
        .toString('utf8');
      bytes = Buffer.byteLength(bounded, 'utf8');
    }
    const existing = await stat(logPath).then(
      (info) => info.size,
      () => 0,
    );
    if (existing > 0 && existing + bytes > maxBytes) {
      const rotatedPath = `${logPath}.1`;
      await unlink(rotatedPath).catch(() => undefined);
      await rename(logPath, rotatedPath).catch(() => undefined);
    }
    await appendFile(logPath, bounded, { encoding: 'utf8', mode: 0o600 });
  }

  return {
    write(chunk) {
      const text = redact(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
      pending = pending.then(() => writeChunk(text)).catch(() => undefined);
    },
    async flush() {
      await pending;
    },
  };
}

export interface DaemonExitInfo {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface BundledDaemon {
  readonly pid: number;
  readonly identity: DaemonIdentity;
  readonly record: InstanceRecord;
  readonly endpoint: DesktopEndpoint;
  hasExited(): boolean;
  waitForExit(timeoutMs: number): Promise<boolean>;
  kill(signal?: NodeJS.Signals | number): void;
  onExit(listener: (info: DaemonExitInfo) => void): () => void;
}

export interface StartBundledDaemonOptions {
  readonly dataDir: string;
  readonly endpointPath: string;
  readonly invocation: DaemonLaunchInvocation;
  readonly logPath: string;
  readonly tokenPath: string;
  readonly readinessTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly logMaxBytes?: number;
  readonly signal?: AbortSignal;
}

class ExitTracker {
  private info: DaemonExitInfo | undefined;
  private readonly waiters: Array<(info: DaemonExitInfo) => void> = [];
  private readonly listeners = new Set<(info: DaemonExitInfo) => void>();

  get current(): DaemonExitInfo | undefined {
    return this.info;
  }

  mark(info: DaemonExitInfo): void {
    if (this.info !== undefined) return;
    this.info = info;
    for (const resolveWaiter of this.waiters.splice(0)) resolveWaiter(info);
    for (const listener of [...this.listeners]) {
      try {
        listener(info);
      } catch {
        // Exit listeners must not break child reaping.
      }
    }
  }

  wait(): Promise<DaemonExitInfo> {
    if (this.info !== undefined) return Promise.resolve(this.info);
    const { promise, resolve: resolvePromise } = Promise.withResolvers<DaemonExitInfo>();
    this.waiters.push(resolvePromise);
    return promise;
  }

  subscribe(listener: (info: DaemonExitInfo) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

async function waitForExitWithin(
  tracker: ExitTracker,
  timeoutMs: number,
  child?: ChildProcess,
): Promise<boolean> {
  if (tracker.current !== undefined) return true;
  if (timeoutMs <= 0) return false;
  const { promise, resolve: resolveResult } = Promise.withResolvers<boolean>();
  const timer = setTimeout(() => resolveResult(false), timeoutMs);
  timer.unref?.();
  void tracker.wait().then(() => {
    clearTimeout(timer);
    resolveResult(true);
  });
  const exited = await promise;
  if (exited) return true;
  if (child !== undefined && (child.exitCode !== null || child.signalCode !== null)) return true;
  return tracker.current !== undefined;
}

function rawDataToText(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function verifyDaemonAuthentication(
  endpoint: DesktopEndpoint,
  token: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const { promise, resolve: resolveCheck, reject: rejectCheck } = Promise.withResolvers<void>();
  const requestId = `desktop-ready-${randomUUID()}`;
  let settled = false;
  let ws: WebSocket | undefined;
  let abortListener: (() => void) | undefined;
  const finish = (error?: Error): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (signal !== undefined && abortListener !== undefined) {
      signal.removeEventListener('abort', abortListener);
    }
    try {
      ws?.terminate();
    } catch {
      // The socket may already be closed.
    }
    if (error) rejectCheck(error);
    else resolveCheck();
  };
  const timer = setTimeout(
    () => finish(new Error('Daemon readiness authentication timed out')),
    Math.max(1, timeoutMs),
  );
  timer.unref?.();
  if (signal?.aborted === true) {
    finish(new Error('Daemon readiness authentication cancelled'));
    return promise;
  }
  if (signal !== undefined) {
    abortListener = () => finish(new Error('Daemon readiness authentication cancelled'));
    signal.addEventListener('abort', abortListener, { once: true });
  }
  try {
    ws = new WebSocket('ws://localhost/ws', {
      createConnection: () => connect(endpoint.path),
      perMessageDeflate: false,
    });
  } catch {
    finish(new Error('Daemon readiness connection failed'));
  }
  if (ws !== undefined) {
    const socket = ws;
    socket.once('open', () => {
      try {
        socket.send(
          JSON.stringify({
            type: 'runtime.hello',
            requestId,
            clientId: 'desktop-readiness',
            token,
            protocolVersion: DESKTOP_PROTOCOL_VERSION,
          }),
        );
      } catch {
        finish(new Error('Daemon readiness handshake failed'));
      }
    });
    socket.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawDataToText(data));
      } catch {
        return;
      }
      if (!isRecord(parsed) || typeof parsed.type !== 'string') return;
      if (parsed.type === 'runtime.welcome') {
        const payload = isRecord(parsed.payload) ? parsed.payload : null;
        if (
          payload === null ||
          payload.requestId !== requestId ||
          payload.protocolVersion !== DESKTOP_PROTOCOL_VERSION
        ) {
          finish(new Error('Daemon readiness handshake was invalid'));
          return;
        }
        finish();
        return;
      }
      if (parsed.type === 'runtime.error') {
        finish(new Error('Daemon readiness handshake was rejected'));
      }
    });
    socket.on('close', () => {
      if (!settled) finish(new Error('Daemon readiness connection closed'));
    });
    socket.on('error', () => {
      finish(new Error('Daemon readiness connection failed'));
    });
  }
  return promise;
}

function isRecentStartedAt(startedAt: string, launchedAtMs: number): boolean {
  const startedAtMs = Date.parse(startedAt);
  return (
    Number.isFinite(startedAtMs) && startedAtMs >= launchedAtMs - STARTED_AT_CLOCK_TOLERANCE_MS
  );
}

async function readReadinessToken(tokenPath: string): Promise<string | null> {
  try {
    const token = (await readFile(tokenPath, 'utf8')).trim();
    return token.length > 0 && token.length <= MAX_TOKEN_LENGTH ? token : null;
  } catch {
    return null;
  }
}

async function readInstanceRecordFile(dataDir: string): Promise<InstanceRecord | null> {
  let raw: string;
  try {
    raw = await readFile(daemonInstanceRecordPath(dataDir), 'utf8');
  } catch {
    return null;
  }
  try {
    return parseInstanceRecord(JSON.parse(raw));
  } catch {
    return null;
  }
}

function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
  return promise;
}

async function forceTerminateAndReap(
  child: ChildProcess,
  tracker: ExitTracker,
  platform: NodeJS.Platform,
): Promise<void> {
  if (tracker.current === undefined && child.pid !== undefined) {
    try {
      child.kill(platform === 'win32' ? 'SIGTERM' : 'SIGKILL');
    } catch {
      // The process may already have exited.
    }
  }
  await waitForExitWithin(tracker, 5_000, child);
}

/**
 * Starts the bundled daemon, waits for a fresh instance record naming the child process, and
 * verifies an authenticated runtime handshake over the published endpoint. On early exit, spawn
 * failure, timeout or rejected readiness check the child is terminated and reaped before rejecting.
 */
export async function startBundledDaemon(
  options: StartBundledDaemonOptions,
): Promise<BundledDaemon> {
  const readinessTimeoutMs = options.readinessTimeoutMs ?? DAEMON_READINESS_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DAEMON_READINESS_POLL_MS;
  const cancellationReason = 'The local daemon start was cancelled.';
  const isCancelled = (): boolean => options.signal?.aborted === true;
  if (isCancelled()) {
    throw new DaemonLaunchError('cancelled', cancellationReason);
  }
  const capture = createDaemonLogCapture({
    logPath: options.logPath,
    tokenPath: options.tokenPath,
    ...(options.logMaxBytes !== undefined ? { maxBytes: options.logMaxBytes } : {}),
  });
  const tracker = new ExitTracker();
  let spawnError: Error | undefined;
  const launchStartedAtMs = Date.now();

  let child: ChildProcess;
  try {
    child = spawn(options.invocation.command, [...options.invocation.args], {
      env: options.invocation.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch {
    throw new DaemonLaunchError('spawn_failed', 'The local daemon could not be started.');
  }
  const pid = child.pid;

  child.stdout?.on('data', (chunk: Buffer | string) => capture.write(chunk));
  child.stderr?.on('data', (chunk: Buffer | string) => capture.write(chunk));

  child.once('error', (error: Error) => {
    spawnError = error;
    tracker.mark({ code: null, signal: null });
  });
  child.once('exit', (code, signal) => {
    tracker.mark({ code, signal });
  });

  if (pid === undefined) {
    await capture.flush();
    throw new DaemonLaunchError('spawn_failed', 'The local daemon could not be started.');
  }

  const fail = async (code: DaemonLaunchFailureCode, safeReason: string): Promise<never> => {
    await forceTerminateAndReap(child, tracker, process.platform);
    await capture.flush();
    throw new DaemonLaunchError(code, safeReason);
  };

  const deadline = Date.now() + readinessTimeoutMs;
  const waitForReadiness = async (): Promise<InstanceRecord> => {
    for (;;) {
      if (isCancelled()) {
        return fail('cancelled', cancellationReason);
      }
      if (tracker.current !== undefined || spawnError !== undefined) {
        return fail('exited', 'The local daemon exited before becoming ready.');
      }
      const candidate = await readInstanceRecordFile(options.dataDir);
      if (
        candidate &&
        candidate.pid === pid &&
        isRecentStartedAt(candidate.startedAt, launchStartedAtMs)
      ) {
        return candidate;
      }
      if (Date.now() >= deadline) {
        return fail('timeout', 'The local daemon did not become ready in time.');
      }
      await delay(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())));
    }
  };
  const record = await waitForReadiness();
  if (isCancelled()) {
    return fail('cancelled', cancellationReason);
  }
  const token = await readReadinessToken(options.tokenPath);
  if (token === null) {
    return fail('not_ready', 'The local daemon did not publish a usable runtime token.');
  }
  try {
    await verifyDaemonAuthentication(record.endpoint, token, deadline - Date.now(), options.signal);
  } catch {
    if (isCancelled()) {
      return fail('cancelled', cancellationReason);
    }
    if (Date.now() >= deadline) {
      return fail('timeout', 'The local daemon did not become ready in time.');
    }
    return fail('not_ready', 'The local daemon did not accept authenticated connections.');
  }
  if (isCancelled()) {
    return fail('cancelled', cancellationReason);
  }

  child.once('exit', () => {
    void capture.flush();
  });

  const identity: DaemonIdentity = { pid: record.pid, startedAt: record.startedAt };
  return {
    pid,
    identity,
    record,
    endpoint: record.endpoint,
    hasExited: () => tracker.current !== undefined,
    waitForExit: (timeoutMs) => waitForExitWithin(tracker, timeoutMs, child),
    kill(signal?: NodeJS.Signals | number) {
      if (tracker.current !== undefined) return;
      try {
        if (signal === undefined) child.kill();
        else child.kill(signal);
      } catch {
        // Already exited.
      }
    },
    onExit: (listener) => tracker.subscribe(listener),
  };
}

/** Reads the published instance record regardless of whether its process is still alive. */
export async function readDaemonInstanceRecord(dataDir: string): Promise<InstanceRecord | null> {
  return readInstanceRecordFile(dataDir);
}
