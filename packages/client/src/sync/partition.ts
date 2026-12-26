/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

// Adapted from Paseo's sync registry: per-partition subscription and catch-up state machine.

import type {
  SyncCollectionDescriptor,
  SyncCursor,
  SyncDescriptor,
  SyncErrorEnvelope,
  SyncPageRequest,
  SyncResponseMeta,
  SyncResponsePayload,
  SyncUpdatePayload,
} from '@ophinion/protocol/sync/descriptor';
import { type RetryPolicy } from './backoff.js';
import { createCollectionReducer } from './collection-reducer.js';
import {
  SyncRpcError,
  isSyncErrorEnvelope,
  isSyncUpdatePayload,
  type SyncHost,
  type SyncRequestMessage,
} from './host.js';
import type {
  OptimisticOverlayStore,
  OverlayReconcileMeta,
  SyncOptimisticHandle,
  SyncOptimisticOverlay,
} from './overlays.js';
import {
  PendingFrameQueue,
  PendingHoldOverflowError,
  createPendingHoldError,
  type PendingHoldOptions,
} from './pending-hold.js';
import type { PersistedSyncState, SyncPersistence } from './persistence.js';
import type { SyncReducer } from './reducer.js';

export type SyncStatus = 'loading' | 'stale' | 'ready' | 'retrying' | 'error';

export interface SyncSnapshot<TState> {
  /**
   * `loading`: no data yet. `stale`: data from a cache or an interrupted connection. `ready`:
   * current. `retrying`: a retry is in flight. `error`: the last attempt failed.
   */
  readonly status: SyncStatus;
  readonly data: TState | null;
  readonly hasOlder: boolean;
  readonly loadingOlder: boolean;
  readonly error: SyncErrorEnvelope | null;
  /** Keys of active optimistic overlays on this partition. */
  readonly pending: ReadonlySet<string>;
  /** Structured rejections keyed by overlay key; each entry is bounded per partition. */
  readonly rejected: ReadonlyMap<string, SyncErrorEnvelope>;
}

/** One synced resource partition. */
export interface SyncStore<TState> {
  getSnapshot(): SyncSnapshot<TState>;
  subscribe(listener: () => void): () => void;
  /** Retries now after an error. */
  retry(): void;
  /** Loads the page before the oldest loaded entry, for resources that page backwards. */
  loadOlder(): Promise<void>;
  /** The current state, from the live subscription when it is ready, otherwise one request. */
  read(options?: { requestId?: string; timeout?: number }): Promise<TState | null>;
  /** Layers an uncommitted local change over authoritative state until committed or rolled back. */
  optimistic(overlay: SyncOptimisticOverlay<TState>): SyncOptimisticHandle;
  /** Clears a rejected state entry for this partition when the store supports it. */
  clearRejection?(key: string): void;
}

export interface SyncStoreOptions {
  /** Entries per page for streams that page. The host chooses when omitted. */
  pageSize?: number;
  /** Keeps this live partition out of persistence and the partition cache. */
  transient?: boolean;
}

export interface SyncStreamStoreOptions<TSnapshot, TDelta, TLive, TState> extends SyncStoreOptions {
  reducer: SyncReducer<TSnapshot, TDelta, TLive, TState>;
}

export type AnySyncReducer = SyncReducer<unknown, unknown, unknown, unknown>;

export interface SyncView<TState = unknown> {
  cursor: SyncCursor;
  state: TState;
  hasOlder: boolean;
  startSyncId?: number;
}

export interface PartitionOptions {
  key: string;
  resource: SyncDescriptor;
  args: unknown;
  reducer: AnySyncReducer;
  pageSize?: number;
  host: SyncHost;
  persistence: SyncPersistence<unknown>;
  retryPolicy: RetryPolicy;
  overlays: OptimisticOverlayStore<unknown>;
  onError?: (error: unknown, context: string) => void;
  pendingHold?: PendingHoldOptions;
}

type SubscribedResponse = SyncResponsePayload<unknown, unknown> & { subscriptionId: string };

interface Observer {
  snapshot(payload: SubscribedResponse): void;
  update(frame: SyncUpdatePayload<unknown>): void;
  error?(error: unknown): void;
}

interface LiveSubscription {
  readonly subscriptionId: string | null;
  subscribe(observer: Observer): () => void;
  release(): void | Promise<void>;
}

interface SubHolder {
  subscription: LiveSubscription;
  unobserve: (() => void) | null;
  stopped: boolean;
}

interface ReconcileWaiter {
  readonly minRequestSeq: number;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
}

interface CatchUpProgress {
  completePasses: number;
  previousCompleteHead: { epoch: string; headSyncId: number } | null;
}

type CatchUpStep =
  { kind: 'dead' } | { kind: 'done' } | { kind: 'continue'; view: SyncView | null };

const NO_PENDING: ReadonlySet<string> = Object.freeze(new Set<string>());
const EMPTY_REJECTED: ReadonlyMap<string, SyncErrorEnvelope> = new Map();
const LOADING: SyncSnapshot<never> = Object.freeze({
  status: 'loading',
  data: null,
  hasOlder: false,
  loadingOlder: false,
  error: null,
  pending: NO_PENDING,
  rejected: EMPTY_REJECTED,
});

