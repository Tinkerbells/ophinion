/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import {
  createSyncErrorEnvelope,
  isRetryableSyncErrorCode,
  isSyncErrorCode,
  SYNC_DOMAIN_CODE_MAX_LENGTH,
  SYNC_ERROR_DETAILS_MAX_ENTRIES,
  SYNC_ERROR_DETAILS_MAX_KEY_LENGTH,
  SYNC_ERROR_DETAILS_MAX_STRING_LENGTH,
  SYNC_ERROR_MESSAGE_MAX_LENGTH,
  type SyncErrorCode,
  type SyncErrorDetails,
  type SyncErrorEnvelope,
} from '@ophinion/protocol/sync/errors';

export interface SyncDomainErrorInit {
  code: SyncErrorCode;
  message: string;
  retryable?: boolean;
  domainCode?: string;
  details?: SyncErrorDetails;
}

/** An operational failure at the daemon request boundary; mapped to a wire envelope. */
export class SyncDomainError extends Error {
  readonly code: SyncErrorCode;
  readonly retryable: boolean;
  readonly domainCode?: string;
  readonly details?: SyncErrorDetails;

  constructor(init: SyncDomainErrorInit) {
    super(init.message);
    this.name = 'SyncDomainError';
    this.code = init.code;
    this.retryable = init.retryable ?? isRetryableSyncErrorCode(init.code);
    if (init.domainCode !== undefined) this.domainCode = init.domainCode;
    if (init.details !== undefined) this.details = init.details;
  }
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max);
}

function boundedDetails(details: SyncErrorDetails | undefined): SyncErrorDetails | undefined {
  if (!details) return undefined;
  const bounded: SyncErrorDetails = {};
  let count = 0;
  for (const [key, value] of Object.entries(details)) {
    if (count >= SYNC_ERROR_DETAILS_MAX_ENTRIES) break;
    const boundedKey = truncate(key, SYNC_ERROR_DETAILS_MAX_KEY_LENGTH);
    if (boundedKey.length === 0) continue;
    bounded[boundedKey] =
      typeof value === 'string' ? truncate(value, SYNC_ERROR_DETAILS_MAX_STRING_LENGTH) : value;
    count += 1;
  }
  return bounded;
}

/** Maps a domain error to a wire-safe, bounded envelope. */
export function toSyncErrorEnvelope(error: SyncDomainError): SyncErrorEnvelope {
  return createSyncErrorEnvelope({
    code: isSyncErrorCode(error.code) ? error.code : 'internal',
    message: truncate(error.message, SYNC_ERROR_MESSAGE_MAX_LENGTH) || 'Request failed',
    retryable: error.retryable,
    ...(error.domainCode !== undefined
      ? { domainCode: truncate(error.domainCode, SYNC_DOMAIN_CODE_MAX_LENGTH) }
      : {}),
    ...(error.details !== undefined ? { details: boundedDetails(error.details) } : {}),
  });
}

const DEFAULT_MESSAGES: Record<SyncErrorCode, string> = {
  invalid_request: 'Invalid request',
  unauthorized: 'Not authorized',
  not_found: 'Not found',
  conflict: 'Conflict',
  rejected: 'Rejected',
  too_large: 'Response too large',
  unsupported: 'Unsupported',
  unavailable: 'Service unavailable',
  timeout: 'Request timed out',
  internal: 'Internal error',
};

/** Generic envelope with no details from the underlying error. */
export function toInternalErrorEnvelope(): SyncErrorEnvelope {
  return createSyncErrorEnvelope({ code: 'internal', message: DEFAULT_MESSAGES.internal });
}

/** Converts any thrown value: domain errors keep their shape, everything else is generic. */
export function errorToSyncErrorEnvelope(error: unknown): SyncErrorEnvelope {
  if (error instanceof SyncDomainError) return toSyncErrorEnvelope(error);
  return toInternalErrorEnvelope();
}
