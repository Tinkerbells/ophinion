/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import type {
  SyncCollectionDescriptor,
  SyncErrorEnvelope,
  SyncPageRequest,
  SyncStreamDescriptor,
} from '@ophinion/protocol/sync/descriptor';
import { RetryPolicy, type RetryPolicyOptions, type RetryScheduler } from './backoff.js';
import type { CollectionState } from './collection-reducer.js';
import type { SyncHost } from './host.js';
import {
  OptimisticOverlayStore,
  type SyncOptimisticHandle,
  type SyncOptimisticOverlay,
} from './overlays.js';
import {
  SyncPartition,
  partitionKeyOf,
  reducerForResource,
  type AnySyncReducer,
  type SyncSnapshot,
  type SyncStore,
  type SyncStoreOptions,
} from './partition.js';
import {
  DEFAULT_PERSISTENCE_ENTRIES,
  createMemorySyncPersistence,
  type SyncPersistence,
} from './persistence.js';
import type { SyncReducer } from './reducer.js';

export type { SyncSnapshot, SyncStatus, SyncStore, SyncStoreOptions } from './partition.js';
export type { SyncOptimisticHandle, SyncOptimisticOverlay } from './overlays.js';
export type { SyncHost, SyncRequestMessage, SyncRequestOptions } from './host.js';
export type { SyncStreamStoreOptions } from './partition.js';
export { SyncRpcError } from './host.js';

export type SyncBackoff = RetryPolicyOptions;

export interface SyncedStoreRegistryOptions {
  host: SyncHost;
  /** Defaults to an in-memory cache of the 64 most recently saved partitions. */
  persistence?: SyncPersistence;
  /** Backoff settings (initialMs, maxMs, factor, scheduler). */
  backoff?: Partial<RetryPolicyOptions>;
  /** Deterministic scheduler shorthand; equivalent to `backoff.scheduler`. */
  scheduler?: RetryScheduler;
  /** Error reporter for persistence, subscription release and transport failures. */
  onError?: (error: unknown, context: string) => void;
  /** Bounds on the pending live-frame hold per partition. */
  pendingHold?: { maxFrames?: number; maxBytes?: number };
}

const LOADING_SNAPSHOT: SyncSnapshot<never> = Object.freeze({
  status: 'loading',
  data: null,
  hasOlder: false,
  loadingOlder: false,
  error: null,
  pending: Object.freeze(new Set<string>()),
  rejected: new Map<string, SyncErrorEnvelope>(),
});

const TRANSIENT_PERSISTENCE: SyncPersistence = {
  load: () => null,
  save: () => {},
  delete: () => {},
};

/**
 * Keeps synced resources current over one daemon connection: one host subscription per partition,
 * cursor catch-up after reconnects and gaps, backoff after failures and a cache between uses.
 */
export class SyncedStoreRegistry {
  private readonly host: SyncHost;
  private readonly persistence: SyncPersistence;
  private readonly backoff: RetryPolicyOptions;
  private readonly onError: ((error: unknown, context: string) => void) | undefined;
  private readonly pendingHold: { maxFrames?: number; maxBytes?: number };
  private readonly entries = new Map<string, SyncPartition<unknown>>();
  private readonly overlays: OptimisticOverlayStore<unknown>;
  private readonly collectionReducers = new WeakMap<object, AnySyncReducer>();

  constructor(options: SyncedStoreRegistryOptions) {
    this.host = options.host;
    this.persistence =
      options.persistence ??
      createMemorySyncPersistence({
        maxEntries: DEFAULT_PERSISTENCE_ENTRIES,
        ...(options.onError ? { onError: options.onError } : {}),
      });
    this.backoff = {
      initialMs: options.backoff?.initialMs ?? 1000,
      maxMs: options.backoff?.maxMs ?? 30000,
      factor: options.backoff?.factor ?? 2,
      scheduler: options.scheduler ?? options.backoff?.scheduler,
    };
    this.onError = options.onError;
    this.pendingHold = options.pendingHold ?? {};
    this.overlays = new OptimisticOverlayStore({
      onChange: (key) => this.entries.get(key)?.refreshProjection(),
      onCommit: (key) => this.entries.get(key)?.onOverlayCommitted(),
    });
  }

