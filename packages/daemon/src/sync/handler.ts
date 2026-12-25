/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import type {
  SyncCursor,
  SyncPageRequest,
  SyncRequest,
  SyncResource,
  SyncResponseMeta,
  SyncResponsePayload,
  SyncUpdatePayload,
} from '@ophinion/protocol/sync/descriptor';
import type { SyncDelivery, SyncDeliveryOwner } from './delivery.js';
import { errorToSyncErrorEnvelope, SyncDomainError } from './errors.js';

/** One change a backend publishes, at its global sync id within the partition's epoch. */
export interface SyncLiveFrame<TLive> {
  epoch: string;
  syncId: number;
  event: TLive;
}

export type SyncReadResult<TSnapshot, TDelta> =
  | (SyncResponseMeta & { mode: 'snapshot'; snapshot: TSnapshot })
  | (SyncResponseMeta & { mode: 'changes'; delta: TDelta });

/**
 * Owns a resource's state, its `{ epoch, headSyncId }` and its storage. Transport, authorization,
 * per-session projection and subscription lifetimes belong to `handleSyncRequest`.
 */
export interface SyncBackend<
  TArgs,
  TSnapshot,
  TDelta,
  TLive,
  TPage extends SyncPageRequest = SyncPageRequest,
> {
  /** The state after `cursor`: changes when the cursor is still valid, otherwise a snapshot. */
  read(args: TArgs, cursor?: SyncCursor, page?: TPage): Promise<SyncReadResult<TSnapshot, TDelta>>;
  /**
   * Publishes every change made after this call. Returns the detach function. A stream may call
   * `end` when it reaches a terminal state so the transport releases the subscription.
   */
  subscribe(args: TArgs, emit: (frame: SyncLiveFrame<TLive>) => void, end?: () => void): () => void;
}

export interface HandleSyncRequestOptions<
  TArgs,
  TSnapshot,
  TDelta,
  TLive,
  TPage extends SyncPageRequest = SyncPageRequest,
> {
  resource: SyncResource<string, TArgs, TSnapshot, TDelta, TLive, TPage>;
  backend: SyncBackend<TArgs, TSnapshot, TDelta, TLive, TPage>;
  delivery: SyncDelivery;
  emitForSource: (message: { type: string; payload: object }, source?: object) => void;
  request: SyncRequest<TArgs, TPage>;
  sourceSocket?: object;
  /** Throws when this session may not read `args`; the message becomes the response error. */
  authorize: (args: TArgs) => void | Promise<void>;
  /** Live authorization predicate checked before delivery. */
  allow?: (args: TArgs) => boolean;
  /** Hides what this session may not see from a read result. Sync ids stay unchanged. */
  projectResponse?: (
    result: SyncReadResult<TSnapshot, TDelta>,
  ) => SyncReadResult<TSnapshot, TDelta>;
  /** Hides a live event from this session; `null` drops it without advancing `prevSyncId`. */
  projectLive?: (event: TLive) => TLive | null;
  /** Maximum live frames buffered while the initial read is in flight. Default 1,024. */
  maxBufferedFrames?: number;
  /** Maximum UTF-8 bytes of live frames buffered while the initial read is in flight. Default 4 MiB. */
  maxBufferedBytes?: number;
  /** Maximum serialized bytes of one snapshot/delta response. Default 8 MiB. */
  maxResponseBytes?: number;
  /** Maximum page `limit` passed to a backend. Default 1,000. */
  maxPageSize?: number;
  /** Structured log sink for unexpected failures. */
  onError?: (error: unknown) => void;
}

const DEFAULT_MAX_BUFFERED_FRAMES = 1024;
const DEFAULT_MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_PAGE_SIZE = 1000;

/**
 * Answers `<prefix>.sync.request`. A subscribed request attaches to the backend before it reads,
 * buffers what arrives during the read, then relays only frames newer than the response. Each
 * relayed update carries `prevSyncId`: the sync id this subscriber saw last, so a dropped frame is
 * a visible gap while frames this session never sees are not.
 */
export async function handleSyncRequest<
  TArgs,
  TSnapshot,
  TDelta,
  TLive,
  TPage extends SyncPageRequest = SyncPageRequest,
