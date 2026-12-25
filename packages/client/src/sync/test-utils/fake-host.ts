// Test fixtures for the client sync engine: generic collection/stream resources, fake host,
// deferred subscription, and deterministic scheduler. No daemon or Paseo imports.

import type {
  SyncCollectionDelta,
  SyncCollectionSnapshot,
  SyncErrorEnvelope,
  SyncResponseMeta,
  SyncResponsePayload,
  SyncTransactionResponse,
  SyncUpdatePayload,
} from '@ophinion/protocol/sync/descriptor';
import { defineSyncCollection } from '@ophinion/protocol/sync/descriptor';
import { defineSyncTransaction } from '@ophinion/protocol/sync/transaction';
import type { RetryScheduler } from '../../sync/backoff.js';
import type {
  SyncHost,
  SyncRequestOptions,
  SyncSubscription,
  SyncSubscriptionObserver,
} from '../../sync/host.js';

export interface TestItem {
  id: string;
  text?: string;
}

export type TestMeta = { count: number } | null;

export const TestItems = defineSyncCollection({
  prefix: 'test.items',
  key: (args: { list: string }) => args.list,
  itemId: (item: TestItem) => item.id,
  compare: (a, b) => a.id.localeCompare(b.id),
});

export interface TestEvent {
  id: string;
  text?: string;
}

export interface TestStreamState {
  readonly rows: readonly TestEvent[];
}

export type TestSnapshot = { readonly rows: readonly TestEvent[] };
export type TestDelta = { readonly rows: readonly TestEvent[] };

export const TestStream = {
  kind: 'stream' as const,
  prefix: 'test.stream',
  requestType: 'test.stream.sync.request' as const,
  responseType: 'test.stream.sync.response' as const,
  updateType: 'test.stream.update' as const,
  key: (args: { stream: string }) => args.stream,
};

export const TestStreamReducer = {
  applySnapshot: (snapshot: TestSnapshot): TestStreamState => ({ rows: snapshot.rows }),
  applyDelta: (state: TestStreamState, delta: TestDelta): TestStreamState => ({
    rows: [...state.rows, ...delta.rows],
  }),
  applyLive: (state: TestStreamState, event: TestDelta): TestStreamState => ({
    rows: [...state.rows, ...event.rows],
  }),
  applyOlderPage: (state: TestStreamState, page: TestSnapshot): TestStreamState => ({
    rows: [...page.rows, ...state.rows],
  }),
};

export const TestTransaction = defineSyncTransaction<
  'test.items',
  { list: string },
  { kind: 'append'; item: TestItem }
>({
  prefix: 'test.items',
  key: (args) => args.list,
});

export interface PendingRequest {
  readonly message: Record<string, unknown>;
  readonly responseType: string;
  readonly options: SyncRequestOptions | undefined;
  settled: boolean;
  resolve(payload: unknown): void;
  reject(error: unknown): void;
}

export interface FakeSubscription {
  readonly subscriptionId: string | null;
  subscribe(observer: SyncSubscriptionObserver<{ subscriptionId: string }>): () => void;
  release(): void;
  emit(frame: SyncUpdatePayload<unknown>): void;
  fail(error: unknown): void;
  readonly released: boolean;
  accept(payload: unknown): void;
  waitForObserver(): Promise<void>;
  readonly observerCount: number;
}

interface ObserveEntry {
  readonly request: (accept: (value: never) => void) => Promise<never>;
  readonly subscription: FakeSub;
  started: boolean;
}

/**
 * A SyncHost whose request settlements the test orders by hand. Subscriptions are real objects
 * with an observer set; tests inject update frames through `emit`.
 */
export class FakeHost implements SyncHost {
  readonly requests: PendingRequest[] = [];
  readonly subscriptions: FakeSubscription[] = [];
  private readonly observes: ObserveEntry[] = [];
  private subCounter = 0;

  request(
    message: Record<string, unknown>,
    responseType: string,
    options?: SyncRequestOptions,
  ): Promise<SyncResponsePayload<unknown, unknown>> {
    let resolve!: (value: SyncResponsePayload<unknown, unknown>) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<SyncResponsePayload<unknown, unknown>>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const entry: PendingRequest = {
      message,
      responseType,
      options,
      settled: false,
      resolve: (payload) => {
        entry.settled = true;
        resolve(payload as SyncResponsePayload<unknown, unknown>);
      },
      reject: (error) => {
        entry.settled = true;
        reject(error);
      },
    };
    this.requests.push(entry);
    return promise;
  }

  observe<T extends { subscriptionId?: string }>(
    request: (accept: (value: T) => void) => Promise<T>,
  ): SyncSubscription<T> {
    const sub = new FakeSub(this);
    this.subscriptions.push(sub);
    this.observes.push({
      request: request as unknown as (accept: (value: never) => void) => Promise<never>,
      subscription: sub,
      started: false,
    });
    return sub as unknown as SyncSubscription<T>;
  }