  store<TArgs, TItem, TMeta>(
    resource: SyncCollectionDescriptor<string, TArgs, TItem, TMeta>,
    args: TArgs,
    options?: SyncStoreOptions,
  ): SyncStore<CollectionState<TItem, TMeta>>;
  store<TArgs, TSnapshot, TDelta, TLive, TState>(
    resource: SyncStreamDescriptor<string, TArgs, TSnapshot, TDelta, TLive, SyncPageRequest>,
    args: TArgs,
    options: { reducer: SyncReducer<TSnapshot, TDelta, TLive, TState> } & SyncStoreOptions,
  ): SyncStore<TState>;
  store<TState = unknown>(
    resource: SyncStreamDescriptor | SyncCollectionDescriptor,
    args: unknown,
    options: SyncStoreOptions & { reducer?: AnySyncReducer } = {},
  ): SyncStore<TState> {
    return this.open<TState>(resource, args, options);
  }

  /** The current state of a partition, without keeping a subscription. */
  read<TArgs, TItem, TMeta>(
    resource: SyncCollectionDescriptor<string, TArgs, TItem, TMeta>,
    args: TArgs,
    options?: SyncStoreOptions & { requestId?: string; timeout?: number },
  ): Promise<CollectionState<TItem, TMeta> | null>;
  read<TArgs, TSnapshot, TDelta, TLive, TState>(
    resource: SyncStreamDescriptor<string, TArgs, TSnapshot, TDelta, TLive, SyncPageRequest>,
    args: TArgs,
    options: { reducer: SyncReducer<TSnapshot, TDelta, TLive, TState> } & SyncStoreOptions & {
        requestId?: string;
        timeout?: number;
      },
  ): Promise<TState | null>;
  read(
    resource: SyncStreamDescriptor | SyncCollectionDescriptor,
    args: unknown,
    options: SyncStoreOptions & {
      reducer?: AnySyncReducer;
      requestId?: string;
      timeout?: number;
    } = {},
  ): Promise<unknown> {
    const { requestId, timeout, ...storeOptions } = options;
    const store = this.open(resource, args, storeOptions);
    return store.read({
      ...(requestId !== undefined ? { requestId } : {}),
      ...(timeout !== undefined ? { timeout } : {}),
    });
  }

  /** Read-only snapshot for an arbitrary partition key, including unmounted overlays. */
  getSnapshot<TState = unknown>(partitionKey: string): SyncSnapshot<TState> {
    const entry = this.entries.get(partitionKey);
    if (entry) return entry.getSnapshot() as SyncSnapshot<TState>;
    const projected = this.overlays.project(partitionKey, null);
    const rejected = this.overlays.rejectedOf(partitionKey);
    if (projected.data === null && projected.pending.size === 0 && rejected.size === 0) {
      return LOADING_SNAPSHOT as SyncSnapshot<TState>;
    }
    return {
      status: 'loading',
      data: projected.data as TState | null,
      hasOlder: false,
      loadingOlder: false,
      error: null,
      pending: projected.pending,
      rejected,
    };
  }

  /** Rejected state for a partition; bounded map snapshot. */
  getRejected(partitionKey: string): ReadonlyMap<string, SyncErrorEnvelope> {
    return this.overlays.rejectedOf(partitionKey);
  }

  clearRejection(partitionKey: string, key: string): void {
    this.overlays.clearRejection(partitionKey, key);
  }

  /** Records a transaction rejection: rolls back the overlay and stores the envelope by key. */
  rejectTransaction(
    partitionKey: string,
    error: SyncErrorEnvelope,
    key?: string,
    handle?: SyncOptimisticHandle,
  ): void {
    this.overlays.reject(partitionKey, error, key, handle);
  }

  /** Adds an overlay by partition key even when no handle is mounted; used by transactions. */
  optimisticByKey<TState = unknown>(
    partitionKey: string,
    overlay: SyncOptimisticOverlay<TState>,
  ): SyncOptimisticHandle {
    return this.overlays.add(partitionKey, overlay as SyncOptimisticOverlay<unknown>);
  }

  /** Projection for a partition key, including unmounted overlays. */
  project<TState = unknown>(
    partitionKey: string,
    authoritative: TState | null,
  ): { data: TState | null; pending: ReadonlySet<string> } {
    return this.overlays.project(partitionKey, authoritative as unknown) as {
      data: TState | null;
      pending: ReadonlySet<string>;
    };
  }

  /** The connection dropped: data is now stale until the subscriptions are restored. */
  disconnected(): void {
    for (const entry of this.entries.values()) entry.disconnected();
  }

  /** The connection is back. Subscriptions restore themselves; failed entries start again. */
  connected(): void {
    for (const entry of this.entries.values()) entry.connected();
  }

  /**
   * Requests authoritative catch-up for a mounted partition and resolves once a complete response
   * has caught up the view. Unmounted partitions have nothing to reconcile and resolve at once.
   */
  reconcilePartition(partitionKey: string): Promise<void> {
    const entry = this.entries.get(partitionKey);
    if (!entry) return Promise.resolve();
    return entry.reconcileAuthoritative();
  }

