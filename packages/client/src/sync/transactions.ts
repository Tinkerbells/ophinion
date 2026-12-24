// New file (not derived from Paseo): client transaction submission over a SyncHost.

import type {
  SyncErrorEnvelope,
  SyncResponsePayload,
  SyncTransactionRequest,
  SyncTransactionResponse,
} from '@ophinion/protocol/sync/descriptor';
import type { SyncTransactionDescriptor } from '@ophinion/protocol/sync/transaction';
import { RetryPolicy, type RetryPolicyOptions, type RetryScheduler } from './backoff.js';
import { SyncRpcError, type SyncHost } from './host.js';
import type { SyncOptimisticHandle, SyncOptimisticOverlay } from './overlays.js';
import type { SyncedStoreRegistry } from './registry.js';

export interface SubmitTransactionInput {
  transaction: SyncTransactionDescriptor;
  args: unknown;
  intent: unknown;
  /** Optional optimistic overlay layered over the target partition while the transaction runs. */
  overlay?: SyncOptimisticOverlay<unknown>;
  requestId?: string;
  /** Optional daemon sync id the intent was based on. */
  baseSyncId?: number;
}

export interface SyncTransactionResult {
  readonly status: 'accepted' | 'rejected';
  readonly transactionId: number;
  readonly syncId: number | null;
  readonly error: SyncErrorEnvelope | null;
}

export interface SyncTransactionClientOptions {
  host: SyncHost;
  clientId: string;
  registry: SyncedStoreRegistry;
  scheduler?: RetryScheduler;
  onError?: (error: unknown, context: string) => void;
  /** Maximum transactions queued (in flight or pending) per partition. Default 64. */
  maxQueuedPerPartition?: number;
  /** Backoff and retry scheduler for unknown-outcome retries. */
  backoff?: Partial<RetryPolicyOptions>;
}

interface QueueEntry {
  readonly transaction: SyncTransactionDescriptor;
  readonly args: unknown;
  readonly intent: unknown;
  readonly requestId: string;
  readonly baseSyncId: number | undefined;
  readonly partitionKey: string;
  readonly transactionId: number;
  readonly handle: SyncOptimisticHandle | null;
  readonly overlayKey: string | undefined;
  settled: boolean;
  inFlight: boolean;
  resolve: (result: SyncTransactionResult) => void;
}

const MAX_TRANSACTION_RETRY_DELAY_MS = 30_000;

/** Bounded per-partition FIFO ring. No `Array.shift`; head index advances on dequeue. */
class TransactionRing {
  private readonly slots: (QueueEntry | undefined)[];
  private head = 0;
  private count = 0;
  private readonly max: number;

  constructor(max: number) {
    this.max = max;
    this.slots = new Array(max).fill(undefined);
  }

  get size(): number {
    return this.count;
  }

  get isFull(): boolean {
    return this.count >= this.max;
  }

  push(entry: QueueEntry): boolean {
    if (this.count >= this.max) return false;
    this.slots[(this.head + this.count) % this.max] = entry;
    this.count += 1;
    return true;
  }

  peek(): QueueEntry | null {
    if (this.count === 0) return null;
    return this.slots[this.head] ?? null;
  }

  shift(): QueueEntry | null {
    if (this.count === 0) return null;
    const entry = this.slots[this.head];
    this.slots[this.head] = undefined;
    this.head = (this.head + 1) % this.max;
    this.count -= 1;
    return entry ?? null;
  }

  remove(entry: QueueEntry): void {
    if (this.count === 0) return;
    const kept: QueueEntry[] = [];
    for (let index = 0; index < this.count; index += 1) {
      const candidate = this.slots[(this.head + index) % this.max];
      if (candidate && candidate !== entry) kept.push(candidate);
    }
    this.slots.fill(undefined);
    this.head = 0;
    this.count = 0;
    for (const candidate of kept) this.push(candidate);
  }
}

/**
 * Submits transactions over the host with monotonic ids and bounded per-partition FIFO queues.
 * Disconnected submits fail fast with `unavailable` and roll back their overlay; there is no
 * durable offline queue and no overlay persistence.
 */
