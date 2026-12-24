// New file (not derived from Paseo): narrow transport seam for the client sync engine.

import type {
  SyncCursor,
  SyncErrorEnvelope,
  SyncPageRequest,
  SyncResponsePayload,
  SyncUpdatePayload,
} from '@ophinion/protocol/sync/descriptor';

/** Options passed through to the transport for one request. */
export interface SyncRequestOptions {
  requestId?: string;
  timeout?: number;
}

/** A request message the host answers with `<prefix>.sync.response`. */
export interface SyncRequestMessage {
  readonly type: string;
  readonly args: unknown;
  readonly subscribe?: Record<string, never>;
  readonly sync?: SyncCursor;
  readonly page?: SyncPageRequest;
}

/** The host answered a request with a structured error envelope. */
export class SyncRpcError extends Error {
  readonly envelope: SyncErrorEnvelope;

  constructor(envelope: SyncErrorEnvelope) {
    super(envelope.message);
    this.name = 'SyncRpcError';
    this.envelope = envelope;
  }
}

/** Observer callbacks for one live subscription. */
export interface SyncSubscriptionObserver<TFrame extends { readonly subscriptionId?: string }> {
  snapshot(payload: TFrame): void;
  update(frame: SyncUpdatePayload<unknown>): void;
  error?(error: unknown): void;
}

/** A live subscription opened by {@link SyncHost.observe}. */
export interface SyncSubscription<
  T extends { subscriptionId?: string } = { subscriptionId: string },
> {
  readonly subscriptionId: string | null;
  subscribe(observer: SyncSubscriptionObserver<T>): () => void;
  /** Releases the subscription on the host. Errors are the caller's to report. */
  release(): void | Promise<void>;
}

/**
 * The connection a registry runs on. `request` resolves with the unwrapped payload and throws on
 * transport failure; a payload carrying `error` is mapped to `SyncRpcError` by the registry.
 * `observe` opens a subscription and accepts the first response once the host assigned its id.
 */
export type SyncHostRequestMessage = SyncRequestMessage | Record<string, unknown>;
export interface SyncHost {
  request(
    message: SyncRequestMessage | Record<string, unknown>,
    responseType: string,
    options?: SyncRequestOptions,
  ): Promise<SyncResponsePayload<unknown, unknown> | Record<string, unknown>>;
  observe<T extends { subscriptionId?: string }>(
    request: (accept: (value: T) => void) => Promise<T>,
  ): SyncSubscription<T>;
}