/** Catch-up passes that may end with the same stuck head frame before dropping only that frame. */
const MAX_CATCH_UP_STUCK_HEAD_PASSES = 2;
/** Backstop for committed overlays that never reconcile while catch-up keeps making progress. */
const MAX_CATCH_UP_COMMIT_PASSES = 8;

export class SyncPartition<TState = unknown> {
  readonly key: string;
  readonly resource: SyncDescriptor;
  readonly args: unknown;
  readonly reducer: AnySyncReducer;
  readonly pageSize: number | undefined;
  private readonly host: SyncHost;
  private readonly persistence: SyncPersistence<unknown>;
  private readonly retryPolicy: RetryPolicy;
  private readonly overlays: OptimisticOverlayStore<unknown>;
  private readonly onError: ((error: unknown, context: string) => void) | undefined;
  private readonly holdOptions: PendingHoldOptions;

  private snapshot: SyncSnapshot<TState>;
  private readonly listeners = new Set<() => void>();
  private view: SyncView | null = null;
  private sub: SubHolder | null = null;
  private pending: PendingFrameQueue | null = null;
  private catchUpInFlight: { refresh: boolean; resetEpoch: boolean } | null = null;
  /** Bumped on disconnect, failure and teardown so late results of older reads are dropped. */
  private generation = 0;
  /** Monotonic counter incremented before every request sent for this partition. */
  private syncRequestSeq = 0;
  private reconcileWaiters: ReconcileWaiter[] = [];
  private closed = false;

  constructor(options: PartitionOptions) {
    this.key = options.key;
    this.resource = options.resource;
    this.args = options.args;
    this.reducer = options.reducer;
    this.pageSize = options.pageSize;
    this.host = options.host;
    this.persistence = options.persistence;
    this.retryPolicy = options.retryPolicy;
    this.overlays = options.overlays;
    this.onError = options.onError;
    this.holdOptions = options.pendingHold ?? {};
    const projected = this.overlays.project(this.key, null);
    const rejected = this.overlays.rejectedOf(this.key);
    this.snapshot =
      projected.data === null && projected.pending.size === 0 && rejected.size === 0
        ? (LOADING as SyncSnapshot<TState>)
        : {
            ...(LOADING as SyncSnapshot<TState>),
            data: projected.data as TState | null,
            pending: projected.pending,
            rejected,
          };
  }

  getSnapshot(): SyncSnapshot<TState> {
    return this.snapshot;
  }