export class SyncTransactionClient {
  private readonly host: SyncHost;
  private readonly clientId: string;
  private readonly registry: SyncedStoreRegistry;
  private readonly onError: ((error: unknown, context: string) => void) | undefined;
  private readonly maxQueuedPerPartition: number;
  private readonly queues = new Map<string, TransactionRing>();
  private readonly retryPolicies = new Map<string, RetryPolicy>();
  private readonly retryOptions: RetryPolicyOptions;
  private nextTransactionId = 1;
  private isConnected = true;
  private disposed = false;

  constructor(options: SyncTransactionClientOptions) {
    this.host = options.host;
    this.clientId = options.clientId;
    this.registry = options.registry;
    this.onError = options.onError;
    this.maxQueuedPerPartition = options.maxQueuedPerPartition ?? 64;
    this.retryOptions = {
      initialMs: options.backoff?.initialMs ?? 1000,
      maxMs: options.backoff?.maxMs ?? MAX_TRANSACTION_RETRY_DELAY_MS,
      factor: options.backoff?.factor ?? 2,
      ...((options.scheduler ?? options.backoff?.scheduler)
        ? { scheduler: options.scheduler ?? options.backoff?.scheduler }
        : {}),
    };
  }

  /** Marks the connection as available; resumes queued unknown-outcome retries. */
  connected(): void {
    this.isConnected = true;
    if (this.disposed) return;
    for (const policy of this.retryPolicies.values()) {
      policy.cancel();
      policy.reset();
    }
    for (const queue of this.queues.values()) {
      const head = queue.peek();
      if (head && !head.settled && !head.inFlight) void this.send(head);
    }
  }

  /** Marks the connection down; queued transactions wait for reconnect (same-id retry). */
  disconnected(): void {
    this.isConnected = false;
    for (const policy of this.retryPolicies.values()) policy.cancel();
    for (const queue of this.queues.values()) {
      const head = queue.peek();
      if (head) head.inFlight = false;
    }
  }

  /** Rejects all queued work and stops accepting submissions. */
  dispose(): void {
    this.disposed = true;
    this.isConnected = false;
    for (const policy of this.retryPolicies.values()) policy.cancel();
    this.retryPolicies.clear();
    for (const queue of Array.from(this.queues.values())) {
      for (;;) {
        const entry = queue.shift();
        if (!entry) break;
        this.finish(entry, {
          status: 'rejected',
          transactionId: entry.transactionId,
          syncId: null,
          error: unavailableEnvelope('Transaction client disposed'),
        });
      }
    }
    this.queues.clear();
  }

  /** Submits one transaction. The returned promise settles once accepted or rejected. */
  submit(input: SubmitTransactionInput): Promise<SyncTransactionResult> {
    const partitionKey = JSON.stringify([
      input.transaction.prefix,
      input.transaction.key(input.args),
    ]);
    const transactionId = this.nextTransactionId++;
    if (this.disposed) {
      return Promise.resolve({
        status: 'rejected',
        transactionId,
        syncId: null,
        error: unavailableEnvelope('Transaction client disposed'),
      });
    }
    const handle = input.overlay
      ? this.registry.optimisticByKey(partitionKey, input.overlay)
      : null;
    if (!this.isConnected) {
      handle?.rollback();
      return Promise.resolve({
        status: 'rejected',
        transactionId,
        syncId: null,
        error: unavailableEnvelope('Disconnected'),
      });
    }
    let queue = this.queues.get(partitionKey);
    if (!queue) {
      queue = new TransactionRing(this.maxQueuedPerPartition);
      this.queues.set(partitionKey, queue);
    }
    if (queue.isFull) {
      handle?.rollback();
      return Promise.resolve({
        status: 'rejected',
        transactionId,
        syncId: null,
        error: {
          code: 'too_large',
          message: `Transaction queue for ${partitionKey} is full`,
          retryable: false,
        },
      });
    }
    let resolve!: (result: SyncTransactionResult) => void;
    const promise = new Promise<SyncTransactionResult>((done) => {
      resolve = done;
    });
    const entry: QueueEntry = {
      transaction: input.transaction,
      args: input.args,
      intent: input.intent,
      requestId: input.requestId ?? `tx-${this.clientId}-${transactionId}`,
      baseSyncId: input.baseSyncId,
      partitionKey,
      transactionId,
      handle,
      overlayKey: input.overlay?.key,
      settled: false,
      inFlight: false,
      resolve,
    };
    queue.push(entry);
    if (queue.size === 1) void this.send(entry);
    return promise;
  }