  /** Drops every subscription and cached entry, for a client that is closing. */
  clear(): void {
    this.overlays.clear();
    for (const entry of Array.from(this.entries.values())) entry.teardown();
    this.entries.clear();
  }

  private open<TState = unknown>(
    resource: SyncStreamDescriptor | SyncCollectionDescriptor,
    args: unknown,
    options: SyncStoreOptions & { reducer?: AnySyncReducer },
  ): SyncStore<TState> {
    const key = partitionKeyOf(resource, args);
    const reducer = options.reducer ?? this.collectionReducer(resource);
    const pageSize = options.pageSize;
    const transient = options.transient === true;
    const store: SyncStore<TState> & {
      clearRejection(key: string): void;
      readonly partitionKey: string;
    } = {
      partitionKey: key,
      clearRejection: (rejectedKey: string) => {
        const entry = this.entries.get(key);
        if (entry) entry.clearRejection(rejectedKey);
        else this.overlays.clearRejection(key, rejectedKey);
      },
      getSnapshot: () => this.snapshotOf(key) as SyncSnapshot<TState>,
      subscribe: (listener) =>
        this.subscribe(key, resource, args, reducer, pageSize, listener, transient),
      retry: () => {
        const entry = this.entries.get(key);
        if (entry) entry.retry();
      },
      loadOlder: () => {
        const entry = this.entries.get(key);
        return entry ? entry.loadOlder() : Promise.resolve();
      },
      read: (requestOptions) => {
        const entry = this.entries.get(key);
        if (entry) return entry.read(requestOptions) as Promise<TState | null>;
        const reader = this.createPartition(key, resource, args, reducer, pageSize, transient);
        return reader.read(requestOptions) as Promise<TState | null>;
      },
      optimistic: (overlay) => this.overlays.add(key, overlay as SyncOptimisticOverlay<unknown>),
    };
    return store;
  }

  private collectionReducer(
    resource: SyncStreamDescriptor | SyncCollectionDescriptor,
  ): AnySyncReducer {
    const cached = this.collectionReducers.get(resource);
    if (cached) return cached;
    const reducer = reducerForResource(resource as SyncStreamDescriptor);
    this.collectionReducers.set(resource, reducer);
    return reducer;
  }

  private subscribe(
    key: string,
    resource: SyncStreamDescriptor | SyncCollectionDescriptor,
    args: unknown,
    reducer: AnySyncReducer,
    pageSize: number | undefined,
    listener: () => void,
    transient: boolean,
  ): () => void {
    let entry = this.entries.get(key);
    if (entry && entry.reducer !== reducer) {
      throw new Error(`Synced resource '${key}' is already open with another reducer`);
    }
    const created = !entry;
    if (!entry) {
      entry = this.createPartition(key, resource, args, reducer, pageSize, transient);
      this.entries.set(key, entry);
    }
    const subscribed = entry;
    const remove = subscribed.addListener(listener);
    if (created) subscribed.hydrateAndStart();
    return () => {
      remove();
      if (subscribed.isClosed() && this.entries.get(key) === subscribed) {
        this.entries.delete(key);
      }
    };
  }

  private createPartition(
    key: string,
    resource: SyncStreamDescriptor | SyncCollectionDescriptor,
    args: unknown,
    reducer: AnySyncReducer,
    pageSize: number | undefined,
    transient = false,
  ): SyncPartition<unknown> {
    return new SyncPartition({
      key,
      resource,
      args,
      reducer,
      ...(pageSize !== undefined ? { pageSize } : {}),
      host: this.host,
      persistence: transient ? TRANSIENT_PERSISTENCE : this.persistence,
      retryPolicy: new RetryPolicy(this.backoff),
      overlays: this.overlays,
      ...(this.onError ? { onError: this.onError } : {}),
      pendingHold: this.pendingHold,
    });
  }

  private snapshotOf(key: string): SyncSnapshot<unknown> {
    const entry = this.entries.get(key);
    if (entry) return entry.getSnapshot();
    const projected = this.overlays.project(key, null);
    const rejected = this.overlays.rejectedOf(key);
    if (projected.data === null && projected.pending.size === 0 && rejected.size === 0) {
      return LOADING_SNAPSHOT;
    }
    return {
      status: 'loading',
      data: projected.data,
      hasOlder: false,
      loadingOlder: false,
      error: null,
      pending: projected.pending,
      rejected,
    };
  }
}

export { createMemorySyncPersistence };