  addListener(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      if (!this.listeners.delete(listener)) return;
      if (this.listeners.size === 0) this.teardown();
    };
  }

  isClosed(): boolean {
    return this.closed;
  }

  /** Clears a rejected key for this partition and reprojects. */
  clearRejection(key: string): void {
    this.overlays.clearRejection(this.key, key);
  }

  /** Re-projects overlays after an overlay operation while this entry is mounted. */
  refreshProjection(): void {
    if (this.closed) return;
    this.reproject();
  }

  /** Called when an overlay commit stays pending and needs authoritative catch-up. */
  onOverlayCommitted(): void {
    if (this.closed || !this.sub || !this.view) return;
    this.triggerCatchUp('refresh');
  }

  /**
   * Requests an authoritative catch-up initiated now and resolves once a complete response has
   * caught up the view. Rejects when the partition is closed, disconnected or the host refuses.
   */
  reconcileAuthoritative(): Promise<void> {
    if (this.closed) {
      return Promise.reject(
        new SyncRpcError({
          code: 'unavailable',
          message: `Sync partition '${this.key}' is closed`,
          retryable: false,
        }),
      );
    }
    if (!this.sub) {
      return Promise.reject(
        new SyncRpcError({
          code: 'unavailable',
          message: `Sync partition '${this.key}' is not connected`,
          retryable: true,
        }),
      );
    }
    return new Promise<void>((resolve, reject) => {
      this.reconcileWaiters.push({ minRequestSeq: this.syncRequestSeq + 1, resolve, reject });
      this.triggerCatchUp('refresh');
    });
  }

  hydrateAndStart(): void {
    const generation = this.generation;
    let loaded: PersistedSyncState<unknown> | null | Promise<PersistedSyncState<unknown> | null>;
    try {
      loaded = this.persistence.load(this.key);
    } catch (error) {
      this.report(error, `persist load ${this.key}`);
      loaded = null;
    }
    if (!(loaded instanceof Promise)) {
      this.hydrate(loaded);
      this.start();
      return;
    }
    void loaded
      .then((value) => {
        if (generation !== this.generation || this.closed) return;
        if (!this.view) this.hydrate(value);
        this.start();
      })
      .catch((error: unknown) => {
        this.report(error, `persist load ${this.key}`);
        if (generation !== this.generation || this.closed) return;
        if (!this.view) this.start();
      });
  }

  private hydrate(persisted: PersistedSyncState<unknown> | null): void {
    if (!persisted) return;
    this.view = {
      cursor: persisted.cursor,
      state: persisted.state,
      hasOlder: persisted.hasOlder,
      ...(persisted.startSyncId !== undefined ? { startSyncId: persisted.startSyncId } : {}),
    };
    this.reproject({ status: 'stale', hasOlder: persisted.hasOlder });
  }

  private start(): void {
    if (this.closed || this.sub || this.listeners.size === 0) return;
    let subscribeRequestSeq = 0;
    let subscribeBaseView: SyncView | null = null;
    const generation = this.generation;
    const holder = this.sub ?? (this.sub = this.createSubHolder());
    let subscription: LiveSubscription;
    try {
      subscription = this.host.observe<SubscribedResponse>(async (accept) => {
        const requestSeq = ++this.syncRequestSeq;
        if (this.closed || generation !== this.generation || this.sub !== holder) {
          throw new Error(`Sync partition '${this.key}' is no longer active`);
        }
        const requestView = this.view;
        subscribeBaseView = requestView;
        const payload = await this.request(requestView, { subscribe: true });
        if (!payload.subscriptionId) {
          throw new Error(`Host omitted subscriptionId for ${this.resource.responseType}`);
        }
        subscribeRequestSeq = requestSeq;
        const subscribed = payload as SubscribedResponse;
        accept(subscribed);
        return subscribed;
      });
    } catch (error) {
      this.report(error, `host observe ${this.key}`);
      this.fail(error);
      return;
    }
    holder.subscription = subscription;
    holder.unobserve = subscription.subscribe({
      snapshot: (payload) => {
        if (this.sub !== holder || holder.stopped) return;
        this.receiveResponse(payload, subscribeRequestSeq, subscribeBaseView);
      },
      update: (frame) => {
        if (this.sub !== holder || holder.stopped) return;
        this.receiveFrame(frame);
      },
      error: (error) => {
        if (this.sub !== holder || holder.stopped) return;
        this.fail(error);
      },
    });
  }

  private createSubHolder(): SubHolder {
    return {
      subscription: undefined as unknown as LiveSubscription,
      unobserve: null,
      stopped: false,
    };
  }

  private receiveResponse(
    payload: SyncResponsePayload<unknown, unknown>,
    requestSeq: number,
    requestBase: SyncView | null,
  ): void {
    if (this.closed) return;
    let meta: SyncResponseMeta;
    try {
      meta = requireMeta(this.resource, payload);
    } catch (error) {
      this.fail(error);
      return;
    }
    if (this.cursorChangedSince(requestBase)) {
      if (this.view !== null) this.triggerCatchUp('refresh');
      return;
    }
    if (isStaleResponse(this.view, meta)) return;
    let view: SyncView;
    try {
      view = this.fold(this.view, payload);
    } catch (error) {
      this.fail(error);
      return;
    }
    this.retryPolicy.reset();
    const complete = !meta?.hasNewer;
    this.commit(
      view,
      { status: complete ? 'ready' : 'stale', error: null },
      reconcileMeta(requestSeq, meta),
    );
    if (complete) this.settleReconcileWaiters(requestSeq);
    if (meta?.hasNewer || this.overlays.hasCommitted(this.key)) {
      this.triggerCatchUp(meta?.hasNewer ? 'refresh' : 'recheck-commit');
    }
  }

  /** Classifies and optionally applies one live frame against the cursor. */
  private applyFrame(
    frame: SyncUpdatePayload<unknown>,
    commitInSync = true,
  ): 'applied' | 'obsolete' | 'blocked' {
    const view = this.view;
    if (!view) return 'blocked';
    const { cursor } = view;
    if (frame.epoch === cursor.epoch && frame.syncId <= cursor.afterSyncId) return 'obsolete';
    if (frame.epoch !== cursor.epoch || frame.prevSyncId !== cursor.afterSyncId) return 'blocked';
    if (!commitInSync) return 'blocked';
    const next: SyncView = {
      ...view,
      cursor: { epoch: cursor.epoch, afterSyncId: frame.syncId },
      state: this.reducer.applyLive(view.state, frame.event, frame),
    };
    this.commit(next, {}, { epoch: frame.epoch, headSyncId: frame.syncId, complete: true });
    return 'applied';
  }

  private receiveFrame(frame: SyncUpdatePayload<unknown>): void {
    if (this.closed) return;
    if (!isSyncUpdatePayload(frame)) {
      this.report(
        new Error(`Malformed sync update for ${this.resource.updateType}`),
        `update ${this.key}`,
      );
      return;
    }
    if (this.view && frame.epoch !== this.view.cursor.epoch) {
      this.overlays.invalidateAuthoritative(this.key);
    }
    if (this.pending !== null) {
      this.admitToHold(frame);
      return;
    }
    if (!this.view) return;
    const result = this.applyFrame(frame, this.catchUpInFlight === null);
    if (result === 'obsolete' || result === 'applied') return;
    if (this.admitToHold(frame) === 'held') this.triggerCatchUp('queued-frame');
  }

  private admitToHold(frame: SyncUpdatePayload<unknown>): 'held' | 'failed' {
    this.pending ??= new PendingFrameQueue(this.holdOptions);
    if (this.pending.admit(frame)) return 'held';
    const overflow = createPendingHoldError(this.pending.maxFrames, this.pending.maxBytes);
    this.report(overflow, `pending hold overflow ${this.key}`);
    this.fail(overflow);
    return 'failed';
  }

  private triggerCatchUp(
    reason: 'refresh' | 'epoch-recheck' | 'queued-frame' | 'recheck-commit',
  ): void {
    if (this.closed) return;
    if (reason === 'refresh') this.overlays.markCommittedAt(this.key, this.syncRequestSeq);
    const flight = this.catchUpInFlight;
    if (flight) {
      if (reason === 'refresh') flight.refresh = true;
      else if (reason === 'epoch-recheck') flight.resetEpoch = true;
      return;
    }
    void this.catchUp();
  }

  private async catchUp(): Promise<void> {
    this.overlays.invalidateAuthoritative(this.key);
    const flight = { refresh: false, resetEpoch: false };
    this.catchUpInFlight = flight;
    const generation = this.generation;
    try {
      await this.runCatchUpPasses(flight, generation);
    } catch (error) {
      if (generation === this.generation && !this.closed) {
        this.report(error, `catch-up ${this.key}`);
        this.fail(error);
      }
    } finally {
      if (this.catchUpInFlight === flight) {
        this.catchUpInFlight = null;
        if (!this.closed && this.sub !== null && this.hasPendingCatchUpWork(flight)) {
          this.triggerCatchUp('refresh');
        }
      }
    }
  }

  private hasPendingCatchUpWork(flight: { refresh: boolean; resetEpoch: boolean }): boolean {
    return (
      flight.refresh ||
      flight.resetEpoch ||
      this.reconcileWaiters.length > 0 ||
      (this.pending !== null && !this.pending.isEmpty) ||
      this.overlays.hasCommitted(this.key)
    );
  }

  private cursorChangedSince(previous: SyncView | null): boolean {
    const current = this.view;
    if (previous === null) return current !== null;
    if (current === null) return true;
    return (
      current.cursor.epoch !== previous.cursor.epoch ||
      current.cursor.afterSyncId !== previous.cursor.afterSyncId
    );
  }

  private async runCatchUpPasses(
    flight: { refresh: boolean; resetEpoch: boolean },
    generation: number,
  ): Promise<void> {
    let stuckHeadFrame: SyncUpdatePayload<unknown> | null = null;
    let stuckPasses = 0;
    for (;;) {
      if (this.closed || generation !== this.generation) return;
      flight.refresh = false;
      if (!(await this.fetchCatchUpPages(generation, flight))) return;
      if (!this.replayHeldFrames(generation)) return;
      if (this.closed || generation !== this.generation) return;
      if (flight.resetEpoch) {
        flight.resetEpoch = false;
        continue;
      }
      const decision = this.afterPass(flight, stuckHeadFrame, stuckPasses);
      if (decision.done) return;
      if (decision.continue) {
        stuckHeadFrame = decision.stuckHeadFrame;
        stuckPasses = decision.stuckPasses;
        continue;
      }
      stuckHeadFrame = null;
      stuckPasses = 0;
    }
  }

  private afterPass(
    flight: { refresh: boolean; resetEpoch: boolean },
    previousHead: SyncUpdatePayload<unknown> | null,
    previousPasses: number,
  ):
    | { done: true }
    | {
        done: false;
        continue: true;
        stuckHeadFrame: SyncUpdatePayload<unknown> | null;
        stuckPasses: number;
      } {
    if (this.hasPendingReconcileWaiters()) {
      return {
        done: false,
        continue: true,
        stuckHeadFrame: previousHead,
        stuckPasses: previousPasses,
      };
    }
    if (flight.refresh) {
      flight.refresh = false;
      return { done: false, continue: true, stuckHeadFrame: null, stuckPasses: 0 };
    }
    const remaining = this.pending;
    if (!remaining || remaining.isEmpty) {
      this.pending = null;
      if (this.overlays.hasCommitted(this.key)) {
        return { done: false, continue: true, stuckHeadFrame: null, stuckPasses: 0 };
      }
      return { done: true };
    }
    const headFrame = remaining.peek();
    const passes = headFrame === previousHead ? previousPasses + 1 : 1;
    if (passes < MAX_CATCH_UP_STUCK_HEAD_PASSES) {
      return { done: false, continue: true, stuckHeadFrame: headFrame, stuckPasses: passes };
    }
    // Drop only the stuck head; frames behind it may still resolve on the next pass.
    remaining.consumeHead();
    if (remaining.isEmpty) this.pending = null;
    if (!this.pending && !this.overlays.hasCommitted(this.key)) return { done: true };
    return { done: false, continue: true, stuckHeadFrame: null, stuckPasses: 0 };
  }

  private replayHeldFrames(generation: number): boolean {
    const queue = this.pending;
    if (this.closed || generation !== this.generation) return false;
    this.setSnapshot({ status: 'ready', error: null });
    if (this.closed || generation !== this.generation) return false;
    if (!queue) return true;
    while (!queue.isEmpty) {
      if (this.closed || generation !== this.generation) return false;
      const frame = queue.peek();
      if (!frame) break;
      if (this.applyFrame(frame) === 'blocked') break;
      queue.consumeHead();
    }
    return true;
  }

  /** Fetches `after` pages until the host has nothing newer; `false` when the flight is dead. */
  private async fetchCatchUpPages(
    generation: number,
    flight: { refresh: boolean; resetEpoch: boolean },
  ): Promise<boolean> {
    let view = this.view;
    const progress: CatchUpProgress = { completePasses: 0, previousCompleteHead: null };
    for (;;) {
      // The request issued next serves any refresh requested before it starts.
      flight.refresh = false;
      const step = await this.catchUpStep(view, generation, progress);
      if (step.kind === 'dead') return false;
      if (step.kind === 'done') return true;
      view = step.view;
    }
  }

  private async catchUpStep(
    view: SyncView | null,
    generation: number,
    progress: CatchUpProgress,
  ): Promise<CatchUpStep> {
    if (!this.isCurrent(generation)) return { kind: 'dead' };
    const requestBase = view;
    const requestSeq = ++this.syncRequestSeq;
    const payload = await this.request(requestBase, {});
    if (!this.isCurrent(generation)) return { kind: 'dead' };
    if (this.view !== null && this.view !== requestBase) {
      return { kind: 'continue', view: this.view };
    }
    const meta = payload.sync;
    if (isStaleResponse(requestBase, meta)) return { kind: 'continue', view };
    const nextView = this.applyCatchUpPage(requestBase, requestSeq, payload);
    if (!this.isCurrent(generation)) return { kind: 'dead' };
    if (meta !== undefined) {
      this.recordCatchUpCompletion(requestBase, requestSeq, meta, progress);
    }
    return this.catchUpPageDone(meta) ? { kind: 'done' } : { kind: 'continue', view: nextView };
  }

  private recordCatchUpCompletion(
    requestBase: SyncView | null,
    requestSeq: number,
    meta: SyncResponseMeta,
    progress: CatchUpProgress,
  ): void {
    if (meta.hasNewer) return;
    if (this.overlays.hasCommitted(this.key)) {
      progress.completePasses += 1;
      if (this.noCatchUpProgress(requestBase, meta, progress)) {
        this.abandonUnreachableCommit(requestSeq, meta);
      }
    }
    progress.previousCompleteHead = { epoch: meta.epoch, headSyncId: meta.headSyncId };
  }

  private noCatchUpProgress(
    requestBase: SyncView | null,
    meta: SyncResponseMeta,
    progress: CatchUpProgress,
  ): boolean {
    if (progress.completePasses >= MAX_CATCH_UP_COMMIT_PASSES) return true;
    const previous = progress.previousCompleteHead;
    if (previous !== null && previous.epoch === meta.epoch) {
      return meta.headSyncId <= previous.headSyncId;
    }
    if (requestBase === null || requestBase.cursor.epoch !== meta.epoch) return false;
    return meta.headSyncId <= requestBase.cursor.afterSyncId;
  }

  private isCurrent(generation: number): boolean {
    return !this.closed && generation === this.generation;
  }

  private applyCatchUpPage(
    requestBase: SyncView | null,
    requestSeq: number,
    payload: SyncResponsePayload<unknown, unknown>,
  ): SyncView {
    const meta = payload.sync;
    const view = this.fold(requestBase, payload);
    this.commit(view, {}, reconcileMeta(requestSeq, meta));
    if (!meta?.hasNewer) this.settleReconcileWaiters(requestSeq);
    return view;
  }

  private catchUpPageDone(meta: SyncResponseMeta | undefined): boolean {
    if (meta?.hasNewer) return false;
    return !this.overlays.hasCommitted(this.key) && !this.hasPendingReconcileWaiters();
  }

  private abandonUnreachableCommit(requestSeq: number, meta: SyncResponseMeta): void {
    const dropped = this.overlays.abandonUnreachable(
      this.key,
      requestSeq,
      meta.headSyncId,
      meta.epoch,
    );
    if (!dropped) return;
    this.report(
      new Error('Authoritative catch-up cannot reach acknowledged sync id'),
      `catch-up ${this.key}`,
    );
  }

  async loadOlder(): Promise<void> {
    if (this.closed) return;
    const view = this.view;
    const applyOlderPage = this.reducer.applyOlderPage;
    if (!view || !applyOlderPage || !view.hasOlder || view.startSyncId === undefined) return;
    if (this.snapshot.loadingOlder) return;
    const generation = this.generation;
    const requestedEpoch = view.cursor.epoch;
    const requestedHeadSyncId = view.cursor.afterSyncId;
    const requestedStartSyncId = view.startSyncId;
    this.setSnapshot({ loadingOlder: true });
    try {
      const payload = await this.request(null, {
        page: {
          direction: 'before',
          cursor: requestedStartSyncId,
          ...(this.pageSize !== undefined ? { limit: this.pageSize } : {}),
        },
      });
      if (this.closed || generation !== this.generation) return;
      const current = this.view;
      const meta = requireMeta(this.resource, payload);
      if (
        !current ||
        meta.epoch !== current.cursor.epoch ||
        current.cursor.epoch !== requestedEpoch ||
        current.cursor.afterSyncId !== requestedHeadSyncId ||
        current.startSyncId !== requestedStartSyncId ||
        payload.snapshot === undefined
      ) {
        // The view moved while the older page was in flight (live update, removal, gap reset or
        // reset snapshot). Applying the stale page could resurrect removed rows or skip ranges.
        this.setSnapshot({ loadingOlder: false });
        return;
      }
      this.commit(
        {
          ...current,
          state: applyOlderPage(current.state, payload.snapshot, meta),
          hasOlder: meta.hasOlder ?? false,
          ...(meta.startSyncId !== undefined ? { startSyncId: meta.startSyncId } : {}),
        },
        { loadingOlder: false },
        { complete: false },
      );
    } catch (error) {
      if (!this.closed && generation === this.generation) {
        this.setSnapshot({ loadingOlder: false });
      }
      throw error;
    }
  }

  /** One-shot read when the live subscription is not ready. */
  async read(options?: { requestId?: string; timeout?: number }): Promise<TState | null> {
    if (this.snapshot.status === 'ready' && this.view) return this.view.state as TState;
    let view: SyncView | null = null;
    try {
      const loaded = await this.persistence.load(this.key);
      view = loaded
        ? {
            cursor: loaded.cursor,
            state: loaded.state,
            hasOlder: loaded.hasOlder,
            ...(loaded.startSyncId !== undefined ? { startSyncId: loaded.startSyncId } : {}),
          }
        : null;
    } catch (error) {
      this.report(error, `persist load ${this.key}`);
    }
    let payload: SyncResponsePayload<unknown, unknown>;
    do {
      payload = await this.request(view, {}, options);
      view = this.fold(view, payload);
    } while (payload.sync?.hasNewer);
    await this.save(view);
    return view.state as TState;
  }

  retry(): void {
    if (this.closed || this.sub) return;
    this.retryPolicy.cancel();
    this.setSnapshot({ status: 'retrying', error: null });
    this.start();
  }

  /** Connection dropped: cached data is stale until the subscription is restored. */
  disconnected(): void {
    if (this.closed) return;
    this.generation += 1;
    this.overlays.invalidateAuthoritative(this.key);
    this.rejectReconcileWaiters(
      new SyncRpcError({
        code: 'unavailable',
        message: 'Sync connection closed before catch-up completed',
        retryable: true,
      }),
    );
    this.pending = null;
    this.catchUpInFlight = null;
    this.retryPolicy.cancel();
    this.releaseSub();
    if (this.snapshot.status === 'error' && !this.view) {
      this.setSnapshot({ loadingOlder: false });
      return;
    }
    this.setSnapshot({ status: this.view ? 'stale' : 'loading', loadingOlder: false });
  }

  /** Connection back: reset backoff and restart entries that are not subscribed. */
  connected(): void {
    if (this.closed) return;
    this.retryPolicy.reset();
    if (this.sub) return;
    this.retryPolicy.cancel();
    this.setSnapshot({ status: 'retrying', error: null });
    this.start();
  }

  /** Releases everything; the entry is removed from the registry by the caller. */
  teardown(): void {
    if (this.closed) return;
    this.closed = true;
    this.generation += 1;
    this.rejectReconcileWaiters(
      new SyncRpcError({
        code: 'unavailable',
        message: `Sync partition '${this.key}' is closed`,
        retryable: false,
      }),
    );
    this.listeners.clear();
    this.pending = null;
    this.catchUpInFlight = null;
    this.retryPolicy.cancel();
    this.releaseSub();
    this.overlays.dropCommitted(this.key);
  }

  private releaseSub(): void {
    const sub = this.sub;
    if (!sub) return;
    this.sub = null;
    sub.stopped = true;
    sub.unobserve?.();
    sub.unobserve = null;
    if (sub.subscription) this.releaseSubscription(sub.subscription);
  }

  private releaseSubscription(subscription: LiveSubscription): void {
    try {
      const result = subscription.release();
      if (result instanceof Promise) {
        void result.catch((error: unknown) => this.report(error, `release ${this.key}`));
      }
    } catch (error) {
      this.report(error, `release ${this.key}`);
    }
  }

  private fail(error: unknown): void {
    if (this.closed) return;
    const refusal =
      error instanceof SyncRpcError && !error.envelope.retryable ? error.envelope : null;
    this.overlays.invalidateAuthoritative(this.key);
    this.releaseSub();
    this.pending = null;
    this.catchUpInFlight = null;
    this.generation += 1;
    this.retryPolicy.cancel();
    this.rejectReconcileWaiters(
      error instanceof SyncRpcError ? error : new SyncRpcError(toEnvelope(error)),
    );
    const envelope = refusal ?? toEnvelope(error);
    if (refusal) {
      this.view = null;
      this.overlays.dropCommitted(this.key);
      this.reproject({ status: 'error', error: envelope, loadingOlder: false });
      this.deletePersisted();
      return;
    }
    this.setSnapshot({ status: 'error', error: envelope, loadingOlder: false });
    if (!envelope.retryable || this.listeners.size === 0) return;
    this.retryPolicy.schedule(() => {
      if (this.closed || this.sub) return;
      this.retry();
    });
  }

  private deletePersisted(): void {
    try {
      const result = this.persistence.delete(this.key);
      if (result instanceof Promise) {
        void result.catch((error: unknown) => this.report(error, `persist delete ${this.key}`));
      }
    } catch (error) {
      this.report(error, `persist delete ${this.key}`);
    }
  }

  private request(
    view: SyncView | null,
    options: { subscribe?: boolean; page?: SyncPageRequest },
    requestOptions?: { requestId?: string; timeout?: number },
  ): Promise<SyncResponsePayload<unknown, unknown>> {
    const page = options.page ?? defaultPage(this.resource, this.pageSize, view);
    const message: SyncRequestMessage = {
      type: this.resource.requestType,
      args: this.args,
      ...(options.subscribe ? { subscribe: {} } : {}),
      ...(view ? { sync: view.cursor } : {}),
      ...(page ? { page } : {}),
    };
    return this.host
      .request(message, this.resource.responseType, requestOptions)
      .then((payload) => {
        if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
          throw new Error(`Malformed sync response for ${this.resource.responseType}`);
        }
        const typed = payload as SyncResponsePayload<unknown, unknown>;
        const record = payload as Record<string, unknown>;
        const error = Object.hasOwn(record, 'error') ? record.error : undefined;
        if (error !== null && error !== undefined) {
          if (!isSyncErrorEnvelope(error)) {
            throw new Error(`Malformed sync error envelope for ${this.resource.responseType}`);
          }
          throw new SyncRpcError(error);
        }
        return typed;
      });
  }

  /** Applies a new authoritative view, reconciles overlays, saves it and notifies listeners. */
  private commit(
    view: SyncView,
    patch: Partial<SyncSnapshot<TState>>,
    reconcile: OverlayReconcileMeta = {},
  ): void {
    this.view = view;
    this.overlays.reconcile(this.key, view.state, reconcile);
    this.reproject({ ...patch, hasOlder: view.hasOlder });
    this.save(view);
  }

  private save(view: SyncView): void {
    const persisted: PersistedSyncState<unknown> = {
      cursor: view.cursor,
      state: view.state,
      hasOlder: view.hasOlder,
      ...(view.startSyncId !== undefined ? { startSyncId: view.startSyncId } : {}),
    };
    try {
      const result = this.persistence.save(this.key, persisted);
      if (result instanceof Promise) {
        void result.catch((error: unknown) => this.report(error, `persist save ${this.key}`));
      }
    } catch (error) {
      this.report(error, `persist save ${this.key}`);
    }
  }

  private hasPendingReconcileWaiters(): boolean {
    return this.reconcileWaiters.length > 0;
  }

  private settleReconcileWaiters(requestSeq: number): void {
    if (this.reconcileWaiters.length === 0) return;
    const remaining: ReconcileWaiter[] = [];
    for (const waiter of this.reconcileWaiters) {
      if (waiter.minRequestSeq <= requestSeq) waiter.resolve();
      else remaining.push(waiter);
    }
    this.reconcileWaiters = remaining;
  }

  private rejectReconcileWaiters(error: unknown): void {
    if (this.reconcileWaiters.length === 0) return;
    const waiters = this.reconcileWaiters;
    this.reconcileWaiters = [];
    for (const waiter of waiters) waiter.reject(error);
  }

  private reproject(patch: Partial<SyncSnapshot<TState>> = {}): void {
    const projected = this.overlays.project(this.key, this.view?.state ?? null);
    const rejected = this.overlays.rejectedOf(this.key);
    this.setSnapshot({
      ...patch,
      data: projected.data as TState | null,
      pending: projected.pending,
      rejected,
    });
  }

  private setSnapshot(patch: Partial<SyncSnapshot<TState>>): void {
    const current = this.snapshot;
    const next: SyncSnapshot<TState> = { ...current, ...patch };
    if (
      next.status === current.status &&
      next.data === current.data &&
      next.hasOlder === current.hasOlder &&
      next.loadingOlder === current.loadingOlder &&
      next.error === current.error &&
      sameStringSet(next.pending, current.pending) &&
      sameRejected(next.rejected, current.rejected)
    ) {
      return;
    }
    this.snapshot = next;
    const listeners = Array.from(this.listeners);
    for (const listener of listeners) {
      if (this.closed) return;
      if (this.listeners.has(listener)) listener();
    }
  }

  private report(error: unknown, context: string): void {
    if (this.onError) {
      this.onError(error, context);
      return;
    }
    console.error(`[ophinion/client] ${context}`, error);
  }

  private fold(view: SyncView | null, payload: SyncResponsePayload<unknown, unknown>): SyncView {
    const meta = requireMeta(this.resource, payload);
    const cursor: SyncCursor = { epoch: meta.epoch, afterSyncId: meta.headSyncId };
    if (meta.mode === 'snapshot') {
      if (payload.snapshot === undefined) {
        throw new Error(`Missing snapshot in ${this.resource.responseType}`);
      }
      return {
        cursor,
        state: this.reducer.applySnapshot(payload.snapshot, meta),
        hasOlder: meta.hasOlder ?? false,
        ...(meta.startSyncId !== undefined ? { startSyncId: meta.startSyncId } : {}),
      };
    }
    if (!view || payload.delta === undefined) {
      throw new Error(`Unexpected changes in ${this.resource.responseType}`);
    }
    if (meta.epoch !== view.cursor.epoch) {
      throw new Error(
        `Changes response epoch does not match cursor in ${this.resource.responseType}`,
      );
    }
    return {
      ...view,
      cursor,
      state: this.reducer.applyDelta(view.state, payload.delta, meta),
    };
  }
}

