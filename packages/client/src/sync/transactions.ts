// New file (not derived from Paseo): client transaction submission over a SyncHost.

import {
  RUNTIME_CLIENT_ID_MAX_LENGTH,
  RUNTIME_REQUEST_ID_MAX_LENGTH,
} from '@ophinion/protocol/runtime/descriptor';
import type {
  SyncErrorEnvelope,
  SyncResponsePayload,
  SyncTransactionRequest,
} from '@ophinion/protocol/sync/descriptor';
import type { SyncTransactionDescriptor } from '@ophinion/protocol/sync/transaction';
import { RetryPolicy, type RetryPolicyOptions, type RetryScheduler } from './backoff.js';
import { SyncRpcError, type SyncHost } from './host.js';
import type { SyncOptimisticHandle, SyncOptimisticOverlay } from './overlays.js';
import { toEnvelope } from './partition.js';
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
  readonly status: 'accepted' | 'rejected' | 'unknown';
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
  /** Wire client identity pinned on first send; resends never rekey an attempt. */
  wireClientId: string | null;
  settled: boolean;
  inFlight: boolean;
  malformedRetries: number;
  resolve: (result: SyncTransactionResult) => void;
}

type ParsedTransactionResponse =
  | { kind: 'accepted'; syncId: number }
  | { kind: 'rejected'; error: SyncErrorEnvelope }
  | { kind: 'malformed'; reason: string };

const MAX_TRANSACTION_RETRY_DELAY_MS = 30_000;
/** Malformed replies get one same-id retry before the outcome is reported unknown. */
const MAX_MALFORMED_RETRIES = 1;
const MAX_WIRE_CLIENT_ID_LENGTH = Math.min(
  RUNTIME_REQUEST_ID_MAX_LENGTH,
  RUNTIME_CLIENT_ID_MAX_LENGTH,
);
const SYNC_ERROR_CODES: Record<SyncErrorEnvelope['code'], true> = {
  invalid_request: true,
  unauthorized: true,
  not_found: true,
  conflict: true,
  rejected: true,
  too_large: true,
  unsupported: true,
  unavailable: true,
  timeout: true,
  internal: true,
};

let generatedSessionCounter = 0;

function createSessionToken(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') return cryptoApi.randomUUID();
  if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    cryptoApi.getRandomValues(bytes);
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  }
  return `${Date.now().toString(36)}${(++generatedSessionCounter).toString(36)}`;
}

/** Scopes a configured identity to one opaque transaction session within wire bounds. */
function createSessionClientId(base: string, token: string): string {
  // Pre-receipt clients ended in a bare token. Migrated journals fence those sessions.
  const suffix = `-${token}:v2`;
  const maxBase = MAX_WIRE_CLIENT_ID_LENGTH - suffix.length;
  const prefix = base.length > maxBase ? base.slice(0, Math.max(0, maxBase)) : base;
  return prefix.length > 0 ? `${prefix}${suffix}` : `${token}:v2`;
}

function isAmbiguousOutcomeEnvelope(envelope: SyncErrorEnvelope): boolean {
  return (
    envelope.domainCode === 'sync.transaction_session_retired' ||
    envelope.domainCode === 'sync.transaction_expired'
  );
}

/** Bounded per-partition FIFO ring. No `Array.shift`; only the head is ever removed. */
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
}

/**
 * Submits transactions over the host with session-scoped identities and bounded per-partition
 * FIFO queues. Disconnected submits fail fast with `unavailable` and roll back their overlay;
 * there is no durable offline queue and no overlay persistence.
 */
export class SyncTransactionClient {
  private readonly host: SyncHost;
  private readonly configuredClientId: string;
  private clientId: string;
  private sessionToken: string;
  private readonly registry: SyncedStoreRegistry;
  private readonly onError: ((error: unknown, context: string) => void) | undefined;
  private readonly maxQueuedPerPartition: number;
  private readonly queues = new Map<string, TransactionRing>();
  private readonly retryPolicies = new Map<string, RetryPolicy>();
  private readonly reconcileGates = new Map<string, Promise<void>>();
  private readonly pendingReconcile = new Set<string>();
  private sessionBarrierKeys: Set<string> | null = null;
  private readonly retryOptions: RetryPolicyOptions;
  private nextTransactionId = 1;
  /** Bumped on disconnect and disposal so in-flight sends and timers from older attempts no-op. */
  private generation = 0;
  private isConnected = true;
  private disposed = false;

