import type { SyncErrorEnvelope } from '@ophinion/protocol/sync/descriptor';
import type {
  SyncTransactionDescriptor,
  SyncTransactionRequest,
  SyncTransactionResponse,
} from '@ophinion/protocol/sync/transaction';
import { SyncDomainError, toInternalErrorEnvelope, toSyncErrorEnvelope } from './errors.js';

export interface SyncTransactionEnvelope {
  type: string;
  payload: SyncTransactionResponse;
}

/** Outcome of a domain commit callback. */
export type SyncTransactionCommitResult =
  | { status: 'accepted'; syncId: number }
  | { status: 'rejected'; error: SyncDomainError | SyncErrorEnvelope };

export interface HandleSyncTransactionOptions<TArgs, TIntent> {
  /** Any descriptor-shaped target; only `responseType` is used for the envelope type. */
  transaction: Pick<SyncTransactionDescriptor<string, TArgs, TIntent>, 'responseType'>;
  request: SyncTransactionRequest<TArgs, TIntent>;
  /** Throws or returns a rejection envelope when the client may not submit. */
  authorize: (
    request: SyncTransactionRequest<TArgs, TIntent>,
  ) => void | SyncErrorEnvelope | Promise<void | SyncErrorEnvelope>;
  /** Applies the intent at most once; may throw `SyncDomainError` or return a rejection. */
  commit: (
    request: SyncTransactionRequest<TArgs, TIntent>,
  ) => SyncTransactionCommitResult | Promise<SyncTransactionCommitResult>;
  /** Structured log sink for unexpected failures. */
  onError?: (error: unknown) => void;
  /** Idempotency cache capacity. Default 4,096. */
  maxIdempotencyEntries?: number;
}

export interface SyncTransactionHandler<TArgs, TIntent> {
  handle(request: SyncTransactionRequest<TArgs, TIntent>): Promise<SyncTransactionEnvelope>;
  /** Clears the idempotency cache and rejects later transactions with `unavailable`. */
  close(): void;
}

interface CacheEntry {
  fingerprint: string;
  response: SyncTransactionResponse;
}

const DEFAULT_MAX_IDEMPOTENCY_ENTRIES = 4096;
const MAX_CANONICAL_DEPTH = 32;
const MAX_CANONICAL_CHARS = 64 * 1024;