>(options: HandleSyncRequestOptions<TArgs, TSnapshot, TDelta, TLive, TPage>): Promise<void> {
  const { resource, backend, delivery, request, authorize } = options;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const maxPageSize = options.maxPageSize ?? DEFAULT_MAX_PAGE_SIZE;
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1) {
    throw new RangeError('maxResponseBytes must be a positive integer');
  }
  if (!Number.isSafeInteger(maxPageSize) || maxPageSize < 1) {
    throw new RangeError('maxPageSize must be a positive integer');
  }
  const boundedPage = <P extends SyncPageRequest>(page: P | undefined): P | undefined => {
    if (!page || page.limit === undefined || page.limit <= maxPageSize) return page;
    // The only change is the numeric limit; any resource-specific page fields stay intact.
    return { ...page, limit: maxPageSize } as P;
  };
  const ensureBoundedResponse = <TSnapshot, TDelta>(
    result: SyncReadResult<TSnapshot, TDelta>,
  ): SyncReadResult<TSnapshot, TDelta> => {
    const bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
    if (bytes > maxResponseBytes) {
      throw new SyncDomainError({
        code: 'too_large',
        message: 'Sync response exceeds the configured size limit',
        retryable: false,
      });
    }
    return result;
  };
  // Owner emissions route through `emitForSource` so the wire sink stays the single outlet.
  const scopedDelivery: SyncDelivery = {
    begin(family, prefix, requestedId, stop, beginOptions, source = options.sourceSocket) {
      const owner = delivery.begin(family, prefix, requestedId, stop, beginOptions, source);
      return {
        id: owner.id,
        responseId: owner.responseId,
        signal: owner.signal,
        emit: (message) => {
          if (owner.signal.aborted) return;
          if (beginOptions?.allow && !beginOptions.allow()) return;
          options.emitForSource(message, source);
        },
        release: () => owner.release(),
      };
    },
    emitForSource: (message, source) => options.emitForSource(message, source),
  };
  const projectResponse = options.projectResponse ?? ((result) => result);
  const respond = (payload: Omit<SyncResponsePayload<TSnapshot, TDelta>, 'requestId'>): void => {
    options.emitForSource(
      { type: resource.responseType, payload: { requestId: request.requestId, ...payload } },
      options.sourceSocket,
    );
  };
  const reportError = (error: unknown): void => {
    if (options.onError) options.onError(error);
    else console.error(`[ophinion/daemon] sync request ${resource.prefix} failed`, error);
  };
  const fail = (error: unknown): void => {
    if (!(error instanceof SyncDomainError)) reportError(error);
    respond({ error: errorToSyncErrorEnvelope(error) });
  };
  let owner: SyncDeliveryOwner | undefined;

  try {
    await authorize(request.args);

    if (!request.subscribe) {
      const result = ensureBoundedResponse(
        await backend.read(request.args, request.sync, boundedPage(request.page)),
      );
      respond(toPayload(projectResponse(result)));
      return;
    }

    if (request.subscribe.subscriptionId !== undefined) {
      throw new SyncDomainError({
        code: 'invalid_request',
        message: 'Subscription ids are assigned by the host',
      });
    }
    let detach: (() => void) | undefined;
    const created = scopedDelivery.begin(
      resource.prefix,
      `${resource.prefix}:${resource.key(request.args)}`,
      request.subscribe.subscriptionId,
      () => {
        detach?.();
        detach = undefined;
      },
      options.allow ? { allow: () => options.allow!(request.args) } : undefined,
      options.sourceSocket,
    );
    owner = created;
    const relay = createLiveRelay<TArgs, TSnapshot, TDelta, TLive, TPage>(
      request,
      options,
      created,
      () => respond({ error: overflowError() }),
    );
    let responseSent = false;
    let subscriptionEnded = false;
    const endSubscription = (): void => {
      if (subscriptionEnded) return;
      subscriptionEnded = true;
      relay.detach();
      if (responseSent) void created.release();
    };
    detach = backend.subscribe(request.args, relay.receive, endSubscription);
    if (owner.signal.aborted) {
      // Overflow or release could fire while backend.subscribe was still returning its detach.
      const stop = detach;
      detach = undefined;
      try {
        stop?.();
      } catch (error) {
        reportError(error);
      }
      await owner.release();
      return;
    }

    const result = ensureBoundedResponse(
      projectResponse(await backend.read(request.args, request.sync, boundedPage(request.page))),
    );
    if (owner.signal.aborted) {
      await owner.release();
      return;
    }
    respond({ subscriptionId: owner.responseId, ...toPayload(result) });
    responseSent = true;
    relay.start(result);
    if (subscriptionEnded) {
      await owner.release();
    }
  } catch (error) {
    const aborted = owner?.signal.aborted === true;
    try {
      await owner?.release();
    } catch (releaseError) {
      reportError(releaseError);
    }
    if (aborted) return;
    fail(error);
  }
}

