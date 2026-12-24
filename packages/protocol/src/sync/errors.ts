import type { SyncErrorCode, SyncErrorDetails, SyncErrorEnvelope } from './descriptor.js';

export type {
  SyncErrorCode,
  SyncErrorDetailValue,
  SyncErrorDetails,
  SyncErrorEnvelope,
} from './descriptor.js';

/** Stable wire error codes. The tuple order is part of the published ordering. */
export const SYNC_ERROR_CODES = [
  'invalid_request',
  'unauthorized',
  'not_found',
  'conflict',
  'rejected',
  'too_large',
  'unsupported',
  'unavailable',
  'timeout',
  'internal',
] as const satisfies readonly SyncErrorCode[];

export const SYNC_ERROR_MESSAGE_MAX_LENGTH = 1024;
export const SYNC_DOMAIN_CODE_MAX_LENGTH = 128;
export const SYNC_ERROR_DETAILS_MAX_ENTRIES = 16;
export const SYNC_ERROR_DETAILS_MAX_KEY_LENGTH = 64;
export const SYNC_ERROR_DETAILS_MAX_STRING_LENGTH = 256;

export function isSyncErrorCode(value: unknown): value is SyncErrorCode {
  return typeof value === 'string' && (SYNC_ERROR_CODES as readonly string[]).includes(value);
}

/** Transient failures that retry with backoff unless an envelope overrides `retryable`. */
export function isRetryableSyncErrorCode(code: SyncErrorCode): boolean {
  return code === 'unavailable' || code === 'timeout';
}

export interface SyncErrorInit {
  code: SyncErrorCode;
  message: string;
  retryable?: boolean;
  domainCode?: string;
  details?: SyncErrorDetails;
}

/** Builds an envelope with an explicit retryability default for its code. */
export function createSyncErrorEnvelope(init: SyncErrorInit): SyncErrorEnvelope {
  return {
    code: init.code,
    message: init.message,
    retryable: init.retryable ?? isRetryableSyncErrorCode(init.code),
    ...(init.domainCode !== undefined ? { domainCode: init.domainCode } : {}),
    ...(init.details !== undefined ? { details: init.details } : {}),
  };
}
