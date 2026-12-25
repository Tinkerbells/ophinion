// New file (not derived from Paseo): narrow transport seam for the client sync engine.

import type {
  SyncCursor,
  SyncErrorEnvelope,
  SyncPageRequest,
  SyncResponsePayload,
  SyncUpdatePayload,
} from '@ophinion/protocol/sync/descriptor';
import {
  SYNC_DOMAIN_CODE_MAX_LENGTH,
  SYNC_ERROR_DETAILS_MAX_ENTRIES,
  SYNC_ERROR_DETAILS_MAX_KEY_LENGTH,
  SYNC_ERROR_DETAILS_MAX_STRING_LENGTH,
  SYNC_ERROR_MESSAGE_MAX_LENGTH,
  isSyncErrorCode,
} from '@ophinion/protocol/sync/errors';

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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isErrorDetailEntry(key: string, detail: unknown): boolean {
  if (key.length === 0 || key.length > SYNC_ERROR_DETAILS_MAX_KEY_LENGTH) return false;
  if (typeof detail === 'string') return detail.length <= SYNC_ERROR_DETAILS_MAX_STRING_LENGTH;
  if (typeof detail === 'number') return Number.isFinite(detail);
  return typeof detail === 'boolean' || detail === null;
}

function isSyncErrorDetails(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  const entries = Object.entries(value);
  if (entries.length > SYNC_ERROR_DETAILS_MAX_ENTRIES) return false;
  return entries.every(([key, detail]) => isErrorDetailEntry(key, detail));
}

/** Structural validation for inbound error envelopes; unknown optional fields are ignored. */
export function isSyncErrorEnvelope(value: unknown): value is SyncErrorEnvelope {
  if (!isPlainRecord(value)) return false;
  if (!isSyncErrorCode(value.code)) return false;
  if (
    typeof value.message !== 'string' ||
    value.message.length === 0 ||
    value.message.length > SYNC_ERROR_MESSAGE_MAX_LENGTH
  ) {
    return false;
  }
  if (typeof value.retryable !== 'boolean') return false;
  if (
    value.domainCode !== undefined &&
    (typeof value.domainCode !== 'string' ||
      value.domainCode.length === 0 ||
      value.domainCode.length > SYNC_DOMAIN_CODE_MAX_LENGTH)
  ) {
    return false;
  }
  return value.details === undefined || isSyncErrorDetails(value.details);
}

/** Structural validation for inbound live updates; negative or non-integer ids are rejected. */
export function isSyncUpdatePayload(value: unknown): value is SyncUpdatePayload<unknown> {
  if (!isPlainRecord(value)) return false;
  if (value.subscriptionId !== undefined && typeof value.subscriptionId !== 'string') return false;
  if (typeof value.epoch !== 'string') return false;
  if (!isNonNegativeSafeInteger(value.prevSyncId)) return false;
  if (!isNonNegativeSafeInteger(value.syncId)) return false;
  return Object.hasOwn(value, 'event');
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