const SNAPSHOT_REASONS: Record<string, true> = {
  no_cursor: true,
  epoch_changed: true,
  cursor_expired: true,
  changes_too_large: true,
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isSyncResponseMeta(value: unknown): value is SyncResponseMeta {
  if (!isPlainRecord(value)) return false;
  if (value.mode !== 'snapshot' && value.mode !== 'changes') return false;
  if (typeof value.epoch !== 'string') return false;
  if (!isNonNegativeSafeInteger(value.headSyncId)) return false;
  if (value.startSyncId !== undefined && !isNonNegativeSafeInteger(value.startSyncId)) {
    return false;
  }
  if (value.hasOlder !== undefined && typeof value.hasOlder !== 'boolean') return false;
  if (value.hasNewer !== undefined && typeof value.hasNewer !== 'boolean') return false;
  if (
    value.reason !== undefined &&
    (typeof value.reason !== 'string' || SNAPSHOT_REASONS[value.reason] !== true)
  ) {
    return false;
  }
  return true;
}

function isStaleResponse(view: SyncView | null, meta: SyncResponseMeta | undefined): boolean {
  return (
    view !== null &&
    meta !== undefined &&
    meta.mode === 'changes' &&
    meta.epoch === view.cursor.epoch &&
    meta.headSyncId < view.cursor.afterSyncId
  );
}

function reconcileMeta(
  requestSeq: number | undefined,
  meta: SyncResponseMeta | undefined,
): OverlayReconcileMeta {
  return {
    ...(requestSeq !== undefined ? { requestSeq } : {}),
    ...(meta?.epoch !== undefined ? { epoch: meta.epoch } : {}),
    ...(meta?.headSyncId !== undefined ? { headSyncId: meta.headSyncId } : {}),
    complete: !meta?.hasNewer,
  };
}

function sameStringSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left === right) return true;
  if (left.size !== right.size) return false;
  for (const value of left) {
    if (!right.has(value)) return false;
  }
  return true;
}