  /** The `number`-th request (1-based) regardless of settlement. */
  requestAt(number: number): PendingRequest {
    const entry = this.requests[number - 1];
    if (!entry) throw new Error(`No request ${number}; have ${this.requests.length}`);
    return entry;
  }

  get subscribeCount(): number {
    return this.requests.filter((entry) => hasSubscribe(entry.message)).length;
  }

  /** All requests sent with a subscribe block. */
  subscribeRequests(): PendingRequest[] {
    return this.requests.filter((entry) => hasSubscribe(entry.message));
  }

  /** Called by a FakeSub when the first observer subscribes. */
  startObserve(sub: FakeSub, accept: (value: never) => void): void {
    const entry = this.observes.find((candidate) => candidate.subscription === sub);
    if (!entry || entry.started) return;
    entry.started = true;
    void entry.request(accept).catch((error: unknown) => {
      if (sub.released || sub.subscriptionId !== null) return;
      sub.fail(error);
    });
  }

  /** Accepts the `index`-th observe call (0-based) with the given response payload. */
  acceptObserve(index: number, payload: unknown): string {
    const entry = this.observes[index];
    if (!entry) throw new Error(`No observe ${index}; have ${this.observes.length}`);
    const id = `sub-${++this.subCounter}`;
    const response = { ...(payload as object), subscriptionId: id };
    entry.subscription.accept(response);
    return id;
  }
}

function hasSubscribe(message: Record<string, unknown>): boolean {
  return 'subscribe' in message && message.subscribe !== undefined;
}

class FakeSub implements FakeSubscription {
  private readonly host: FakeHost;
  private readonly observers = new Set<SyncSubscriptionObserver<{ subscriptionId: string }>>();
  private id: string | null = null;
  private isReleased = false;
  private earlyPayload: unknown = null;
  private accepted = false;

  constructor(host: FakeHost) {
    this.host = host;
  }

  get subscriptionId(): string | null {
    return this.id;
  }

  get released(): boolean {
    return this.isReleased;
  }

  accept(payload: unknown): void {
    if (this.accepted) return;
    this.accepted = true;
    const response = payload as { subscriptionId: string };
    this.id = response.subscriptionId;
    this.earlyPayload = payload;
    if (this.observers.size > 0) this.deliver(payload);
  }

  get observed(): boolean {
    return this.observers.size > 0;
  }

  subscribe(observer: SyncSubscriptionObserver<{ subscriptionId: string }>): () => void {
    if (this.isReleased) return () => {};
    this.observers.add(observer);
    if (this.earlyPayload !== null) {
      const payload = this.earlyPayload;
      queueMicrotask(() => {
        if (this.isReleased) return;
        observer.snapshot(payload as never);
      });
    } else if (!this.accepted) {
      this.host.startObserve(this, (value) => {
        this.accepted = true;
        this.id = (value as { subscriptionId: string }).subscriptionId;
        this.earlyPayload = value;
        this.deliver(value);
      });
    }
    return () => {
      this.observers.delete(observer);
    };
  }

  private deliver(payload: unknown): void {
    for (const observer of Array.from(this.observers)) {
      observer.snapshot(payload as never);
    }
  }

  emit(frame: SyncUpdatePayload<unknown>): void {
    for (const observer of Array.from(this.observers)) observer.update(frame);
  }

  /** Waits until the subscription has an observer attached. */
  async waitForObserver(): Promise<void> {
    for (let index = 0; index < 20 && this.observers.size === 0; index += 1) {
      await Promise.resolve();
    }
  }

  get observerCount(): number {
    return this.observers.size;
  }

  fail(error: unknown): void {
    for (const observer of Array.from(this.observers)) observer.error?.(error);
  }

  release(): void {
    this.isReleased = true;
    this.observers.clear();
  }
}

export interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
  settled(): boolean;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  let isSettled = false;
  return {
    promise,
    resolve: (value) => {
      isSettled = true;
      resolve(value);
    },
    reject: (error) => {
      isSettled = true;
      reject(error);
    },
    settled: () => isSettled,
  };
}

export interface ScheduledTimer {
  readonly handler: () => void;
  readonly delayMs: number;
  readonly handle: number;
}

export interface ManualScheduler extends RetryScheduler {
  readonly scheduled: ScheduledTimer[];
  readonly cleared: number[];
  readonly pending: number;
  readonly lastDelay: number | null;
  readonly currentNow: number;
  runNext(): boolean;
  runAll(): number;
}