  private async send(entry: QueueEntry): Promise<void> {
    if (entry.settled || this.disposed || entry.inFlight) return;
    entry.inFlight = true;
    const message: SyncTransactionRequest = {
      requestId: entry.requestId,
      clientId: this.clientId,
      transactionId: entry.transactionId,
      args: entry.args,
      intent: entry.intent,
      ...(entry.baseSyncId !== undefined ? { baseSyncId: entry.baseSyncId } : {}),
    };
    try {
      const response = await this.host.request(
        {
          type: entry.transaction.requestType,
          ...message,
        },
        entry.transaction.responseType,
      );
      entry.inFlight = false;
      this.handleResponse(entry, unwrapTransactionResponse(response));
    } catch (error) {
      entry.inFlight = false;
      this.handleFailure(entry, error);
    }
  }

  private handleResponse(entry: QueueEntry, payload: SyncTransactionResponse): void {
    if (entry.settled) return;
    if (payload.status !== 'accepted' && payload.status !== 'rejected') {
      if (payload.error) this.handleFailure(entry, new SyncRpcError(payload.error));
      return;
    }
    if (payload.status === 'accepted') {
      const result: SyncTransactionResult = {
        status: 'accepted',
        transactionId: entry.transactionId,
        syncId: payload.syncId,
        error: null,
      };
      entry.handle?.commit();
      this.finish(entry, result);
      return;
    }
    const envelope: SyncErrorEnvelope = payload.error ?? {
      code: 'rejected',
      message: 'Transaction rejected',
      retryable: false,
    };
    this.registry.rejectTransaction(
      entry.partitionKey,
      envelope,
      entry.overlayKey,
      entry.handle ?? undefined,
    );
    this.finish(entry, {
      status: 'rejected',
      transactionId: entry.transactionId,
      syncId: null,
      error: envelope,
    });
  }

  private handleFailure(entry: QueueEntry, error: unknown): void {
    if (entry.settled) return;
    const envelope = error instanceof SyncRpcError ? error.envelope : null;
    if (envelope && !envelope.retryable) {
      this.registry.rejectTransaction(
        entry.partitionKey,
        envelope,
        entry.overlayKey,
        entry.handle ?? undefined,
      );
      this.finish(entry, {
        status: 'rejected',
        transactionId: entry.transactionId,
        syncId: null,
        error: envelope,
      });
      return;
    }
    // Unknown outcome (transport failure or retryable envelope): keep queued, retry same
    // clientId:transactionId once connected. Reconnect triggers an immediate retry; a periodic
    // bounded retry handles a live connection whose response was lost.
    this.report(error, `transaction ${this.clientId}:${entry.transactionId}`);
    if (!this.isConnected) return;
    let policy = this.retryPolicies.get(entry.partitionKey);
    if (!policy) {
      policy = new RetryPolicy(this.retryOptions);
      this.retryPolicies.set(entry.partitionKey, policy);
    }
    if (policy.hasTimer()) return;
    policy.schedule(() => {
      if (this.disposed || !this.isConnected || entry.settled) return;
      void this.send(entry);
    });
  }

  private report(error: unknown, context: string): void {
    if (this.onError) this.onError(error, context);
    else console.error(`[ophinion/client] ${context}`, error);
  }

  private finish(entry: QueueEntry, result: SyncTransactionResult): void {
    if (entry.settled) return;
    entry.settled = true;
    const queue = this.queues.get(entry.partitionKey);
    if (queue) {
      queue.remove(entry);
      const next = queue.peek();
      if (queue.size === 0) {
        this.queues.delete(entry.partitionKey);
        this.retryPolicies.get(entry.partitionKey)?.cancel();
        this.retryPolicies.delete(entry.partitionKey);
      }
      if (next && !next.settled) void this.send(next);
    }
    entry.resolve(result);
  }
}

function unwrapTransactionResponse(
  response: SyncResponsePayload<unknown, unknown> | Record<string, unknown>,
): SyncTransactionResponse {
  if ('payload' in response && response.payload && typeof response.payload === 'object') {
    return response.payload as SyncTransactionResponse;
  }
  return response as unknown as SyncTransactionResponse;
}

function unavailableEnvelope(message: string): SyncErrorEnvelope {
  return { code: 'unavailable', message, retryable: true };
}
