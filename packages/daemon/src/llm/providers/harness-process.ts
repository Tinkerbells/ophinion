import { spawn } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  LLM_PERMISSION_MESSAGE_MAX_LENGTH,
  LLM_PERMISSION_PREVIEW_MAX_LENGTH,
  LLM_TASK_RESULT_MAX_LENGTH,
  type CatalogModel,
  type HarnessPermissionTier,
  type JsonObject,
  type JsonSchema,
  type JsonValue,
  type LlmErrorCode,
  type LlmErrorEnvelope,
  type PermissionAction,
  type PermissionSource,
  type ProviderCapabilities,
  type ProviderConfigValue,
  type ProviderStatusInfo,
  type TaskUsage,
  type ToolCategory,
  type ToolRef,
  type ToolSourceRef,
} from '@ophinion/protocol/llm/descriptor';
import { createLlmErrorEnvelope } from '@ophinion/protocol/llm/errors';

export const DEFAULT_HARNESS_ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'TERM',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SHELL',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'SystemRoot',
  'ComSpec',
  'APPDATA',
  'LOCALAPPDATA',
  'USERPROFILE',
  'ProgramFiles',
  'ProgramData',
] as const;

export const DEFAULT_MAX_STDOUT_BYTES = 256 * 1024;
export const DEFAULT_MAX_STDERR_BYTES = 32 * 1024;
export const DEFAULT_MAX_EVENTS = 256;
export const DEFAULT_MAX_LINE_BYTES = 256 * 1024;
export const DEFAULT_KILL_GRACE_MS = 1_000;
export const DEFAULT_FORCE_EXIT_WAIT_MS = 2_000;
export const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
export const HARNESS_MAX_CANONICAL_EVENTS = 256;
export const HARNESS_MAX_OUTPUT_DELTA = 16 * 1024;

export type HarnessReporter = (error: unknown, context: Record<string, unknown>) => void;

export interface HarnessDeferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

export function createDeferred<T>(): HarnessDeferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads the first string-valued field among the given keys. */
export function firstString(
  record: Record<string, unknown>,
  ...keys: string[]
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string') return value;
  }
  return undefined;
}

/** Reads the first finite number-valued field among the given keys. */
export function firstNumber(
  record: Record<string, unknown>,
  ...keys: string[]
): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

export interface HarnessWritable {
  write(chunk: string | Uint8Array): boolean;
  end(): void;
  onError(listener: (error: Error) => void): () => void;
}

export interface HarnessReadable {
  onData(listener: (chunk: string | Uint8Array) => void): () => void;
}

export interface HarnessChild {
  pid?: number;
  stdin: HarnessWritable | null;
  stdout: HarnessReadable | null;
  stderr: HarnessReadable | null;
  onExit(listener: (code: number | null, signal: NodeJS.Signals | null) => void): () => void;
  onError(listener: (error: NodeJS.ErrnoException) => void): () => void;
  kill(signal?: NodeJS.Signals): boolean;
}

export interface ProcessSpawnOptions {
  cwd?: string;
  env?: Record<string, string>;
  stdio: 'pipe' | 'ignore';
  detached: boolean;
  shell: false;
}

/** Injected process seam: spawning, platform and process-group signalling. */
export interface ProcessPort {
  readonly platform: NodeJS.Platform;
  spawn(command: string, args: readonly string[], options: ProcessSpawnOptions): HarnessChild;
  kill(pid: number, signal: NodeJS.Signals | 0): boolean;
}

function readStream(stream: NodeJS.ReadableStream | null | undefined): HarnessReadable | null {
  if (!stream) return null;
  return {
    onData(listener) {
      const handler = (chunk: string | Uint8Array): void => listener(chunk);
      stream.on('data', handler);
      return () => {
        stream.off('data', handler);
      };
    },
  };
}

function writeStream(stream: NodeJS.WritableStream | null | undefined): HarnessWritable | null {
  if (!stream) return null;
  return {
    write(chunk) {
      return stream.write(chunk);
    },
    end() {
      stream.end();
    },
    onError(listener) {
      const handler = (error: Error): void => listener(error);
      stream.on('error', handler);
      return () => {
        stream.off('error', handler);
      };
    },
  };
}

/** Real Node child_process implementation. Always spawns without a shell. */
export function createNodeProcessPort(): ProcessPort {
  return {
    platform: process.platform,
    spawn(command, args, options) {
      const child = spawn(command, [...args], {
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
        stdio: options.stdio === 'pipe' ? ['pipe', 'pipe', 'pipe'] : 'ignore',
        detached: options.detached,
        shell: false,
        windowsHide: true,
      });
      return {
        ...(child.pid !== undefined ? { pid: child.pid } : {}),
        stdin: writeStream(child.stdin),
        stdout: readStream(child.stdout),
        stderr: readStream(child.stderr),
        onExit(listener) {
          const handler = (code: number | null, signal: NodeJS.Signals | null): void => {
            listener(code, signal);
          };
          child.on('exit', handler);
          return () => {
            child.off('exit', handler);
          };
        },
        onError(listener) {
          const handler = (error: Error): void => listener(error as NodeJS.ErrnoException);
          child.on('error', handler);
          return () => {
            child.off('error', handler);
          };
        },
        kill(signal) {
          return child.kill(signal);
        },
      };
    },
    kill(pid, signal) {
      return process.kill(pid, signal);
    },
  };
}

export function buildHarnessEnv(
  source: Record<string, string | undefined>,
  allowlist: readonly string[] = DEFAULT_HARNESS_ENV_ALLOWLIST,
  overrides: Record<string, string> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of allowlist) {
    const value = source[key];
    if (typeof value === 'string') env[key] = value;
  }
  for (const [key, value] of Object.entries(overrides)) env[key] = value;
  return env;
}

class BoundedTextBuffer {
  readonly #maxBytes: number;
  #text = '';
  #truncated = false;

  constructor(maxBytes: number) {
    this.#maxBytes = maxBytes;
  }

