import { randomUUID } from 'node:crypto';

/**
 * Narrow sync delivery seam: subscription identity, source routing and lifetime only.
 * No session, relay, legacy slots or multi-host behavior.
 */

export interface SyncDeliveryMessage {
  type: string;
  payload: object;
}

export interface SyncDeliveryOwner {
  /** Host-assigned subscription id. */
  readonly id: string;
  /** Id announced to the client in the response. */
  readonly responseId: string;
  readonly signal: AbortSignal;
  /** Sends a message to the owner's source while the owner is active and allowed. */
  emit(message: SyncDeliveryMessage): void;
  /** Detaches the owner and runs its `stop` callback once. */
  release(): Promise<void>;
}

export interface SyncDeliveryBeginOptions {
  /** Live authorization predicate re-checked on delivery. */
  allow?: () => boolean;
}

export interface SyncDelivery {
  /**
   * Registers a subscription for `family` (`resource.prefix`) on behalf of `source`.
   * Subscription ids are host-assigned; a non-undefined `requestedId` is rejected.
   */
  begin(
    family: string,
    prefix: string,
    requestedId: string | undefined,
    stop: () => void | Promise<void>,
    options?: SyncDeliveryBeginOptions,
    source?: object,
  ): SyncDeliveryOwner;
  /** Relays a message belonging to the source. */
  emitForSource(message: SyncDeliveryMessage, source?: object): void;
}

export interface InMemorySyncDeliveryOptions {
  /** Sink for outbound messages after routing; defaults to collecting them. */
  send?: (message: SyncDeliveryMessage, source: object | undefined) => void;
  /** Error reporter for stop failures. */
  onError?: (error: unknown) => void;
  /** Routes owner `emit` messages; defaults to collecting them in `sent`. */
  route?: (message: SyncDeliveryMessage, source: object | undefined) => void;
}

export interface InMemorySyncDelivery extends SyncDelivery {
  /** Messages emitted so far, in order. */
  readonly sent: readonly SyncDeliveryMessage[];
  /** Active owners for a source (or all sources when omitted). */
  owners(source?: object): SyncDeliveryOwner[];
  /** Ends a source: aborts and releases its owners. */
  detachSource(source: object): Promise<void>;
  /** Aborts and releases every owner and rejects later `begin` calls. */
  close(): Promise<void>;
  /** Re-checks `allow` on every owner; disallowed owners are aborted and released. */
  releaseDisallowed(): Promise<void>;
}

interface Entry {
  owner: SyncDeliveryOwner | undefined;
  source: object | undefined;
  stop: () => void | Promise<void>;
  allow: (() => boolean) | undefined;
  controller: AbortController;
  active: boolean;
  releasing: Promise<void> | undefined;
}

export function createInMemorySyncDelivery(
  options: InMemorySyncDeliveryOptions = {},
): InMemorySyncDelivery {
  const sent: SyncDeliveryMessage[] = [];
  const entries = new Set<Entry>();
  const ownersBySource = new Map<object | undefined, Set<Entry>>();
  let closed = false;
  const reportError = (error: unknown): void => {
    if (options.onError) options.onError(error);
    else console.error('[ophinion/daemon] sync delivery release failed', error);
  };

  const detach = async (entry: Entry): Promise<void> => {
    if (!entry.active) return;
    entry.active = false;
    entries.delete(entry);
    const bucket = ownersBySource.get(entry.source);
    if (bucket) {
      bucket.delete(entry);
      if (bucket.size === 0) ownersBySource.delete(entry.source);
    }
    entry.controller.abort();
    try {
      await entry.stop();
    } catch (error) {
      reportError(error);
    }
  };

  const release = (entry: Entry): Promise<void> => {
    if (!entry.releasing) entry.releasing = detach(entry);
    return entry.releasing;
  };

  const delivery: InMemorySyncDelivery = {
    sent,
    begin(_family, _prefix, requestedId, stop, beginOptions, source) {
      if (closed) throw new Error('Sync delivery is closed');
      if (requestedId !== undefined) {
        throw new Error('Sync subscription ids are assigned by the host');
      }
      const id = randomUUID();
      const controller = new AbortController();
      const entry: Entry = {
        owner: undefined,
        source,
        stop,
        allow: beginOptions?.allow,
        controller,
        active: true,
        releasing: undefined,
      };
      const owner: SyncDeliveryOwner = {
        id,
        responseId: id,
        signal: controller.signal,
        emit(message) {
          if (!entry.active || entry.controller.signal.aborted) return;
          if (entry.allow && !entry.allow()) return;
          if (options.route) options.route(message, entry.source);
          else if (options.send) options.send(message, entry.source);
          else sent.push(message);
        },
        release: () => release(entry),
      };
      entry.owner = owner;
      entries.add(entry);
      let bucket = ownersBySource.get(entry.source);
      if (!bucket) {
        bucket = new Set();
        ownersBySource.set(entry.source, bucket);
      }
      bucket.add(entry);
      return owner;
    },
    emitForSource(message, source) {
      if (options.send) options.send(message, source);
      else sent.push(message);
    },
    owners(source) {
      const list = source === undefined ? [...entries] : [...(ownersBySource.get(source) ?? [])];
      const result: SyncDeliveryOwner[] = [];
      for (const entry of list) {
        if (entry.active && entry.owner) result.push(entry.owner);
      }
      return result;
    },
    async detachSource(source) {
      const bucket = ownersBySource.get(source);
      if (!bucket) return;
      await Promise.all([...bucket].map((entry) => release(entry)));
    },
    async releaseDisallowed() {
      const revoked = [...entries].filter((entry) => entry.allow && !entry.allow());
      await Promise.all(revoked.map((entry) => release(entry)));
    },
    async close() {
      closed = true;
      await Promise.all([...entries].map((entry) => release(entry)));
    },
  };
  return delivery;
}
