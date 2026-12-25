// Test-only child fixture: boots the real daemon runtime over loopback and exposes explicit IPC
// barriers around durable learning journal commits. It is never imported by production code.

import { LearningJournal } from '../learning/index.js';
import type { CommitMutationInput, LearningCommitOutcome } from '../learning/journal.js';
import { createDaemonRuntime } from './composition.js';
import { RuntimeDispatcher } from './routes.js';

type BarrierPhase = 'before' | 'after';

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function send(message: Record<string, unknown>): void {
  try {
    process.send?.(message);
  } catch {
    // The parent process is gone; nothing left to notify.
  }
}

let armedBarrier: BarrierPhase | null = null;
let releaseGate: (() => void) | undefined;

const originalCommitMutation = LearningJournal.prototype.commitMutation;
LearningJournal.prototype.commitMutation = async function commitMutationWithBarrier(
  this: LearningJournal,
  input: CommitMutationInput,
): Promise<LearningCommitOutcome> {
  const phase = armedBarrier;
  if (phase === null) return originalCommitMutation.call(this, input);
  armedBarrier = null;
  const gate = deferred<void>();
  releaseGate = gate.resolve;
  const receipt = input.receipt;
  const identity = {
    syncId: input.syncId,
    clientId: receipt?.clientId ?? null,
    transactionId: receipt?.transactionId ?? null,
  };
  if (phase === 'before') {
    send({ type: 'barrier', phase, ...identity });
    await gate.promise;
    return originalCommitMutation.call(this, input);
  }
  const result = await originalCommitMutation.call(this, input);
  send({ type: 'barrier', phase, ...identity, status: result.status });
  await gate.promise;
  return result;
};

const originalDispatch = RuntimeDispatcher.prototype.dispatch;
RuntimeDispatcher.prototype.dispatch = async function dispatchWithIpc(
  this: RuntimeDispatcher,
  connection,
  message,
): Promise<void> {
  if (typeof message === 'object' && message !== null && !Array.isArray(message)) {
    const record = message as Record<string, unknown>;
    send({
      type: 'dispatch',
      requestId: typeof record.requestId === 'string' ? record.requestId : null,
      messageType: typeof record.type === 'string' ? record.type : null,
      clientId: typeof record.clientId === 'string' ? record.clientId : null,
      transactionId: typeof record.transactionId === 'number' ? record.transactionId : null,
    });
  }
  return originalDispatch.call(this, connection, message);
};

async function main(): Promise<void> {
  if (process.send === undefined) {
    throw new Error('Recovery child fixture requires an IPC channel');
  }
  const dataDir = process.env.RECOVERY_CHILD_DATA_DIR;
  const token = process.env.RECOVERY_CHILD_TOKEN;
  if (dataDir === undefined || dataDir.length === 0) {
    throw new Error('Recovery child fixture requires RECOVERY_CHILD_DATA_DIR');
  }
  if (token === undefined || token.length === 0) {
    throw new Error('Recovery child fixture requires RECOVERY_CHILD_TOKEN');
  }

  const runtime = await createDaemonRuntime({
    dataDir,
    token,
    host: '127.0.0.1',
    port: 0,
    onError: (error, context) => {
      send({
        type: 'daemon-error',
        context,
        message: error instanceof Error ? error.message : String(error),
      });
    },
  });

  const delivery = runtime.delivery;
  const originalDetachSource = delivery.detachSource;
  delivery.detachSource = async (source) => {
    await originalDetachSource.call(delivery, source);
    send({ type: 'detached', owners: delivery.owners().length });
  };

  let stopping = false;
  const stopChild = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    try {
      await runtime.stop();
    } catch (error) {
      send({
        type: 'daemon-error',
        context: 'stop',
        message: error instanceof Error ? error.message : String(error),
      });
      process.exitCode = 1;
    }
    if (process.connected) process.disconnect();
  };

  process.on('message', (raw: unknown) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return;
    const message = raw as Record<string, unknown>;
    if (message.type === 'arm') {
      if (message.phase !== 'before' && message.phase !== 'after') {
        send({ type: 'ipc-error', message: 'Barrier phase must be before or after' });
        return;
      }
      armedBarrier = message.phase;
      send({ type: 'armed', phase: armedBarrier });
      return;
    }
    if (message.type === 'release') {
      const release = releaseGate;
      releaseGate = undefined;
      release?.();
      send({ type: 'released' });
      return;
    }
    if (message.type === 'diagnostics') {
      send({
        type: 'diagnostics.response',
        id: message.id ?? null,
        owners: runtime.delivery.owners().length,
        journalSeq: runtime.learning.journalSeq,
        concepts: runtime.learning.conceptViews().length,
      });
      return;
    }
    if (message.type === 'stop') {
      void stopChild();
    }
  });
  process.once('SIGTERM', () => {
    void stopChild();
  });
  process.once('SIGINT', () => {
    void stopChild();
  });

  const address = await runtime.start();
  send({
    type: 'ready',
    url: address.url,
    host: address.host,
    port: address.port,
    pid: process.pid,
  });
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  send({ type: 'fatal', message });
  console.error(`[recovery-child-fixture] ${message}`);
  process.exitCode = 1;
  if (process.connected) process.disconnect();
});