  constructor(options: SyncTransactionClientOptions) {
    this.host = options.host;
    this.configuredClientId = options.clientId;
    this.sessionToken = createSessionToken();
    this.clientId = createSessionClientId(this.configuredClientId, this.sessionToken);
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
    if (this.disposed) return;
    this.isConnected = true;
    for (const policy of this.retryPolicies.values()) {
      policy.cancel();
      policy.reset();
    }
    for (const partitionKey of Array.from(this.pendingReconcile)) {
      this.startReconcileGate(partitionKey);
    }
    for (const [partitionKey, queue] of this.queues) {
      if (this.pendingReconcile.has(partitionKey)) continue;
      const head = queue.peek();
      if (head && !head.settled && !head.inFlight && !this.isBlockedBySessionBarrier(head)) {
        void this.send(head);
      }
    }
  }

  /** Marks the connection down; queued transactions wait for reconnect (same-id retry). */
  disconnected(): void {
    if (this.disposed) return;
    this.isConnected = false;
    this.generation += 1;
    for (const policy of this.retryPolicies.values()) policy.cancel();
    this.reconcileGates.clear();
    for (const queue of this.queues.values()) {
      const head = queue.peek();
      if (head) head.inFlight = false;
    }
  }

  /** Rejects all queued work, rolls back their overlays and stops accepting submissions. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.isConnected = false;
    this.generation += 1;
    for (const policy of this.retryPolicies.values()) policy.cancel();
    this.retryPolicies.clear();
    for (const queue of Array.from(this.queues.values())) {
      for (;;) {
        const entry = queue.shift();
        if (!entry) break;
        this.settleWithoutDispatch(entry, unavailableEnvelope('Transaction client disposed'));
      }
    }
    this.queues.clear();
    this.reconcileGates.clear();
    this.pendingReconcile.clear();
    this.sessionBarrierKeys = null;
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
      requestId: input.requestId ?? `tx-${this.sessionToken}-${transactionId}`,
      baseSyncId: input.baseSyncId,
      partitionKey,
      transactionId,
      handle,
      overlayKey: input.overlay?.key,
      wireClientId: null,
      settled: false,
      inFlight: false,
      malformedRetries: 0,
      resolve,
    };
    queue.push(entry);
    if (
      queue.size === 1 &&
      !this.pendingReconcile.has(partitionKey) &&
      !this.isSessionBarrierBlocked()
    ) {
      void this.send(entry);
    }
    return promise;
  }

  private async send(entry: QueueEntry): Promise<void> {
    if (entry.settled || this.disposed || entry.inFlight || !this.isConnected) return;
    if (this.isBlockedBySessionBarrier(entry)) return;
    const generation = this.generation;
    entry.wireClientId ??= this.clientId;
    entry.inFlight = true;
    const message: SyncTransactionRequest = {
      requestId: entry.requestId,
      clientId: entry.wireClientId,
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
      if (generation !== this.generation || this.disposed || entry.settled) return;
      entry.inFlight = false;
      this.handleResponse(entry, response);
    } catch (error) {
      if (generation !== this.generation || this.disposed || entry.settled) return;
      entry.inFlight = false;
      this.handleFailure(entry, error);
    }
  }

  private handleResponse(
    entry: QueueEntry,
    response: SyncResponsePayload<unknown, unknown> | Record<string, unknown>,
  ): void {
    if (entry.settled) return;
    const parsed = parseTransactionResponse(response, entry.requestId, entry.transactionId);
    switch (parsed.kind) {
      case 'malformed':
        this.handleMalformed(entry, parsed.reason);
        return;
      case 'accepted':
        entry.handle?.commit(parsed.syncId);
        this.finish(entry, {
          status: 'accepted',
          transactionId: entry.transactionId,
          syncId: parsed.syncId,
          error: null,
        });
        return;
      case 'rejected':
        if (isAmbiguousOutcomeEnvelope(parsed.error)) {
          this.handleAmbiguousOutcome(entry, parsed.error);
          return;
        }
        this.registry.rejectTransaction(
          entry.partitionKey,
          parsed.error,
          entry.overlayKey,
          entry.handle ?? undefined,
        );
        this.finish(entry, {
          status: 'rejected',
          transactionId: entry.transactionId,
          syncId: null,
          error: parsed.error,
        });
    }
  }

  private handleAmbiguousOutcome(entry: QueueEntry, envelope: SyncErrorEnvelope): void {
    if (entry.settled) return;
    if (envelope.domainCode === 'sync.transaction_session_retired') {
      this.retireTransactionSession(entry, envelope);
      return;
    }
    this.abortUnknownOutcome(entry, new SyncRpcError(envelope), envelope);
  }

  private retireTransactionSession(triggeringEntry: QueueEntry, envelope: SyncErrorEnvelope): void {
    const retiredClientId = triggeringEntry.wireClientId ?? this.clientId;
    const affected = this.sentEntriesForSession(retiredClientId);
    if (!affected.includes(triggeringEntry)) affected.push(triggeringEntry);
    this.sessionBarrierKeys ??= new Set<string>();
    for (const entry of affected) this.sessionBarrierKeys.add(entry.partitionKey);
    for (const entry of affected) {
      this.abortUnknownOutcome(entry, new SyncRpcError(envelope), envelope);
    }
    this.rotateSession();
  }

  private sentEntriesForSession(clientId: string): QueueEntry[] {
    const entries: QueueEntry[] = [];
    for (const queue of this.queues.values()) {
      const head = queue.peek();
      if (head && !head.settled && head.wireClientId === clientId) entries.push(head);
    }
    return entries;
  }

  private isSessionBarrierBlocked(): boolean {
    return this.sessionBarrierKeys !== null && this.sessionBarrierKeys.size > 0;
  }

  private isBlockedBySessionBarrier(entry: QueueEntry): boolean {
    return entry.wireClientId === null && this.isSessionBarrierBlocked();
  }

  private completeSessionBarrierKey(partitionKey: string): void {
    const keys = this.sessionBarrierKeys;
    if (!keys) return;
    keys.delete(partitionKey);
    if (keys.size > 0) return;
    this.sessionBarrierKeys = null;
    this.advanceAllQueues();
  }

  private advanceAllQueues(): void {
    if (this.disposed || !this.isConnected) return;
    for (const [partitionKey, queue] of this.queues) {
      if (this.pendingReconcile.has(partitionKey)) continue;
      const head = queue.peek();
      if (head && !head.settled && !head.inFlight && !this.isBlockedBySessionBarrier(head)) {
        void this.send(head);
      }
    }
  }

  private rotateSession(): void {
    this.sessionToken = createSessionToken();
    this.clientId = createSessionClientId(this.configuredClientId, this.sessionToken);
  }

  private handleMalformed(entry: QueueEntry, reason: string): void {
    if (entry.settled) return;
    const error = new Error(`Malformed transaction response: ${reason}`);
    if (entry.malformedRetries >= MAX_MALFORMED_RETRIES) {
      this.abortUnknownOutcome(entry, error);
      return;
    }
    entry.malformedRetries += 1;
    this.report(error, `transaction ${this.clientId}:${entry.transactionId} malformed reply`);
    this.scheduleRetry(entry);
  }

  private handleFailure(entry: QueueEntry, error: unknown): void {
    if (entry.settled) return;
    const envelope = error instanceof SyncRpcError ? error.envelope : null;
    if (envelope && isAmbiguousOutcomeEnvelope(envelope)) {
      this.handleAmbiguousOutcome(entry, envelope);
      return;
    }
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
    this.scheduleRetry(entry);
  }

  private scheduleRetry(entry: QueueEntry): void {
    if (entry.settled || this.disposed || !this.isConnected) return;
    let policy = this.retryPolicies.get(entry.partitionKey);
    if (!policy) {
      policy = new RetryPolicy(this.retryOptions);
      this.retryPolicies.set(entry.partitionKey, policy);
    }
    if (policy.hasTimer()) return;
    const generation = this.generation;
    policy.schedule(() => {
      if (generation !== this.generation || this.disposed || !this.isConnected) return;
      if (entry.settled) return;
      void this.send(entry);
    });
  }

  private abortUnknownOutcome(
    entry: QueueEntry,
    error: unknown,
    resultError: SyncErrorEnvelope = unknownOutcomeEnvelope(),
  ): void {
    if (entry.settled) return;
    this.report(error, `transaction ${this.clientId}:${entry.transactionId} outcome unknown`);
    entry.settled = true;
    entry.inFlight = false;
    entry.handle?.rollback();
    const queue = this.queues.get(entry.partitionKey);
    if (queue && queue.peek() === entry) queue.shift();
    if (queue && queue.size === 0) this.queues.delete(entry.partitionKey);
    this.resetRetryPolicy(entry.partitionKey);
    entry.resolve({
      status: 'unknown',
      transactionId: entry.transactionId,
      syncId: null,
      error: resultError,
    });
    this.startReconcileGate(entry.partitionKey);
  }

  private startReconcileGate(partitionKey: string): void {
    if (this.disposed || this.reconcileGates.has(partitionKey)) return;
    this.pendingReconcile.add(partitionKey);
    let reconcile: Promise<void>;
    try {
      reconcile = this.registry.reconcilePartition(partitionKey);
    } catch (error) {
      reconcile = Promise.reject(error);
    }
    const tracked = reconcile.then(
      () => {
        if (this.reconcileGates.get(partitionKey) !== tracked) return;
        this.reconcileGates.delete(partitionKey);
        this.pendingReconcile.delete(partitionKey);
        this.resetRetryPolicy(partitionKey);
        this.completeSessionBarrierKey(partitionKey);
        this.advanceQueue(partitionKey);
      },
      (error: unknown) => {
        if (this.reconcileGates.get(partitionKey) !== tracked) return;
        this.reconcileGates.delete(partitionKey);
        const envelope = error instanceof SyncRpcError ? error.envelope : toEnvelope(error);
        if (!this.disposed && envelope.retryable) {
          if (this.isConnected) this.scheduleReconcileRetry(partitionKey);
          return;
        }
        this.pendingReconcile.delete(partitionKey);
        this.failWaitingForCatchUp(partitionKey, error);
        this.completeSessionBarrierKey(partitionKey);
      },
    );
    this.reconcileGates.set(partitionKey, tracked);
  }

  private scheduleReconcileRetry(partitionKey: string): void {
    let policy = this.retryPolicies.get(partitionKey);
    if (!policy) {
      policy = new RetryPolicy(this.retryOptions);
      this.retryPolicies.set(partitionKey, policy);
    }
    if (policy.hasTimer()) return;
    const generation = this.generation;
    policy.schedule(() => {
      if (generation !== this.generation || this.disposed || !this.isConnected) return;
      if (!this.pendingReconcile.has(partitionKey)) return;
      this.startReconcileGate(partitionKey);
    });
  }

  private advanceQueue(partitionKey: string): void {
    if (
      this.disposed ||
      !this.isConnected ||
      this.pendingReconcile.has(partitionKey) ||
      this.reconcileGates.has(partitionKey)
    ) {
      return;
    }
    const head = this.queues.get(partitionKey)?.peek();
    if (head && !head.settled && !head.inFlight && !this.isBlockedBySessionBarrier(head)) {
      void this.send(head);
    }
  }

  private failWaitingForCatchUp(partitionKey: string, error: unknown): void {
    const queue = this.queues.get(partitionKey);
    this.pendingReconcile.delete(partitionKey);
    this.resetRetryPolicy(partitionKey);
    if (!queue) return;
    const envelope = error instanceof SyncRpcError ? error.envelope : toEnvelope(error);
    for (;;) {
      const entry = queue.shift();
      if (!entry) break;
      this.settleWithoutDispatch(entry, envelope);
    }
    this.queues.delete(partitionKey);
  }

  private settleWithoutDispatch(entry: QueueEntry, envelope: SyncErrorEnvelope): void {
    if (entry.settled) return;
    entry.settled = true;
    entry.inFlight = false;
    entry.handle?.rollback();
    entry.resolve({
      status: 'rejected',
      transactionId: entry.transactionId,
      syncId: null,
      error: envelope,
    });
  }

  private report(error: unknown, context: string): void {
    if (this.onError) this.onError(error, context);
    else console.error(`[ophinion/client] ${context}`, error);
  }

  private resetRetryPolicy(partitionKey: string): void {
    const policy = this.retryPolicies.get(partitionKey);
    if (!policy) return;
    policy.cancel();
    this.retryPolicies.delete(partitionKey);
  }

  private finish(entry: QueueEntry, result: SyncTransactionResult): void {
    if (entry.settled) return;
    entry.settled = true;
    entry.inFlight = false;
    const queue = this.queues.get(entry.partitionKey);
    let next: QueueEntry | null = null;
    if (queue) {
      if (queue.peek() === entry) queue.shift();
      if (queue.size === 0) this.queues.delete(entry.partitionKey);
      else next = queue.peek();
    }
    // Each new head starts with the initial retry delay regardless of the previous head's retries.
    this.resetRetryPolicy(entry.partitionKey);
    if (
      next &&
      !next.settled &&
      !this.disposed &&
      this.isConnected &&
      !this.isBlockedBySessionBarrier(next) &&
      !this.pendingReconcile.has(entry.partitionKey)
    ) {
      void this.send(next);
    }
    entry.resolve(result);
  }
}

function parseTransactionResponse(
  response: unknown,
  requestId: string,
  transactionId: number,
): ParsedTransactionResponse {
  const candidate = unwrapTransactionResponse(response);
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
    return malformed('response is not an object');
  }
  const record = candidate as Record<string, unknown>;
  if (typeof record.requestId !== 'string' || record.requestId !== requestId) {
    return malformed('requestId does not match');
  }
  if (!Object.hasOwn(record, 'status')) {
    return malformed('status is missing');
  }
  const status = record.status;
  if (status !== 'accepted' && status !== 'rejected') {
    return malformed('status is invalid');
  }
  if (record.transactionId !== transactionId) {
    return malformed('transactionId does not match');
  }
  if (status === 'accepted') {
    if (!isNonNegativeSafeInteger(record.syncId)) {
      return malformed('accepted response has an invalid syncId');
    }
    if (record.error !== null && record.error !== undefined) {
      return malformed('accepted response carries an error');
    }
    return { kind: 'accepted', syncId: record.syncId };
  }
  if (!isSyncErrorEnvelope(record.error)) {
    return malformed('rejected response has an invalid error envelope');
  }
  return { kind: 'rejected', error: record.error };
}

function unwrapTransactionResponse(response: unknown): unknown {
  if (typeof response !== 'object' || response === null || Array.isArray(response)) {
    return response;
  }
  if ('payload' in response) return response.payload;
  return response;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isSyncErrorEnvelope(value: unknown): value is SyncErrorEnvelope {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.code === 'string' &&
    Object.hasOwn(SYNC_ERROR_CODES, record.code) &&
    typeof record.message === 'string' &&
    typeof record.retryable === 'boolean'
  );
}

function malformed(reason: string): ParsedTransactionResponse {
  return { kind: 'malformed', reason };
}

function unknownOutcomeEnvelope(): SyncErrorEnvelope {
  return { code: 'unavailable', message: 'Transaction outcome unknown', retryable: true };
}

function unavailableEnvelope(message: string): SyncErrorEnvelope {
  return { code: 'unavailable', message, retryable: true };
}