function sameRejected(
  left: ReadonlyMap<string, SyncErrorEnvelope>,
  right: ReadonlyMap<string, SyncErrorEnvelope>,
): boolean {
  if (left === right) return true;
  if (left.size !== right.size) return false;
  for (const [key, value] of left) {
    if (right.get(key) !== value) return false;
  }
  return true;
}

export function toEnvelope(error: unknown): SyncErrorEnvelope {
  if (error instanceof SyncRpcError) return error.envelope;
  if (error instanceof PendingHoldOverflowError) {
    return { code: 'too_large', message: error.message, retryable: true };
  }
  // Do not expose arbitrary transport error text in client-visible snapshots/rejections.
  return { code: 'unavailable', message: 'Sync transport unavailable', retryable: true };
}

function requireMeta(
  resource: SyncDescriptor,
  payload: SyncResponsePayload<unknown, unknown>,
): SyncResponseMeta {
  if (!isSyncResponseMeta(payload.sync)) {
    throw new Error(`Malformed sync metadata in ${resource.responseType}`);
  }
  return payload.sync;
}

function defaultPage(
  resource: SyncDescriptor,
  pageSize: number | undefined,
  view: SyncView | null,
): SyncPageRequest | undefined {
  if (resource.kind !== 'stream') return undefined;
  const limit = pageSize !== undefined ? { limit: pageSize } : {};
  if (view) return { direction: 'after', cursor: view.cursor.afterSyncId, ...limit };
  return pageSize !== undefined ? { direction: 'tail', ...limit } : undefined;
}

/** Builds a partition reducer for a resource: collection auto-reducer or the stream's reducer. */
export function reducerForResource(
  resource: SyncDescriptor,
  reducer?: AnySyncReducer,
): AnySyncReducer {
  if (reducer) return reducer;
  if (resource.kind !== 'collection') {
    throw new Error(`Synced stream '${resource.prefix}' needs a reducer`);
  }
  return createCollectionReducer(
    resource as SyncCollectionDescriptor<string, never, unknown, unknown>,
  ) as unknown as AnySyncReducer;
}

/** Partition key shared by equal resources and arguments. */
export function partitionKeyOf(resource: SyncDescriptor, args: unknown): string {
  return JSON.stringify([resource.prefix, (resource.key as (value: unknown) => string)(args)]);
}
