import type { SyncErrorEnvelope } from '../sync/descriptor.js';
import type {
  LlmErrorCode,
  LlmErrorDetails,
  LlmErrorEnvelope,
  ToolErrorCode,
} from './descriptor.js';

export type {
  LlmErrorCode,
  LlmErrorDetailValue,
  LlmErrorDetails,
  LlmErrorEnvelope,
  ToolErrorCode,
} from './descriptor.js';

// Kept local so this module has no runtime imports; values mirror the sync error bounds.
const LLM_ERROR_MESSAGE_MAX_LENGTH = 1024;
const LLM_ERROR_DOMAIN_CODE_MAX_LENGTH = 128;
const LLM_ERROR_DETAILS_MAX_ENTRIES = 16;
const LLM_ERROR_DETAILS_MAX_KEY_LENGTH = 64;
const LLM_ERROR_DETAILS_MAX_STRING_LENGTH = 256;

/** Published gateway error code tuple, including tool-loop result codes. */
export const LLM_ERROR_CODES = [
  'invalid_request',
  'unauthorized',
  'conflict',
  'not_found',
  'queue_full',
  'unsupported',
  'provider_not_configured',
  'provider_config_invalid',
  'no_compatible_provider',
  'workspace_limit',
  'llm_auth_failed',
  'llm_rate_limited',
  'llm_unavailable',
  'llm_timeout',
  'llm_budget_exhausted',
  'llm_invalid_output',
  'llm_cancelled',
  'llm_tool_limit',
  'llm_permission_timeout',
  'llm_interrupted',
  'provider_protocol_error',
  'permission_denied',
  'too_large',
  'tool_unavailable',
  'tool_timeout',
  'internal',
] as const satisfies readonly LlmErrorCode[];

export const TOOL_ERROR_CODES = [
  'invalid_request',
  'unauthorized',
  'permission_denied',
  'not_found',
  'too_large',
  'unsupported',
  'tool_unavailable',
  'tool_timeout',
  'internal',
] as const satisfies readonly ToolErrorCode[];

export { LLM_ERROR_MESSAGE_MAX_LENGTH, LLM_ERROR_DOMAIN_CODE_MAX_LENGTH };
export { LLM_ERROR_DETAILS_MAX_ENTRIES, LLM_ERROR_DETAILS_MAX_KEY_LENGTH };
export { LLM_ERROR_DETAILS_MAX_STRING_LENGTH };

const TRANSIENT_LLM_ERROR_CODES: Record<string, true> = {
  llm_rate_limited: true,
  llm_unavailable: true,
  llm_timeout: true,
  llm_interrupted: true,
};

const SYNC_ERROR_CODES: Record<string, true> = {
  invalid_request: true,
  unauthorized: true,
  not_found: true,
  conflict: true,
  rejected: true,
  too_large: true,
  unsupported: true,
  unavailable: true,
  timeout: true,
  internal: true,
};

export function isLlmErrorCode(value: unknown): value is LlmErrorCode {
  return typeof value === 'string' && (LLM_ERROR_CODES as readonly string[]).includes(value);
}

export function isToolErrorCode(value: unknown): value is ToolErrorCode {
  return typeof value === 'string' && (TOOL_ERROR_CODES as readonly string[]).includes(value);
}

/** Transient failures that retry with bounded backoff unless an envelope overrides `retryable`. */
export function isRetryableLlmErrorCode(code: LlmErrorCode): boolean {
  return TRANSIENT_LLM_ERROR_CODES[code] === true;
}

export interface LlmErrorInit {
  code: LlmErrorCode;
  message: string;
  retryable?: boolean;
  domainCode?: string;
  details?: LlmErrorDetails;
}

/** Builds an envelope with the explicit retryability default for its code. */
export function createLlmErrorEnvelope(init: LlmErrorInit): LlmErrorEnvelope {
  return {
    code: init.code,
    message: init.message,
    retryable: init.retryable ?? isRetryableLlmErrorCode(init.code),
    ...(init.domainCode !== undefined ? { domainCode: init.domainCode } : {}),
    ...(init.details !== undefined ? { details: init.details } : {}),
  };
}

/**
 * Maps a gateway envelope onto the shared sync envelope shape. Gateway codes that are not
 * transport codes become `rejected` with the gateway code preserved in `domainCode`.
 */
export function toSyncErrorEnvelope(envelope: LlmErrorEnvelope): SyncErrorEnvelope {
  const mappedCode = SYNC_ERROR_CODES[envelope.code]
    ? (envelope.code as SyncErrorEnvelope['code'])
    : 'rejected';
  const domainCode =
    mappedCode === envelope.code ? envelope.domainCode : (envelope.domainCode ?? envelope.code);
  return {
    code: mappedCode,
    message: envelope.message,
    retryable: envelope.retryable,
    ...(domainCode !== undefined ? { domainCode } : {}),
    ...(envelope.details !== undefined ? { details: envelope.details } : {}),
  };
}