function overflowError(): SyncDomainError {
  return new SyncDomainError({
    code: 'too_large',
    message: 'Too many live updates buffered during the initial read',
    retryable: true,
  });
}

function frameBytes(frame: SyncLiveFrame<unknown>): number {
  try {
    const text = JSON.stringify(frame);
    return typeof text === 'string' ? Buffer.byteLength(text, 'utf8') : 0;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function createLiveRelay<
  TArgs,
  TSnapshot,
  TDelta,
  TLive,
  TPage extends SyncPageRequest = SyncPageRequest,
>(
  request: SyncRequest<TArgs, TPage>,
  options: HandleSyncRequestOptions<TArgs, TSnapshot, TDelta, TLive, TPage>,
  owner: SyncDeliveryOwner,
  failOverflow: () => void,
) {
  const maxFrames = options.maxBufferedFrames ?? DEFAULT_MAX_BUFFERED_FRAMES;
  const maxBytes = options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES;
  const buffered: Array<{ frame: SyncLiveFrame<TLive>; bytes: number }> = [];
  let bufferedHead = 0;
  let bufferedBytes = 0;
  let ready = false;
  let stopped = false;
  let overflow = false;
  let lastEpoch = '';
  let lastSentSyncId = 0;

  const send = (frame: SyncLiveFrame<TLive>): void => {
    if (frame.epoch === lastEpoch && frame.syncId <= lastSentSyncId) return;
    const event = options.projectLive ? options.projectLive(frame.event) : frame.event;
    if (event === null) return;
    const payload: SyncUpdatePayload<TLive> = {
      subscriptionId: owner.responseId,
      epoch: frame.epoch,
      // A new epoch still relays with the last subscriber-observed sync id as `prev`.
      prevSyncId: lastSentSyncId,
      syncId: frame.syncId,
      event,
    };
    owner.emit({ type: options.resource.updateType, payload });
    lastEpoch = frame.epoch;
    lastSentSyncId = frame.syncId;
  };

  const dropBuffer = (): void => {
    buffered.length = 0;
    bufferedHead = 0;
    bufferedBytes = 0;
  };

  return {
    receive(frame: SyncLiveFrame<TLive>): void {
      if (stopped || overflow || owner.signal.aborted) return;
      if (ready) {
        send(frame);
        return;
      }
      const bytes = frameBytes(frame);
      if (buffered.length - bufferedHead + 1 > maxFrames || bufferedBytes + bytes > maxBytes) {
        overflow = true;
        dropBuffer();
        const release = owner.release();
        void release.then(failOverflow, (error: unknown) => {
          if (options.onError) options.onError(error);
          else
            console.error(
              `[ophinion/daemon] ${options.resource.prefix} relay release failed`,
              error,
            );
          failOverflow();
        });
        return;
      }
      buffered.push({ frame, bytes });
      bufferedBytes += bytes;
    },
    detach(): void {
      stopped = true;
      dropBuffer();
    },
    start(response: SyncResponseMeta): void {
      if (overflow || stopped) return;
      lastEpoch = response.epoch;
      lastSentSyncId = response.headSyncId;
      ready = true;
      while (bufferedHead < buffered.length) {
        const item = buffered[bufferedHead];
        bufferedHead += 1;
        if (!item) continue;
        bufferedBytes -= item.bytes;
        send(item.frame);
      }
      dropBuffer();
    },
  };
}

function toPayload<TSnapshot, TDelta>(
  result: SyncReadResult<TSnapshot, TDelta>,
): Omit<SyncResponsePayload<TSnapshot, TDelta>, 'requestId'> {
  if (result.mode === 'snapshot') {
    const { snapshot, ...sync } = result;
    return { sync, snapshot, error: null };
  }
  const { delta, ...sync } = result;
  return { sync, delta, error: null };
}