  append(text: string): void {
    if (text.length === 0) return;
    this.#text += text;
    if (this.#text.length <= this.#maxBytes / 4) return;
    if (Buffer.byteLength(this.#text) <= this.#maxBytes) return;
    let start = Math.max(0, this.#text.length - this.#maxBytes);
    while (
      start < this.#text.length &&
      Buffer.byteLength(this.#text.slice(start)) > this.#maxBytes
    ) {
      start += 1;
    }
    if (start > 0) {
      this.#truncated = true;
      this.#text = this.#text.slice(start);
    }
  }

  get text(): string {
    return this.#text;
  }

  get truncated(): boolean {
    return this.#truncated;
  }
}

export interface HarnessCleanupReport {
  spawned: boolean;
  alreadyExited: boolean;
  gracefulKillSent: boolean;
  forcedKillSent: boolean;
  killAttempts: number;
  errors: string[];
}

export interface HarnessRunResult {
  events: readonly JsonObject[];
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  eventsTruncated: boolean;
  droppedEvents: number;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  timedOut: boolean;
  cancelled: boolean;
  stoppedByOwner: boolean;
  spawnErrorCode: string | undefined;
  protocolError: string | null;
  cleanup: HarnessCleanupReport;
  durationMs: number;
  error: LlmErrorEnvelope | null;
}

export interface HarnessProcessOptions {
  command: string;
  args: readonly string[];
  cwd: string;
  env?: Record<string, string | undefined>;
  envAllowlist?: readonly string[];
  envOverrides?: Record<string, string>;
  stdinPayload?: string;
  closeStdin?: boolean;
  timeoutMs?: number;
  killGraceMs?: number;
  forceExitWaitMs?: number;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  maxEvents?: number;
  maxLineBytes?: number;
  signal?: AbortSignal;
  port?: ProcessPort;
  platform?: NodeJS.Platform;
  now?: () => number;
  reporter?: HarnessReporter;
  onEvent?: (event: JsonObject) => void;
  onStderrLine?: (line: string) => void;
  onTimeout?: () => void;
  onCancel?: () => void;
  /** When false, stdout lines are kept as bounded raw output without JSON parsing. */
  parseEvents?: boolean;
}

type StopReason = 'timeout' | 'cancelled' | 'protocol' | 'shutdown' | 'internal';

/** Runs one headless harness process with bounded buffers and graceful-then-force tree kill. */
export class HarnessProcess {
  readonly #options: HarnessProcessOptions;
  readonly #port: ProcessPort;
  readonly #platform: NodeJS.Platform;
  readonly #now: () => number;
  readonly #stdout: BoundedTextBuffer;
  readonly #stderr: BoundedTextBuffer;
  readonly #events: JsonObject[] = [];
  readonly #maxEvents: number;
  readonly #maxLineBytes: number;
  readonly #killGraceMs: number;
  readonly #forceExitWaitMs: number;
  readonly #decoder = new StringDecoder('utf8');
  readonly #cleanup: HarnessCleanupReport = {
    spawned: false,
    alreadyExited: false,
    gracefulKillSent: false,
    forcedKillSent: false,
    killAttempts: 0,
    errors: [],
  };
  #child: HarnessChild | null = null;
  #stdinClosed = false;
  #started = false;
  #finished = false;
  #exitObserved = false;
  #exitCode: number | null = null;
  #exitSignal: NodeJS.Signals | null = null;
  #stopReason: StopReason | null = null;
  #protocolError: string | null = null;
  #internalError: string | null = null;
  #spawnError: NodeJS.ErrnoException | null = null;
  #dropDetached: (() => void) | null = null;
  #lineBuffer = '';
  #graceTimer: NodeJS.Timeout | null = null;
  #forceWaitTimer: NodeJS.Timeout | null = null;
  #timeoutTimer: NodeJS.Timeout | null = null;
  #abortListener: (() => void) | null = null;
  #runPromise: Promise<HarnessRunResult> | null = null;
  #shutdownWaiters: (() => void)[] = [];
  #eventsTruncated = false;
  #droppedEvents = 0;
  #startedAt = 0;
  #killStarted = false;
  #resolve: ((result: HarnessRunResult) => void) | null = null;

  constructor(options: HarnessProcessOptions) {
    this.#options = options;
    this.#port = options.port ?? createNodeProcessPort();
    this.#platform = options.platform ?? this.#port.platform;
    this.#now = options.now ?? Date.now;
    this.#stdout = new BoundedTextBuffer(options.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES);
    this.#stderr = new BoundedTextBuffer(options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES);
    this.#maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;
    this.#maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    this.#killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this.#forceExitWaitMs = options.forceExitWaitMs ?? DEFAULT_FORCE_EXIT_WAIT_MS;
  }

  get events(): readonly JsonObject[] {
    return this.#events;
  }

  get eventsTruncated(): boolean {
    return this.#eventsTruncated;
  }

  get droppedEvents(): number {
    return this.#droppedEvents;
  }

  get running(): boolean {
    return this.#started && !this.#finished;
  }

  start(): Promise<HarnessRunResult> {
    if (this.#started) throw new Error('HarnessProcess has already been started');
    this.#started = true;
    this.#startedAt = this.#now();
    const deferred = createDeferred<HarnessRunResult>();
    this.#runPromise = deferred.promise;
    this.#resolve = deferred.resolve;

    const signal = this.#options.signal;
    if (signal?.aborted) {
      this.#stopReason = 'cancelled';
      this.#finish();
      return this.#runPromise;
    }

    const env = buildHarnessEnv(
      this.#options.env ?? process.env,
      this.#options.envAllowlist ?? DEFAULT_HARNESS_ENV_ALLOWLIST,
      this.#options.envOverrides ?? {},
    );
    try {
      const child = this.#port.spawn(this.#options.command, this.#options.args, {
        cwd: this.#options.cwd,
        env,
        stdio: 'pipe',
        detached: this.#platform !== 'win32',
        shell: false,
      });
      this.#child = child;
      this.#cleanup.spawned = true;
      this.#attachChild(child);
    } catch (error) {
      this.#handleSpawnError(error);
      this.#finish();
      return this.#runPromise;
    }

    if (this.#options.stdinPayload !== undefined) {
      this.#writeStdin(this.#options.stdinPayload);
      if (this.#options.closeStdin !== false) this.closeStdin();
    } else if (this.#options.closeStdin !== false) {
      this.closeStdin();
    }

    const timeoutMs = this.#options.timeoutMs;
    if (timeoutMs !== undefined && timeoutMs > 0) {
      this.#timeoutTimer = setTimeout(() => {
        this.#options.onTimeout?.();
        this.#requestStop('timeout');
      }, timeoutMs);
      this.#timeoutTimer.unref?.();
    }
    if (signal) {
      this.#abortListener = (): void => {
        if (this.#exitObserved) return;
        this.#options.onCancel?.();
        this.#requestStop('cancelled');
      };
      signal.addEventListener('abort', this.#abortListener, { once: true });
    }
    return this.#runPromise;
  }

  writeLine(line: string): boolean {
    return this.#writeStdin(`${line}\n`);
  }

  closeStdin(): void {
    if (this.#stdinClosed) return;
    this.#stdinClosed = true;
    try {
      this.#child?.stdin?.end();
    } catch (error) {
      this.#recordCleanupError(error, 'harness_stdin_close');
    }
  }

  cancel(): void {
    this.#requestStop('cancelled');
  }

  failProtocol(message: string): void {
    if (this.#protocolError === null) this.#protocolError = message;
    this.#requestStop('protocol');
  }

  failInternal(message: string): void {
    if (this.#internalError === null) this.#internalError = message;
    this.#requestStop('internal');
  }

  /** Stops the process without classifying it as a cancellation or timeout. */
  shutdown(): Promise<void> {
    if (!this.#started || this.#finished || this.#exitObserved) return Promise.resolve();
    const deferred = createDeferred<void>();
    this.#shutdownWaiters.push(() => deferred.resolve());
    this.#requestStop('shutdown');
    return deferred.promise;
  }

  wait(): Promise<HarnessRunResult> {
    if (!this.#runPromise) throw new Error('HarnessProcess has not been started');
    return this.#runPromise;
  }

  #attachChild(child: HarnessChild): void {
    child.stdout?.onData((chunk) => this.#handleStdoutChunk(chunk));
    child.stderr?.onData((chunk) => this.#handleStderrChunk(chunk));
    child.stdin?.onError((error) => {
      if (!this.#exitObserved) this.#report(error, { phase: 'harness_stdin' });
    });
    child.onError((error) => this.#handleChildError(error));
    child.onExit((code, signal) => this.#handleExit(code, signal));
  }

  #writeStdin(payload: string): boolean {
    if (this.#stdinClosed || this.#exitObserved) return false;
    const stdin = this.#child?.stdin;
    if (!stdin) return false;
    try {
      return stdin.write(payload);
    } catch (error) {
      this.#report(error, { phase: 'harness_stdin_write' });
      return false;
    }
  }

  #handleStdoutChunk(chunk: string | Uint8Array): void {
    const text = typeof chunk === 'string' ? chunk : this.#decoder.write(Buffer.from(chunk));
    this.#stdout.append(text);
    if (this.#stopReason !== null) return;
    this.#lineBuffer += text;
    this.#drainLines(false);
  }

  #handleStderrChunk(chunk: string | Uint8Array): void {
    const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    this.#stderr.append(text);
    if (this.#options.onStderrLine) {
      for (const line of text.split(/\r?\n/)) {
        if (line.length > 0) this.#options.onStderrLine(line);
      }
    }
  }

  #drainLines(flush: boolean): void {
    while (true) {
      const index = this.#lineBuffer.indexOf('\n');
      if (index === -1) break;
      const line = this.#lineBuffer.slice(0, index).replace(/\r$/, '');
      this.#lineBuffer = this.#lineBuffer.slice(index + 1);
      this.#processLine(line);
      if (this.#stopReason !== null) return;
    }
    if (Buffer.byteLength(this.#lineBuffer, 'utf8') > this.#maxLineBytes) {
      this.failProtocol('Harness event line exceeded the configured byte limit');
      return;
    }
    if (flush) {
      const tail = this.#lineBuffer.replace(/\r$/, '');
      this.#lineBuffer = '';
      if (tail.trim().length > 0) this.#processLine(tail);
    }
  }

  #processLine(line: string): void {
    if (line.trim().length === 0) return;
    if (this.#options.parseEvents === false) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.failProtocol('Harness emitted a malformed JSON event');
      return;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      this.failProtocol('Harness event was not a JSON object');
      return;
    }
    const event = parsed as JsonObject;
    if (this.#events.length >= this.#maxEvents) {
      this.#eventsTruncated = true;
      this.#droppedEvents += 1;
    } else {
      this.#events.push(event);
    }
    try {
      this.#options.onEvent?.(event);
    } catch (error) {
      this.#report(error, { phase: 'harness_event_callback' });
      this.failInternal('Harness event handler failed');
    }
  }

  #handleChildError(error: NodeJS.ErrnoException): void {
    if (this.#exitObserved) return;
    this.#spawnError = error;
    this.#report(error, { phase: 'harness_process_error' });
    if (this.#child?.pid !== undefined) {
      this.#requestStop('internal');
    } else {
      this.#finish();
    }
  }

  #handleSpawnError(error: unknown): void {
    const err =
      error instanceof Error ? (error as NodeJS.ErrnoException) : new Error(String(error));
    this.#spawnError = err;
    this.#report(err, { phase: 'harness_spawn' });
    this.#finish();
  }

  #handleExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.#exitObserved) return;
    this.#exitObserved = true;
    this.#exitCode = code;
    this.#exitSignal = signal;
    this.#clearTimers();
    if (this.#options.signal && this.#abortListener) {
      this.#options.signal.removeEventListener('abort', this.#abortListener);
      this.#abortListener = null;
    }
    if (this.#lineBuffer.length > 0 && this.#protocolError === null) {
      const flushed = this.#decoder.end();
      if (flushed.length > 0) this.#stdout.append(flushed);
      this.#drainLines(true);
    }
    this.#finish();
  }

  #finish(): void {
    if (this.#resolve === null) {
      for (const waiter of this.#shutdownWaiters.splice(0)) waiter();
      return;
    }
    this.#finished = true;
    const resolve = this.#resolve;
    this.#resolve = null;
    this.#clearTimers();
    if (this.#exitObserved) this.#cleanup.alreadyExited = this.#stopReason === null;
    const result = this.#buildResult();
    for (const waiter of this.#shutdownWaiters.splice(0)) waiter();
    resolve(result);
  }

  #buildResult(): HarnessRunResult {
    const stopReason = this.#stopReason;
    return {
      events: this.#events,
      stdout: this.#stdout.text,
      stderr: this.#stderr.text,
      stdoutTruncated: this.#stdout.truncated,
      stderrTruncated: this.#stderr.truncated,
      eventsTruncated: this.#eventsTruncated,
      droppedEvents: this.#droppedEvents,
      exitCode: this.#exitCode,
      exitSignal: this.#exitSignal,
      timedOut: stopReason === 'timeout',
      cancelled: stopReason === 'cancelled',
      stoppedByOwner: stopReason === 'shutdown',
      spawnErrorCode: this.#spawnError?.code,
      protocolError: this.#protocolError,
      cleanup: {
        ...this.#cleanup,
        errors: [...this.#cleanup.errors],
      },
      durationMs: this.#now() - this.#startedAt,
      error: this.#buildError(),
    };
  }

  #buildError(): LlmErrorEnvelope | null {
    if (this.#internalError !== null) {
      return createLlmErrorEnvelope({
        code: 'internal',
        message: 'Harness event processing failed',
      });
    }
    if (this.#protocolError !== null) {
      return createLlmErrorEnvelope({
        code: 'provider_protocol_error',
        message: 'Harness emitted a malformed event stream',
      });
    }
    if (this.#stopReason === 'cancelled') {
      return createLlmErrorEnvelope({
        code: 'llm_cancelled',
        message: 'Harness run was cancelled',
      });
    }
    if (this.#stopReason === 'timeout') {
      return createLlmErrorEnvelope({ code: 'llm_timeout', message: 'Harness run timed out' });
    }
    if (this.#spawnError !== null) {
      if (this.#spawnError.code === 'ENOENT') {
        return createLlmErrorEnvelope({
          code: 'llm_unavailable',
          message: 'Harness executable is not installed',
          details: { reason: 'not_installed' },
        });
      }
      return createLlmErrorEnvelope({
        code: 'llm_unavailable',
        message: 'Harness executable could not be started',
        details: { reason: 'spawn_failed' },
      });
    }
    if (this.#stopReason === 'shutdown') return null;
    if (this.#exitCode !== null && this.#exitCode !== 0) {
      return createLlmErrorEnvelope({
        code: 'llm_unavailable',
        message: 'Harness exited with an error',
        details: { exitCode: this.#exitCode },
      });
    }
    if (this.#exitCode === null && this.#exitSignal !== null) {
      return createLlmErrorEnvelope({
        code: 'llm_unavailable',
        message: 'Harness was terminated by a signal',
        details: { signal: this.#exitSignal },
      });
    }
    return null;
  }

  #requestStop(reason: StopReason): void {
    if (this.#exitObserved || this.#stopReason !== null) return;
    this.#stopReason = reason;
    if (!this.#child) {
      this.#finish();
      return;
    }
    if (
      (this.#stopReason === 'cancelled' || this.#stopReason === 'timeout') &&
      this.#options.signal &&
      this.#abortListener
    ) {
      this.#options.signal.removeEventListener('abort', this.#abortListener);
      this.#abortListener = null;
    }
    this.#sendGracefulKill();
    if (this.#exitObserved) return;
    if (this.#killGraceMs <= 0) {
      this.#sendForceKill();
      return;
    }
    this.#graceTimer = setTimeout(() => {
      this.#graceTimer = null;
      if (!this.#exitObserved) this.#sendForceKill();
    }, this.#killGraceMs);
    this.#graceTimer.unref?.();
  }

  #sendGracefulKill(): void {
    if (this.#killStarted) return;
    this.#killStarted = true;
    const child = this.#child;
    if (!child) return;
    const pid = child.pid;
    this.#cleanup.killAttempts += 1;
    if (this.#platform === 'win32') {
      this.#cleanup.gracefulKillSent = true;
      if (pid !== undefined) this.#spawnTaskkill(pid, false);
      else this.#safeChildKill(child, 'SIGTERM');
      return;
    }
    this.#cleanup.gracefulKillSent = true;
    if (pid !== undefined && pid > 0) {
      try {
        this.#port.kill(-pid, 'SIGTERM');
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ESRCH') this.#recordCleanupError(error, 'harness_graceful_kill');
      }
    }
    this.#safeChildKill(child, 'SIGTERM');
  }

  #sendForceKill(): void {
    if (this.#exitObserved || this.#cleanup.forcedKillSent) return;
    const child = this.#child;
    if (!child) return;
    const pid = child.pid;
    this.#cleanup.forcedKillSent = true;
    this.#cleanup.killAttempts += 1;
    if (this.#platform === 'win32') {
      if (pid !== undefined) this.#spawnTaskkill(pid, true);
      else this.#safeChildKill(child, 'SIGKILL');
    } else if (pid !== undefined && pid > 0) {
      try {
        this.#port.kill(-pid, 'SIGKILL');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ESRCH') {
          this.#recordCleanupError(error, 'harness_force_kill');
          this.#safeChildKill(child, 'SIGKILL');
        }
      }
    } else {
      this.#safeChildKill(child, 'SIGKILL');
    }
    if (this.#exitObserved) return;
    this.#forceWaitTimer = setTimeout(() => {
      this.#forceWaitTimer = null;
      if (!this.#exitObserved) {
        this.#cleanup.errors.push('process did not exit after forced kill');
        this.#report(new Error('process did not exit after forced kill'), {
          phase: 'harness_force_kill_timeout',
        });
        this.#handleExit(null, 'SIGKILL');
      }
    }, this.#forceExitWaitMs);
    this.#forceWaitTimer.unref?.();
  }

  #spawnTaskkill(pid: number, force: boolean): void {
    const args = ['/PID', String(pid), '/T'];
    if (force) args.push('/F');
    try {
      const killer = this.#port.spawn('taskkill', args, {
        stdio: 'ignore',
        detached: false,
        shell: false,
      });
      killer.onError((error) => this.#recordCleanupError(error, 'harness_taskkill'));
    } catch (error) {
      this.#recordCleanupError(error, 'harness_taskkill_spawn');
    }
  }

  #safeChildKill(child: HarnessChild, signal: NodeJS.Signals): void {
    try {
      child.kill(signal);
    } catch (error) {
      this.#recordCleanupError(error, 'harness_child_kill');
    }
  }

  #recordCleanupError(error: unknown, phase: string): void {
    const message = error instanceof Error ? error.message : String(error);
    if (this.#cleanup.errors.length < 8) {
      this.#cleanup.errors.push(`${phase}: ${message.slice(0, 128)}`);
    }
    this.#report(error, { phase });
  }

  #report(error: unknown, context: Record<string, unknown>): void {
    this.#options.reporter?.(error, context);
  }

  #clearTimers(): void {
    clearTimeout(this.#timeoutTimer ?? undefined);
    clearTimeout(this.#graceTimer ?? undefined);
    clearTimeout(this.#forceWaitTimer ?? undefined);
    this.#timeoutTimer = null;
    this.#graceTimer = null;
    this.#forceWaitTimer = null;
    if (this.#dropDetached) {
      this.#dropDetached();
      this.#dropDetached = null;
    }
  }
}

export interface HarnessFileWrite {
  path: string;
  content: string;
  mode?: number;
}

export interface HarnessMcpEndpoint {
  url: string;
  token: string;
  serverName?: string;
}

export function harnessTaskSecrets(
  task: Pick<HarnessRunTask, 'mcpEndpoint' | 'redactionSecrets'>,
): string[] {
  return [...(task.mcpEndpoint ? [task.mcpEndpoint.token] : []), ...(task.redactionSecrets ?? [])];
}

export interface HarnessInvocation {
  command: string;
  args: string[];
  cwd: string;
  envOverrides?: Record<string, string>;
  envAllowlist?: readonly string[];
  stdin: string | null;
  closeStdin: boolean;
  files?: readonly HarnessFileWrite[];
  timeoutMs?: number;
  killGraceMs?: number;
}

export interface HarnessAdapterConfigBase {
  command?: string;
  model?: string;
  extraArgs?: readonly string[];
  settings?: Record<string, ProviderConfigValue>;
  hostConsent?: boolean;
  timeoutMs?: number;
  killGraceMs?: number;
  env?: Record<string, string | undefined>;
  envAllowlist?: readonly string[];
  probeTimeoutMs?: number;
}

export interface HarnessRunTask {
  prompt: string;
  cwd: string;
  tier: HarnessPermissionTier;
  network: boolean;
  preapproved: readonly ToolRef[];
  /**
   * When true, the harness may load only the task-scoped MCP endpoint and must not expose
   * native tools, extensions, skills, rules, context files, LSP or ambient MCP servers.
   * Adapters that cannot enforce that contract must run without tools.
   */
  isolatedMcp?: boolean;
  /** Exact MCP tool wire names allowed in isolated task-MCP mode. */
  mcpToolNames?: readonly string[];
  mcpEndpoint?: HarnessMcpEndpoint;
  /** Additional task-scoped secret values to redact from logs and errors. */
  redactionSecrets?: readonly string[];
  model?: string;
  reasoningLevel?: string;
  responseSchema?: JsonSchema;
  timeoutMs?: number;
  signal?: AbortSignal;
  envOverrides?: Record<string, string>;
}

export class HarnessInvocationError extends Error {
  readonly code: LlmErrorCode;

  constructor(code: LlmErrorCode, message: string) {
    super(message);
    this.name = 'HarnessInvocationError';
    this.code = code;
  }
}

export interface HarnessPermissionHandlerRequest {
  requestId: string;
  tool: ToolRef;
  source: PermissionSource;
  wireName?: string;
  category?: ToolCategory;
  argumentsPreview?: string;
  argumentsTruncated?: boolean;
}

export interface HarnessPermissionDecision {
  decision: PermissionAction;
  message?: string;
}

export type HarnessPermissionHandler = (
  request: HarnessPermissionHandlerRequest,
) => Promise<HarnessPermissionDecision>;

export interface HarnessRunDeps {
  port?: ProcessPort;
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  envAllowlist?: readonly string[];
  reporter?: HarnessReporter;
  now?: () => number;
  permissionHandler?: HarnessPermissionHandler;
  /** Called synchronously for each canonical event, enabling live cap enforcement. */
  onCanonicalEvent?: (event: HarnessCanonicalEvent) => void;
  killGraceMs?: number;
  timeoutMs?: number;
  maxCanonicalEvents?: number;
}

export interface HarnessProbeDeps {
  port?: ProcessPort;
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  envAllowlist?: readonly string[];
  reporter?: HarnessReporter;
  timeoutMs?: number;
  killGraceMs?: number;
}

export interface HarnessProbeResult {
  status: ProviderStatusInfo;
  version?: string;
  capabilities: ProviderCapabilities;
  /** Discovered models from the same bounded probe when the harness lists models safely. */
  models?: CatalogModel[];
}

export type HarnessCanonicalEvent =
  | { type: 'output'; delta: string; truncated?: boolean }
  | { type: 'reasoning'; delta: string; truncated?: boolean }
  | {
      type: 'tool_call_started';
      callId: string;
      name: string;
      source: ToolSourceRef;
      category: ToolCategory;
    }
  | {
      type: 'tool_call_finished';
      callId: string;
      name: string;
      source: ToolSourceRef;
      category: ToolCategory;
      durationMs: number;
      status: 'succeeded' | 'failed' | 'denied' | 'cancelled';
    }
  | {
      type: 'permission_requested';
      requestId: string;
      tool: ToolRef;
      source: PermissionSource;
      wireName?: string;
      category?: ToolCategory;
      argumentsPreview?: string;
      argumentsTruncated?: boolean;
    }
  | {
      type: 'permission_resolved';
      requestId: string;
      decision: PermissionAction;
      message?: string;
    }
  | { type: 'usage'; usage: TaskUsage }
  | { type: 'final'; text: string; structured?: JsonValue }
  | { type: 'error'; error: LlmErrorEnvelope };

export interface HarnessAdapterRunResult {
  ok: boolean;
  events: HarnessCanonicalEvent[];
  eventsTruncated: boolean;
  droppedEvents: number;
  toolCallCount: number;
  final: { text: string; structured?: JsonValue } | null;
  usage: TaskUsage;
  error: LlmErrorEnvelope | null;
  timedOut: boolean;
  cancelled: boolean;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  cleanup: HarnessCleanupReport;
  stderrTail: string;
  stdoutTail: string;
  durationMs: number;
}

export interface HarnessAdapter {
  readonly type: string;
  capabilities(): ProviderCapabilities;
  probe(deps?: HarnessProbeDeps): Promise<HarnessProbeResult>;
  buildInvocation(task: HarnessRunTask): HarnessInvocation;
  run(task: HarnessRunTask, deps?: HarnessRunDeps): Promise<HarnessAdapterRunResult>;
}

export interface ParsedHarnessTool {
  tool: ToolRef;
  source: ToolSourceRef;
  category: ToolCategory;
  wireName: string;
  serverId?: string;
  mcpToolName?: string;
}

const TOOL_CATEGORY_BY_NAME: Record<string, ToolCategory> = {
  bash: 'shell',
  shell: 'shell',
  exec: 'shell',
  command: 'shell',
  terminal: 'shell',
  run_command: 'shell',
  execute: 'shell',
  powershell: 'shell',
  cmd: 'shell',
  read: 'files',
  write: 'files',
  edit: 'files',
  multiedit: 'files',
  glob: 'files',
  grep: 'files',
  ls: 'files',
  list_files: 'files',
  read_file: 'files',
  write_file: 'files',
  edit_file: 'files',
  patch: 'files',
  apply_patch: 'files',
  notebookedit: 'files',
  delete_file: 'files',
  webfetch: 'web',
  websearch: 'web',
  web_search: 'web',
  web_read: 'web',
  fetch: 'web',
  browse: 'web',
  browser: 'web',
};

function categoryForToolName(name: string): ToolCategory {
  const lower = name.toLowerCase();
  return TOOL_CATEGORY_BY_NAME[lower] ?? (lower.startsWith('mcp') ? 'mcp' : 'other');
}

/** Parses harness-native and MCP tool names into the canonical tool identity. */
// eslint-disable-next-line sonarjs/cognitive-complexity -- protocol name grammar variants
export function parseHarnessToolIdentity(
  rawName: string,
  explicit?: { server?: string; tool?: string },
): ParsedHarnessTool {
  const wireName = rawName.trim().length > 0 ? rawName.trim() : 'unknown_tool';
  if (explicit?.server !== undefined && explicit.tool !== undefined) {
    return mcpIdentity(explicit.server, explicit.tool, wireName);
  }
  if (wireName.startsWith('mcp__')) {
    const rest = wireName.slice(5);
    const separator = rest.indexOf('__');
    if (separator > 0 && separator < rest.length - 2) {
      return mcpIdentity(rest.slice(0, separator), rest.slice(separator + 2), wireName);
    }
  }
  if (wireName.startsWith('mcp_')) {
    const rest = wireName.slice(4);
    const separator = rest.indexOf('_');
    if (separator > 0 && separator < rest.length - 1) {
      return mcpIdentity(rest.slice(0, separator), rest.slice(separator + 1), wireName);
    }
  }
  const dot = wireName.indexOf('.');
  if (dot > 0 && dot < wireName.length - 1) {
    const server = wireName.slice(0, dot);
    const tool = wireName.slice(dot + 1);
    if (/^[A-Za-z0-9_-]+$/.test(server) && /^[A-Za-z0-9_.-]+$/.test(tool)) {
      return mcpIdentity(server, tool, wireName);
    }
  }
  const category = categoryForToolName(wireName);
  return {
    tool: { kind: 'tool', name: wireName },
    source: { kind: 'harness' },
    category,
    wireName,
  };
}

function mcpIdentity(server: string, tool: string, wireName: string): ParsedHarnessTool {
  const serverId = server.length > 0 ? server : 'unknown';
  const mcpToolName = tool.length > 0 ? tool : wireName;
  return {
    tool: { kind: 'mcp', server: serverId, tool: mcpToolName },
    source: { kind: 'mcp', serverId },
    category: 'mcp',
    wireName,
    serverId,
    mcpToolName,
  };
}

export function resolveHarnessCommand(config: HarnessAdapterConfigBase, fallback: string): string {
  const configured = config.settings?.command;
  const candidate =
    config.command ?? (typeof configured === 'string' ? configured : undefined) ?? fallback;
  const trimmed = candidate.trim();
  return trimmed.length > 0 ? trimmed : fallback;
}

export function resolveHarnessModel(config: HarnessAdapterConfigBase): string | undefined {
  if (config.model !== undefined && config.model.trim().length > 0) return config.model.trim();
  const configured = config.settings?.model;
  return typeof configured === 'string' && configured.trim().length > 0
    ? configured.trim()
    : undefined;
}

const SECRET_KEY_PATTERN = /token|secret|password|authorization|api[-_]?key|cookie|credential/i;

function redactArrayValue(
  value: unknown[],
  secrets: readonly string[],
  depth: number,
  seen: WeakSet<object>,
): unknown[] {
  const items = value.slice(0, 16).map((item) => redactValue(item, secrets, depth + 1, seen));
  if (value.length > 16) items.push('[truncated]');
  return items;
}

function redactObjectValue(
  value: Record<string, unknown>,
  secrets: readonly string[],
  depth: number,
  seen: WeakSet<object>,
): Record<string, unknown> {
  const record: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value).slice(0, 16)) {
    if (SECRET_KEY_PATTERN.test(key)) {
      record[key] = '[redacted]';
      continue;
    }
    const redacted = redactValue(item, secrets, depth + 1, seen);
    if (redacted !== undefined) record[key] = redacted;
  }
  return record;
}

function redactValue(
  value: unknown,
  secrets: readonly string[],
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (typeof value === 'string') return redactSecretsFromText(value, secrets);
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value !== 'object') return undefined;
  if (depth >= 4) return '[truncated]';
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  if (Array.isArray(value)) return redactArrayValue(value, secrets, depth, seen);
  return redactObjectValue(value as Record<string, unknown>, secrets, depth, seen);
}

export interface SanitizedPermissionArguments {
  preview?: string;
  truncated: boolean;
}

/** Builds a bounded, secret-redacted arguments preview for permission requests. */
export function sanitizePermissionArguments(
  value: unknown,
  secrets: readonly string[] = [],
): SanitizedPermissionArguments {
  if (value === undefined || value === null) return { truncated: false };
  let serialized: string;
  try {
    const redacted = redactValue(value, secrets, 0, new WeakSet<object>());
    serialized = JSON.stringify(redacted) ?? '[unserializable]';
  } catch {
    serialized = '[unserializable]';
  }
  if (serialized.length > LLM_PERMISSION_PREVIEW_MAX_LENGTH) {
    return {
      preview: serialized.slice(0, LLM_PERMISSION_PREVIEW_MAX_LENGTH),
      truncated: true,
    };
  }
  return { preview: serialized, truncated: false };
}

export class CanonicalEventCollector {
  readonly #events: HarnessCanonicalEvent[] = [];
  readonly #maxEvents: number;
  readonly #onPush: ((event: HarnessCanonicalEvent) => void) | undefined;
  #dropped = 0;
  #truncated = false;

  constructor(
    maxEvents: number = HARNESS_MAX_CANONICAL_EVENTS,
    onPush?: (event: HarnessCanonicalEvent) => void,
  ) {
    this.#maxEvents = Math.max(1, maxEvents);
    this.#onPush = onPush;
  }

  push(event: HarnessCanonicalEvent): void {
    this.#onPush?.(event);
    if (this.#events.length >= this.#maxEvents) {
      this.#dropped += 1;
      this.#truncated = true;
      return;
    }
    this.#events.push(event);
  }

  get events(): readonly HarnessCanonicalEvent[] {
    return this.#events;
  }

  get truncated(): boolean {
    return this.#truncated;
  }

  get dropped(): number {
    return this.#dropped;
  }
}

export interface HarnessPermissionHandlerContext {
  handler?: HarnessPermissionHandler;
  collector: CanonicalEventCollector;
  reporter?: HarnessReporter;
  secrets?: readonly string[];
  nextRequestId: () => string;
}

export interface HarnessPermissionInput {
  requestId?: string;
  wireName: string;
  server?: string;
  tool?: string;
  arguments?: unknown;
  category?: ToolCategory;
}

export interface HarnessPermissionOutcome {
  requestId: string;
  tool: ToolRef;
  source: ToolSourceRef;
  category: ToolCategory;
  decision: PermissionAction;
  message?: string;
}

function boundedDenyMessage(message: string | undefined): string {
  const trimmed = message?.trim() ?? '';
  if (trimmed.length === 0) return 'Permission denied by policy';
  return trimmed.slice(0, LLM_PERMISSION_MESSAGE_MAX_LENGTH);
}

/** Routes one harness permission request through the gateway policy callback. */
export async function handleHarnessPermission(
  input: HarnessPermissionInput,
  context: HarnessPermissionHandlerContext,
): Promise<HarnessPermissionOutcome> {
  const requestId = input.requestId ?? context.nextRequestId();
  const identity = parseHarnessToolIdentity(
    input.wireName,
    input.server !== undefined && input.tool !== undefined
      ? { server: input.server, tool: input.tool }
      : undefined,
  );
  const category = input.category ?? identity.category;
  const preview = sanitizePermissionArguments(input.arguments, context.secrets ?? []);
  context.collector.push({
    type: 'permission_requested',
    requestId,
    tool: identity.tool,
    source: identity.source.kind,
    wireName: identity.wireName,
    category,
    ...(preview.preview !== undefined ? { argumentsPreview: preview.preview } : {}),
    argumentsTruncated: preview.truncated,
  });

  let decision: PermissionAction = 'deny';
  let message: string | undefined = 'Permission denied: interactive permission is unavailable';
  if (context.handler) {
    try {
      const result = await context.handler({
        requestId,
        tool: identity.tool,
        source: identity.source.kind,
        wireName: identity.wireName,
        category,
        ...(preview.preview !== undefined ? { argumentsPreview: preview.preview } : {}),
        argumentsTruncated: preview.truncated,
      });
      decision = result.decision === 'allow' ? 'allow' : 'deny';
      message =
        decision === 'allow'
          ? result.message?.trim() || undefined
          : boundedDenyMessage(result.message);
    } catch (error) {
      context.reporter?.(error, { phase: 'harness_permission_handler' });
      decision = 'deny';
      message = 'Permission request failed';
    }
  }
  context.collector.push({
    type: 'permission_resolved',
    requestId,
    decision,
    ...(message !== undefined ? { message } : {}),
  });
  return {
    requestId,
    tool: identity.tool,
    source: identity.source,
    category,
    decision,
    ...(message !== undefined ? { message } : {}),
  };
}

export function createRequestIdFactory(prefix = 'permission'): () => string {
  let counter = 0;
  return () => {
    counter += 1;
    return `${prefix}-${counter}`;
  };
}

export function emptyTaskUsage(): TaskUsage {
  return {
    inputTokens: null,
    outputTokens: null,
    totalTokens: null,
    costUsd: null,
    costKnown: false,
  };
}

export interface TaskUsagePatch {
  inputTokens?: number | null;
  outputTokens?: number | null;
  totalTokens?: number | null;
  costUsd?: number | null;
}

export function updateTaskUsage(base: TaskUsage, patch: TaskUsagePatch): TaskUsage {
  const readToken = (value: number | null | undefined, fallback: number | null): number | null => {
    if (value === undefined) return fallback;
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.floor(value);
    return null;
  };
  const inputTokens = readToken(patch.inputTokens, base.inputTokens);
  const outputTokens = readToken(patch.outputTokens, base.outputTokens);
  let totalTokens = readToken(patch.totalTokens, base.totalTokens);
  if (totalTokens === null && inputTokens !== null && outputTokens !== null) {
    totalTokens = inputTokens + outputTokens;
  }
  let costUsd = base.costUsd;
  if (patch.costUsd !== undefined) {
    costUsd =
      typeof patch.costUsd === 'number' && Number.isFinite(patch.costUsd) && patch.costUsd >= 0
        ? patch.costUsd
        : null;
  }
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    costUsd,
    costKnown: costUsd !== null || base.costKnown,
  };
}

export function mapHarnessFailureText(text: string): LlmErrorEnvelope | null {
  const lower = text.toLowerCase();
  if (
    /authentication|not authenticated|unauthorized|invalid api key|api key.*(missing|invalid)|login required|please log in|401 unauthorized/.test(
      lower,
    )
  ) {
    return createLlmErrorEnvelope({
      code: 'llm_auth_failed',
      message: 'Harness authentication failed',
      retryable: false,
    });
  }
  if (/rate limit|too many requests|\b429\b/.test(lower)) {
    return createLlmErrorEnvelope({
      code: 'llm_rate_limited',
      message: 'Harness rate limit reached',
    });
  }
  if (/timed out|timeout/.test(lower)) {
    return createLlmErrorEnvelope({ code: 'llm_timeout', message: 'Harness timed out' });
  }
  return null;
}

export function mapHarnessErrorText(
  text: string,
  fallbackMessage = 'Harness reported an error',
): LlmErrorEnvelope {
  return (
    mapHarnessFailureText(text) ??
    createLlmErrorEnvelope({ code: 'llm_unavailable', message: fallbackMessage })
  );
}

export function boundOutputDelta(text: string): { delta: string; truncated: boolean } {
  if (text.length <= HARNESS_MAX_OUTPUT_DELTA) return { delta: text, truncated: false };
  return { delta: text.slice(0, HARNESS_MAX_OUTPUT_DELTA), truncated: true };
}

export interface AdapterFinalizeInput {
  processResult: HarnessRunResult;
  events: readonly HarnessCanonicalEvent[];
  eventsTruncated: boolean;
  droppedEvents: number;
  toolCallCount: number;
  final: { text: string; structured?: JsonValue } | null;
  usage: TaskUsage;
  explicitError?: LlmErrorEnvelope | null;
  fallbackText?: string;
  redactSecrets?: readonly string[];
}

function redactSecretsFromText(text: string, secrets: readonly string[]): string {
  let output = text;
  for (const secret of secrets) {
    if (secret.length > 0 && output.includes(secret))
      output = output.split(secret).join('[redacted]');
  }
  return output;
}

export function finalizeHarnessAdapterRun(input: AdapterFinalizeInput): HarnessAdapterRunResult {
  const { processResult } = input;
  let error: LlmErrorEnvelope | null;
  if (processResult.timedOut || processResult.cancelled || processResult.protocolError !== null) {
    error = processResult.error;
  } else if (processResult.error !== null && processResult.error.code !== 'llm_unavailable') {
    error = processResult.error;
  } else if (processResult.spawnErrorCode !== undefined) {
    error = processResult.error;
  } else {
    error = input.explicitError ?? null;
    if (error === null && processResult.error !== null) {
      error = mapHarnessFailureText(processResult.stderr) ?? processResult.error;
    }
  }
  let final = input.final;
  if (final === null && input.fallbackText !== undefined) {
    final = { text: input.fallbackText };
  }
  if (final !== null && final.text.length > LLM_TASK_RESULT_MAX_LENGTH) {
    final = { ...final, text: final.text.slice(0, LLM_TASK_RESULT_MAX_LENGTH) };
  }
  const secrets = input.redactSecrets ?? [];
  return {
    ok: error === null,
    events: [...input.events],
    eventsTruncated: input.eventsTruncated,
    droppedEvents: input.droppedEvents,
    toolCallCount: input.toolCallCount,
    final,
    usage: input.usage,
    error,
    timedOut: processResult.timedOut,
    cancelled: processResult.cancelled,
    exitCode: processResult.exitCode,
    exitSignal: processResult.exitSignal,
    cleanup: processResult.cleanup,
    stderrTail: redactSecretsFromText(processResult.stderr, secrets),
    stdoutTail: redactSecretsFromText(processResult.stdout, secrets),
    durationMs: processResult.durationMs,
  };
}

export function failedAdapterRunResult(error: LlmErrorEnvelope): HarnessAdapterRunResult {
  return {
    ok: false,
    events: [],
    eventsTruncated: false,
    droppedEvents: 0,
    toolCallCount: 0,
    final: null,
    usage: emptyTaskUsage(),
    error,
    timedOut: error.code === 'llm_timeout',
    cancelled: error.code === 'llm_cancelled',
    exitCode: null,
    exitSignal: null,
    cleanup: {
      spawned: false,
      alreadyExited: false,
      gracefulKillSent: false,
      forcedKillSent: false,
      killAttempts: 0,
      errors: [],
    },
    stderrTail: '',
    stdoutTail: '',
    durationMs: 0,
  };
}

function failedProcessResult(error: LlmErrorEnvelope): HarnessRunResult {
  return {
    events: [],
    stdout: '',
    stderr: '',
    stdoutTruncated: false,
    stderrTruncated: false,
    eventsTruncated: false,
    droppedEvents: 0,
    exitCode: null,
    exitSignal: null,
    timedOut: false,
    cancelled: false,
    stoppedByOwner: false,
    spawnErrorCode: undefined,
    protocolError: null,
    cleanup: {
      spawned: false,
      alreadyExited: false,
      gracefulKillSent: false,
      forcedKillSent: false,
      killAttempts: 0,
      errors: [],
    },
    durationMs: 0,
    error,
  };
}

export interface HarnessStreamControl {
  writeLine(line: string): boolean;
  closeStdin(): void;
  failProtocol(message: string): void;
  clock(): number;
  readonly running: boolean;
}

export interface HarnessStreamHooks {
  onEvent: (event: JsonObject, control: HarnessStreamControl) => void | Promise<void>;
}

export interface HarnessStreamRunResult {
  processResult: HarnessRunResult;
}

async function prepareInvocationFiles(
  files: readonly HarnessFileWrite[],
  reporter: HarnessReporter | undefined,
): Promise<{ written: string[]; errors: string[] }> {
  const written: string[] = [];
  const errors: string[] = [];
  for (const file of files) {
    try {
      await mkdir(dirname(file.path), { recursive: true, mode: 0o700 });
      await writeFile(file.path, file.content, { encoding: 'utf8', mode: file.mode ?? 0o600 });
      written.push(file.path);
    } catch (error) {
      reporter?.(error, { phase: 'harness_config_write' });
      errors.push('harness configuration file could not be written');
      break;
    }
  }
  if (errors.length > 0) {
    await removeInvocationFiles(written, reporter);
  }
  return { written, errors };
}

async function removeInvocationFiles(
  paths: readonly string[],
  reporter: HarnessReporter | undefined,
): Promise<string[]> {
  const errors: string[] = [];
  for (const path of paths) {
    try {
      await rm(path, { force: true });
    } catch (error) {
      reporter?.(error, { phase: 'harness_config_cleanup' });
      errors.push('harness configuration file could not be removed');
    }
  }
  return errors;
}

/** Runs a prepared invocation, wires event hooks, cleans config files, and awaits async handlers. */
export async function runHarnessStream(
  invocation: HarnessInvocation,
  deps: HarnessRunDeps,
  hooks: HarnessStreamHooks,
): Promise<HarnessStreamRunResult> {
  const prepared = await prepareInvocationFiles(invocation.files ?? [], deps.reporter);
  if (prepared.errors.length > 0) {
    return {
      processResult: failedProcessResult(
        createLlmErrorEnvelope({
          code: 'internal',
          message: 'Harness configuration could not be prepared',
        }),
      ),
    };
  }
  const pending: Promise<void>[] = [];
  const callbackErrors: unknown[] = [];
  const harnessRef: { process: HarnessProcess | null } = { process: null };
  const envAllowlist = invocation.envAllowlist ?? deps.envAllowlist;
  const killGraceMs = invocation.killGraceMs ?? deps.killGraceMs;
  const harnessProcess = new HarnessProcess({
    command: invocation.command,
    args: invocation.args,
    cwd: invocation.cwd,
    ...(deps.env !== undefined ? { env: deps.env } : {}),
    ...(envAllowlist !== undefined ? { envAllowlist } : {}),
    ...(invocation.envOverrides !== undefined ? { envOverrides: invocation.envOverrides } : {}),
    ...(invocation.stdin !== null ? { stdinPayload: invocation.stdin } : {}),
    closeStdin: invocation.closeStdin,
    ...(invocation.timeoutMs !== undefined ? { timeoutMs: invocation.timeoutMs } : {}),
    ...(killGraceMs !== undefined ? { killGraceMs } : {}),
    ...(deps.port !== undefined ? { port: deps.port } : {}),
    ...(deps.platform !== undefined ? { platform: deps.platform } : {}),
    ...(deps.now !== undefined ? { now: deps.now } : {}),
    ...(deps.reporter !== undefined ? { reporter: deps.reporter } : {}),
    onEvent: (event) => {
      const current = harnessRef.process;
      if (!current) return;
      const control: HarnessStreamControl = {
        writeLine: (line) => current.writeLine(line),
        closeStdin: () => current.closeStdin(),
        failProtocol: (message) => current.failProtocol(message),
        clock: () => (deps.now ?? Date.now)(),
        running: current.running,
      };
      try {
        const result = hooks.onEvent(event, control);
        if (result !== undefined) {
          pending.push(
            result.catch((error: unknown) => {
              callbackErrors.push(error);
              deps.reporter?.(error, { phase: 'harness_event_handler' });
            }),
          );
        }
      } catch (error) {
        callbackErrors.push(error);
        deps.reporter?.(error, { phase: 'harness_event_handler' });
        current.failInternal('Harness event handler failed');
      }
    },
  });
  harnessRef.process = harnessProcess;
  const processResult = await harnessProcess.start();
  while (pending.length > 0) {
    await Promise.all(pending.splice(0));
  }
  const cleanupErrors = await removeInvocationFiles(prepared.written, deps.reporter);
  if (cleanupErrors.length > 0) {
    processResult.cleanup.errors.push(...cleanupErrors);
  }
  if (callbackErrors.length > 0 && processResult.error === null) {
    processResult.error = createLlmErrorEnvelope({
      code: 'internal',
      message: 'Harness event handler failed',
    });
  }
  return { processResult };
}

export interface HarnessProbeSpec {
  command: string;
  versionArgs?: readonly string[];
  authArgs?: readonly string[];
  /** Optional bounded help probe used to verify exact CLI capability contracts. */
  helpArgs?: readonly string[];
  interpretAuth?: (result: HarnessRunResult) => 'authenticated' | 'unauthenticated' | null;
  extractModels?: (result: HarnessRunResult) => CatalogModel[] | undefined;
  envOverrides?: Record<string, string>;
}

function firstVersionLine(result: HarnessRunResult): string | undefined {
  const source = result.stdout.trim().length > 0 ? result.stdout : result.stderr;
  const line = source
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  if (!line) return undefined;
  const match = /\b\d+\.\d+(?:\.\d+)?(?:[-+][A-Za-z0-9.-]+)?\b/.exec(line);
  return (match?.[0] ?? line).slice(0, 64);
}

/** Probes executable presence, version and optional auth state without installing anything. */
function runProbeProcess(
  spec: HarnessProbeSpec,
  deps: HarnessProbeDeps,
  args: readonly string[],
): Promise<HarnessRunResult> {
  const harnessProcess = new HarnessProcess({
    command: spec.command,
    args,
    cwd: deps.env?.PWD ?? process.cwd(),
    ...(deps.env !== undefined ? { env: deps.env } : {}),
    ...(deps.envAllowlist !== undefined ? { envAllowlist: deps.envAllowlist } : {}),
    ...(spec.envOverrides !== undefined ? { envOverrides: spec.envOverrides } : {}),
    closeStdin: true,
    timeoutMs: deps.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
    ...(deps.killGraceMs !== undefined ? { killGraceMs: deps.killGraceMs } : {}),
    ...(deps.port !== undefined ? { port: deps.port } : {}),
    ...(deps.platform !== undefined ? { platform: deps.platform } : {}),
    ...(deps.reporter !== undefined ? { reporter: deps.reporter } : {}),
    parseEvents: false,
  });
  return harnessProcess.start();
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- probe state mapping
export async function probeHarnessExecutable(
  spec: HarnessProbeSpec,
  deps: HarnessProbeDeps = {},
): Promise<{
  status: ProviderStatusInfo;
  version?: string;
  models?: CatalogModel[];
  helpText?: string;
}> {
  const runProbe = (args: readonly string[]): Promise<HarnessRunResult> =>
    runProbeProcess(spec, deps, args);

  const versionResult = await runProbe(spec.versionArgs ?? ['--version']);
  if (versionResult.spawnErrorCode === 'ENOENT') {
    return { status: { state: 'not_installed', diagnostic: 'Harness executable not found' } };
  }
  if (versionResult.timedOut) {
    return { status: { state: 'unreachable', diagnostic: 'Harness version probe timed out' } };
  }
  if (versionResult.error !== null || versionResult.exitCode !== 0) {
    return { status: { state: 'unreachable', diagnostic: 'Harness version probe failed' } };
  }
  const version = firstVersionLine(versionResult);
  let models: CatalogModel[] | undefined;

  let helpText: string | undefined;
  if (spec.authArgs && spec.authArgs.length > 0) {
    const authResult = await runProbe(spec.authArgs);
    if (authResult.spawnErrorCode === 'ENOENT') {
      return { status: { state: 'not_installed', diagnostic: 'Harness executable not found' } };
    }
    if (authResult.timedOut) {
      return { status: { state: 'unreachable', diagnostic: 'Harness auth probe timed out' } };
    }
    let interpreted: 'authenticated' | 'unauthenticated' | null;
    if (spec.interpretAuth) {
      interpreted = spec.interpretAuth(authResult);
    } else if (authResult.exitCode === 0 && authResult.error === null) {
      interpreted = 'authenticated';
    } else {
      interpreted = 'unauthenticated';
    }
    if (interpreted === 'unauthenticated') {
      return {
        status: { state: 'unauthenticated', diagnostic: 'Harness authentication required' },
        ...(version !== undefined ? { version } : {}),
      };
    }
    if (interpreted === null && authResult.spawnErrorCode !== undefined) {
      return { status: { state: 'unreachable', diagnostic: 'Harness auth probe failed' } };
    }
    if (
      spec.extractModels &&
      authResult.spawnErrorCode === undefined &&
      !authResult.timedOut &&
      authResult.error === null &&
      authResult.exitCode === 0
    ) {
      try {
        models = spec.extractModels(authResult);
      } catch (error) {
        deps.reporter?.(error, { phase: 'harness_probe_models' });
        models = undefined;
      }
    }
  }
  if (spec.helpArgs && spec.helpArgs.length > 0) {
    const helpResult = await runProbe(spec.helpArgs);
    if (
      helpResult.spawnErrorCode === undefined &&
      !helpResult.timedOut &&
      helpResult.error === null &&
      helpResult.exitCode === 0
    ) {
      helpText = helpResult.stdout;
    }
  }
  return {
    status: { state: 'ready' },
    ...(version !== undefined ? { version } : {}),
    ...(models !== undefined ? { models } : {}),
    ...(helpText !== undefined ? { helpText } : {}),
  };
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- manual version scanning avoids regex backtracking
export function parseVersionTuple(version: string | undefined): [number, number, number] | null {
  if (!version) return null;
  const parts: number[] = [];
  let index = 0;
  while (index < version.length && parts.length === 0) {
    const code = version.charCodeAt(index);
    if (code >= 48 && code <= 57) break;
    index += 1;
  }
  while (index < version.length && parts.length < 3) {
    const start = index;
    while (index < version.length) {
      const code = version.charCodeAt(index);
      if (code < 48 || code > 57) break;
      index += 1;
    }
    if (index === start) break;
    parts.push(Number(version.slice(start, index)));
    if (version[index] !== '.' || parts.length >= 3) break;
    index += 1;
  }
  if (parts.length < 2) return null;
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
}

export function supportsMinimumVersion(version: string | undefined, minimum: string): boolean {
  const current = parseVersionTuple(version);
  const required = parseVersionTuple(minimum);
  if (!current || !required) return false;
  for (let index = 0; index < 3; index += 1) {
    const left = current[index] ?? 0;
    const right = required[index] ?? 0;
    if (left > right) return true;
    if (left < right) return false;
  }
  return true;
}