function canonicalJson(value: unknown, depth = 0): string {
  if (depth > MAX_CANONICAL_DEPTH) {
    throw new SyncDomainError({
      code: 'too_large',
      message: 'Transaction intent nesting exceeds the configured limit',
    });
  }
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  let result: string;
  if (Array.isArray(value)) {
    result = `[${value.map((entry) => canonicalJson(entry, depth + 1)).join(',')}]`;
  } else {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const entry = record[key];
      if (entry === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${canonicalJson(entry, depth + 1)}`);
    }
    result = `{${parts.join(',')}}`;
  }
  if (result.length > MAX_CANONICAL_CHARS) {
    throw new SyncDomainError({
      code: 'too_large',
      message: 'Transaction intent exceeds the configured size limit',
    });
  }
  return result;
}

function validateRequest<TArgs, TIntent>(
  request: SyncTransactionRequest<TArgs, TIntent>,
): SyncDomainError | null {
  if (typeof request.requestId !== 'string' || request.requestId.length === 0) {
    return new SyncDomainError({ code: 'invalid_request', message: 'requestId is required' });
  }
  if (typeof request.clientId !== 'string' || request.clientId.length === 0) {
    return new SyncDomainError({ code: 'invalid_request', message: 'clientId is required' });
  }
  if (!Number.isSafeInteger(request.transactionId) || request.transactionId < 0) {
    return new SyncDomainError({
      code: 'invalid_request',
      message: 'transactionId must be a non-negative integer',
    });
  }
  if (
    request.baseSyncId !== undefined &&
    (!Number.isSafeInteger(request.baseSyncId) || request.baseSyncId < 0)
  ) {
    return new SyncDomainError({
      code: 'invalid_request',
      message: 'baseSyncId must be a non-negative integer',
    });
  }
  return null;
}

function envelopeFrom(error: SyncDomainError | SyncErrorEnvelope): SyncErrorEnvelope {
  return error instanceof SyncDomainError ? toSyncErrorEnvelope(error) : error;
}

const CLOSED_ERROR = new SyncDomainError({
  code: 'unavailable',
  message: 'Transaction handler is closed',
});

/**
 * Generic transaction boundary: validates and authorizes the request, applies the intent at most
 * once per `clientId:transactionId`, and returns accepted with the committed sync id or rejected
 * with a bounded envelope. Same intent replays the stored result; a different intent conflicts.
 */
export function handleSyncTransaction<TArgs, TIntent>(
  options: HandleSyncTransactionOptions<TArgs, TIntent>,
): Promise<SyncTransactionEnvelope> {
  const handler = createSyncTransactionHandler({
    transaction: options.transaction,
    authorize: options.authorize,
    commit: options.commit,
    ...(options.onError ? { onError: options.onError } : {}),
    ...(options.maxIdempotencyEntries !== undefined
      ? { maxIdempotencyEntries: options.maxIdempotencyEntries }
      : {}),
  });
  return handler.handle(options.request);
}

export function createSyncTransactionHandler<TArgs = unknown, TIntent = unknown>(options: {
  transaction: Pick<SyncTransactionDescriptor<string, TArgs, TIntent>, 'responseType'>;
  authorize: (
    request: SyncTransactionRequest<TArgs, TIntent>,
  ) => void | SyncErrorEnvelope | Promise<void | SyncErrorEnvelope>;
  commit: (
    request: SyncTransactionRequest<TArgs, TIntent>,
  ) => SyncTransactionCommitResult | Promise<SyncTransactionCommitResult>;
  onError?: (error: unknown) => void;
  maxIdempotencyEntries?: number;
}): SyncTransactionHandler<TArgs, TIntent> {
  const maxEntries = options.maxIdempotencyEntries ?? DEFAULT_MAX_IDEMPOTENCY_ENTRIES;
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
    throw new RangeError('maxIdempotencyEntries must be a positive integer');
  }
  const cache = new Map<string, CacheEntry>();
  let closed = false;
  const reportError = (error: unknown): void => {
    if (options.onError) options.onError(error);
    else console.error('[ophinion/daemon] sync transaction failed', error);
  };
  const fingerprintFor = (
    request: SyncTransactionRequest<TArgs, TIntent>,
  ): { fingerprint: string } | { error: SyncErrorEnvelope } => {
    try {
      return { fingerprint: canonicalJson({ args: request.args, intent: request.intent }) };
    } catch (error) {
      if (error instanceof SyncDomainError) return { error: toSyncErrorEnvelope(error) };
      reportError(error);
      return { error: toInternalErrorEnvelope() };
    }
  };

  const envelope = (response: SyncTransactionResponse): SyncTransactionEnvelope => ({
    type: options.transaction.responseType,
    payload: response,
  });

  const remember = (key: string, entry: CacheEntry): void => {
    cache.delete(key);
    cache.set(key, entry);
    while (cache.size > maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) return;
      cache.delete(oldest);
    }
  };

  return {
    async handle(request) {
      const reply = (
        status: 'accepted' | 'rejected',
        syncId: number | null,
        error: SyncErrorEnvelope | null,
      ): SyncTransactionEnvelope =>
        envelope({
          requestId: typeof request?.requestId === 'string' ? request.requestId : '',
          transactionId: typeof request?.transactionId === 'number' ? request.transactionId : 0,
          status,
          syncId,
          error,
        });

      if (closed) return reply('rejected', null, toSyncErrorEnvelope(CLOSED_ERROR));
      const invalid = validateRequest(request);
      if (invalid) return reply('rejected', null, toSyncErrorEnvelope(invalid));

      const key = `${request.clientId}:${request.transactionId}`;
      const computed = fingerprintFor(request);
      if ('error' in computed) return reply('rejected', null, computed.error);
      const { fingerprint } = computed;
      const cached = cache.get(key);
      if (cached) {
        cache.delete(key);
        cache.set(key, cached);
        if (cached.fingerprint === fingerprint) {
          return envelope({ ...cached.response, requestId: request.requestId });
        }
        return reply(
          'rejected',
          null,
          toSyncErrorEnvelope(
            new SyncDomainError({
              code: 'conflict',
              message: 'Transaction id reused with a different intent',
              domainCode: 'sync.transaction_conflict',
            }),
          ),
        );
      }

      let response: SyncTransactionEnvelope;
      try {
        const denied = await options.authorize(request);
        if (denied) {
          response = reply('rejected', null, envelopeFrom(denied));
        } else {
          const outcome = await options.commit(request);
          response =
            outcome.status === 'accepted'
              ? reply('accepted', outcome.syncId, null)
              : reply('rejected', null, envelopeFrom(outcome.error));
        }
      } catch (error) {
        if (error instanceof SyncDomainError) {
          response = reply('rejected', null, toSyncErrorEnvelope(error));
        } else {
          reportError(error);
          response = reply('rejected', null, toInternalErrorEnvelope());
        }
      }
      // Internal failures are not cached so a retry can succeed once the bug is fixed.
      if (response.payload.error?.code !== 'internal') {
        remember(key, { fingerprint, response: response.payload });
      }
      return response;
    },
    close() {
      closed = true;
      cache.clear();
    },
  };
}
