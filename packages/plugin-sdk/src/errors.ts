import {
  PLUGIN_ERROR_MESSAGE_MAX_LENGTH,
  type PluginErrorCode,
  type PluginErrorInfo,
} from '@ophinion/protocol/plugin';

export * from '@ophinion/protocol/plugin';

export interface PluginErrorOptions {
  readonly retryable?: boolean;
  readonly cause?: unknown;
}

/** Transient codes retry safely unless a PluginError overrides `retryable`. */
export function isRetryablePluginErrorCode(code: PluginErrorCode): boolean {
  return (
    code === 'activation_timeout' || code === 'cleanup_timeout' || code === 'service_unavailable'
  );
}

/** Stable plugin failure with a machine-readable code and bounded status-safe info. */
export class PluginError extends Error {
  readonly code: PluginErrorCode;
  readonly retryable: boolean;

  constructor(code: PluginErrorCode, message: string, options: PluginErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'PluginError';
    this.code = code;
    this.retryable = options.retryable ?? isRetryablePluginErrorCode(code);
  }
}

const FALLBACK_ERROR_MESSAGE = 'Plugin operation failed';

function boundErrorMessage(message: string): string {
  const trimmed = message.trim();
  const value = trimmed.length === 0 ? FALLBACK_ERROR_MESSAGE : trimmed;
  return value.length > PLUGIN_ERROR_MESSAGE_MAX_LENGTH
    ? value.slice(0, PLUGIN_ERROR_MESSAGE_MAX_LENGTH)
    : value;
}

export function toPluginErrorInfo(
  error: unknown,
  fallbackCode: PluginErrorCode = 'activation_failed',
): PluginErrorInfo {
  if (error instanceof PluginError) {
    return {
      code: error.code,
      message: boundErrorMessage(error.message),
      retryable: error.retryable,
    };
  }
  return {
    code: fallbackCode,
    message: FALLBACK_ERROR_MESSAGE,
    retryable: isRetryablePluginErrorCode(fallbackCode),
  };
}