/** Deterministic scheduler: no wall-clock waits; tests advance timers explicitly. */
export function createManualScheduler(start = 0): ManualScheduler {
  let nextHandle = 1;
  let now = start;
  const timers = new Map<number, { handler: () => void; delayMs: number }>();
  const scheduled: ScheduledTimer[] = [];
  const cleared: number[] = [];
  return {
    scheduled,
    cleared,
    now: () => now,
    setTimeout: (handler, delayMs) => {
      const handle = nextHandle++;
      timers.set(handle, { handler, delayMs });
      scheduled.push({ handler, delayMs, handle });
      return handle;
    },
    clearTimeout: (handle) => {
      const id = handle as number;
      if (timers.delete(id)) cleared.push(id);
    },
    get pending() {
      return timers.size;
    },
    get currentNow() {
      return now;
    },
    get lastDelay() {
      return scheduled.at(-1)?.delayMs ?? null;
    },
    runNext() {
      const first = timers.entries().next();
      if (first.done) return false;
      const [id, timer] = first.value;
      timers.delete(id);
      now += timer.delayMs;
      timer.handler();
      return true;
    },
    runAll() {
      let ran = 0;
      while (this.runNext()) ran += 1;
      return ran;
    },
  };
}

export function snapshotResponse(
  epoch: string,
  headSyncId: number,
  items: TestItem[],
  options: {
    hasNewer?: boolean;
    hasOlder?: boolean;
    reason?: string;
    startSyncId?: number;
  } = {},
): SyncResponsePayload<unknown, unknown> {
  const meta: SyncResponseMeta = {
    mode: 'snapshot',
    epoch,
    headSyncId,
    ...(options.hasNewer ? { hasNewer: true } : {}),
    ...(options.hasOlder ? { hasOlder: true } : {}),
    ...(options.reason ? { reason: options.reason as SyncResponseMeta['reason'] } : {}),
    ...(options.startSyncId !== undefined ? { startSyncId: options.startSyncId } : {}),
  };
  return {
    requestId: 'req',
    sync: meta,
    snapshot: {
      items: items.map((value, index) => ({
        syncId: headSyncId - items.length + index + 1,
        value,
      })),
      meta: null,
    },
    error: null,
  };
}

export function changesResponse(
  epoch: string,
  headSyncId: number,
  upserts: Array<{ syncId: number; value: TestItem }> = [],
  removals: Array<{ id: string; syncId: number }> = [],
  options: { hasNewer?: boolean } = {},
): SyncResponsePayload<unknown, unknown> {
  return {
    requestId: 'req',
    sync: {
      mode: 'changes',
      epoch,
      headSyncId,
      ...(options.hasNewer ? { hasNewer: true } : {}),
    },
    delta: { upserts, removals },
    error: null,
  };
}

export function streamSnapshotResponse(
  epoch: string,
  headSyncId: number,
  rows: TestEvent[],
  options: { hasNewer?: boolean; hasOlder?: boolean; startSyncId?: number } = {},
): SyncResponsePayload<unknown, unknown> {
  return {
    requestId: 'req',
    sync: {
      mode: 'snapshot',
      epoch,
      headSyncId,
      ...(options.hasNewer ? { hasNewer: true } : {}),
      ...(options.hasOlder ? { hasOlder: true } : {}),
      ...(options.startSyncId !== undefined ? { startSyncId: options.startSyncId } : {}),
    },
    snapshot: { rows },
    error: null,
  };
}

export function streamChangesResponse(
  epoch: string,
  headSyncId: number,
  rows: TestEvent[],
  options: { hasNewer?: boolean } = {},
): SyncResponsePayload<unknown, unknown> {
  return {
    requestId: 'req',
    sync: { mode: 'changes', epoch, headSyncId, ...(options.hasNewer ? { hasNewer: true } : {}) },
    delta: { rows },
    error: null,
  };
}

export function liveFrame(
  epoch: string,
  prevSyncId: number,
  syncId: number,
  item: TestItem,
  subscriptionId = 'sub-1',
): SyncUpdatePayload<SyncCollectionDelta<TestItem, TestMeta>> {
  return {
    subscriptionId,
    epoch,
    prevSyncId,
    syncId,
    event: { upserts: [{ syncId, value: item }], removals: [] },
  };
}

export function liveRemoveFrame(
  epoch: string,
  prevSyncId: number,
  syncId: number,
  id: string,
  subscriptionId = 'sub-1',
): SyncUpdatePayload<SyncCollectionDelta<TestItem, TestMeta>> {
  return {
    subscriptionId,
    epoch,
    prevSyncId,
    syncId,
    event: { upserts: [], removals: [{ id, syncId }] },
  };
}

export function errorEnvelope(
  code: SyncErrorEnvelope['code'],
  message: string,
  retryable = false,
): SyncErrorEnvelope {
  return { code, message, retryable };
}

export function transactionAccepted(
  transactionId: number,
  syncId: number,
  requestId = 'tx',
): SyncTransactionResponse {
  return { requestId, transactionId, status: 'accepted', syncId, error: null };
}

export function transactionRejected(
  transactionId: number,
  envelope: SyncErrorEnvelope,
  requestId = 'tx',
): SyncTransactionResponse {
  return { requestId, transactionId, status: 'rejected', syncId: null, error: envelope };
}

/** Correlates a transaction response with the request it answers. */
export function requestIdOf(request: PendingRequest): string {
  const requestId = request.message.requestId;
  if (typeof requestId !== 'string') throw new Error('Transaction request has no requestId');
  return requestId;
}

export type { SyncCollectionDelta, SyncCollectionSnapshot };
