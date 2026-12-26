import { Worker } from 'node:worker_threads';

const CHECKPOINT_INTERVAL_MS = 1000;
const MAX_BACKOFF_MS = 30_000;
const STOP_TIMEOUT_MS = 2000;
const RUNNING = 0;
const STOPPING = 1;
const NOT_STOPPED = 0;
const STOPPED = 1;
const CHECKPOINTER_PRAGMAS = 'PRAGMA synchronous = NORMAL; PRAGMA checkpoint_fullfsync = ON';

/**
 * Worker entry point. It waits on shared state so a stop request wakes it immediately, runs a
 * passive checkpoint every interval, and backs off exponentially on transient failures.
 */
const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const state = new Int32Array(workerData.state);
const describe = (error) => String(error && error.message ? error.message : error);
let connection;
try {
  const sqlite =
    typeof process.getBuiltinModule === "function"
      ? process.getBuiltinModule("node:sqlite")
      : undefined;
  if (!sqlite) {
    throw new Error("node:sqlite is unavailable in Node.js " + process.versions.node);
  }
  connection = new sqlite.DatabaseSync(workerData.path, {
    timeout: workerData.busyTimeoutMs,
  });
  if (typeof connection.isTransaction !== "boolean") {
    throw new Error(
      "node:sqlite in Node.js " + process.versions.node + " does not expose transaction state",
    );
  }
  let pragmasApplied = false;
  let consecutiveFailures = 0;
  let waitMs = workerData.intervalMs;
  while (Atomics.wait(state, 0, workerData.running, waitMs) === "timed-out") {
    try {
      if (!pragmasApplied) {
        connection.exec(workerData.pragmas);
        pragmasApplied = true;
      }
      connection.prepare("PRAGMA wal_checkpoint(PASSIVE)").get();
      if (consecutiveFailures > 0) {
        const previousFailures = consecutiveFailures;
        consecutiveFailures = 0;
        waitMs = workerData.intervalMs;
        parentPort.postMessage({ kind: "recovered", previousFailures });
      } else {
        waitMs = workerData.intervalMs;
      }
    } catch (error) {
      consecutiveFailures += 1;
      waitMs = Math.min(
        workerData.maxBackoffMs,
        workerData.intervalMs * 2 ** Math.min(consecutiveFailures - 1, 20),
      );
      parentPort.postMessage({
        kind: "failed",
        error: describe(error),
        consecutiveFailures,
        nextRetryMs: waitMs,
      });
    }
  }
} catch (error) {
  parentPort.postMessage({ kind: "fatal", error: describe(error) });
} finally {
  try {
    connection && connection.close();
  } catch {
    // The worker is already leaving; a close failure must not escape.
  }
  Atomics.store(state, 1, workerData.stopped);
  Atomics.notify(state, 1);
}
`;

interface FailedWorkerMessage {
  readonly kind: 'failed';
  readonly error: string;
  readonly consecutiveFailures: number;
  readonly nextRetryMs: number;
}

interface RecoveredWorkerMessage {
  readonly kind: 'recovered';
  readonly previousFailures: number;
}

interface FatalWorkerMessage {
  readonly kind: 'fatal';
  readonly error: string;
}

type WorkerMessage = FailedWorkerMessage | RecoveredWorkerMessage | FatalWorkerMessage;

export interface WalCheckpointerOptions {
  readonly path: string;
  readonly onExit: () => void;
  readonly onWarning?: (message: string, error?: unknown) => void;
  readonly busyTimeoutMs?: number;
}

function readWorkerMessage(value: unknown): WorkerMessage | undefined {
  if (typeof value !== 'object' || value === null || !('kind' in value)) return undefined;
  if (value.kind === 'fatal' && 'error' in value && typeof value.error === 'string') {
    return { kind: 'fatal', error: value.error };
  }
  if (
    value.kind === 'recovered' &&
    'previousFailures' in value &&
    typeof value.previousFailures === 'number'
  ) {
    return { kind: 'recovered', previousFailures: value.previousFailures };
  }
  if (
    value.kind === 'failed' &&
    'error' in value &&
    typeof value.error === 'string' &&
    'consecutiveFailures' in value &&
    typeof value.consecutiveFailures === 'number' &&
    'nextRetryMs' in value &&
    typeof value.nextRetryMs === 'number'
  ) {
    return {
      kind: 'failed',
      error: value.error,
      consecutiveFailures: value.consecutiveFailures,
      nextRetryMs: value.nextRetryMs,
    };
  }
  return undefined;
}

function safeWarning(
  onWarning: ((message: string, error?: unknown) => void) | undefined,
  message: string,
  error?: unknown,
): void {
  if (onWarning === undefined) return;
  try {
    onWarning(message, error);
  } catch {
    // A warning reporter must never fail the database or the worker exit path.
  }
}

/**
 * Copies committed WAL pages into the database file from a worker thread. Routine checkpoints
 * never run on the thread committing writes; the worker stops promptly through shared state.
 */
export class WalCheckpointer {
  private readonly state = new Int32Array(new SharedArrayBuffer(8));
  private readonly worker: Worker;
  private stopped = false;

  constructor(options: WalCheckpointerOptions) {
    const { onWarning } = options;
    this.worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: {
        path: options.path,
        state: this.state.buffer,
        intervalMs: CHECKPOINT_INTERVAL_MS,
        maxBackoffMs: MAX_BACKOFF_MS,
        busyTimeoutMs: options.busyTimeoutMs,
        pragmas: CHECKPOINTER_PRAGMAS,
        running: RUNNING,
        stopped: STOPPED,
      },
      stderr: true,
    });
    this.worker.stderr.resume();
    this.worker.on('message', (message: unknown) => {
      this.handleMessage(message, onWarning);
    });
    this.worker.on('error', (error) => {
      safeWarning(onWarning, 'Database WAL checkpointer failed', error);
    });
    this.worker.on('exit', () => {
      if (this.stopped) return;
      try {
        options.onExit();
      } catch (error) {
        safeWarning(onWarning, 'Database WAL checkpointer exit handling failed', error);
      }
    });
    this.worker.unref();
  }

  /** Stops the worker, waiting at most about two seconds for its connection to close. */
  stop(): boolean {
    if (this.stopped) return true;
    this.stopped = true;
    Atomics.store(this.state, 0, STOPPING);
    Atomics.notify(this.state, 0);
    const stopped = Atomics.wait(this.state, 1, NOT_STOPPED, STOP_TIMEOUT_MS) !== 'timed-out';
    void this.worker.terminate().catch(() => undefined);
    return stopped;
  }

  private handleMessage(
    value: unknown,
    onWarning: ((message: string, error?: unknown) => void) | undefined,
  ): void {
    const message = readWorkerMessage(value);
    if (message === undefined) return;
    if (message.kind === 'fatal') {
      safeWarning(onWarning, 'Database WAL checkpointer failed', new Error(message.error));
      return;
    }
    if (message.kind === 'recovered') {
      safeWarning(
        onWarning,
        `Database WAL checkpointer recovered after ${message.previousFailures} failed attempts`,
      );
      return;
    }
    safeWarning(
      onWarning,
      `Database WAL checkpoint failed; retrying in ${message.nextRetryMs} ms`,
      new Error(message.error),
    );
  }
}
