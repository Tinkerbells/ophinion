// Gateway error classification, secret redaction and structured logging helpers.

import {
  createLlmErrorEnvelope,
  isLlmErrorCode,
  type LlmErrorCode,
  type LlmErrorDetails,
  type LlmErrorEnvelope,
  type ToolErrorCode,
} from '@ophinion/protocol/llm';

export interface GatewayErrorInit {
  code: LlmErrorCode;
  message: string;
  retryable?: boolean;
  domainCode?: string;
  details?: LlmErrorDetails;
  cause?: unknown;
}

/** Operational gateway failure carrying a stable wire envelope. */
export class GatewayError extends Error {
  readonly code: LlmErrorCode;
  readonly retryable: boolean;
  readonly domainCode?: string;
  readonly details?: LlmErrorDetails;

  constructor(init: GatewayErrorInit) {
    super(init.message, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = 'GatewayError';
    this.code = init.code;
    this.retryable = init.retryable ?? false;
    if (init.domainCode !== undefined) this.domainCode = init.domainCode;
    if (init.details !== undefined) this.details = init.details;
  }

  toEnvelope(): LlmErrorEnvelope {
    return createLlmErrorEnvelope({
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.domainCode !== undefined ? { domainCode: this.domainCode } : {}),
      ...(this.details !== undefined ? { details: this.details } : {}),
    });
  }
}

export class GatewayToolError extends GatewayError {
  readonly toolCode: ToolErrorCode;

  constructor(code: ToolErrorCode, message: string, cause?: unknown) {
    super({
      code: code === 'permission_denied' ? 'permission_denied' : code,
      message,
      retryable: code === 'tool_timeout',
      ...(cause !== undefined ? { cause } : {}),
    });
    this.name = 'GatewayToolError';
    this.toolCode = code;
  }
}

export function isGatewayError(value: unknown): value is GatewayError {
  return value instanceof GatewayError;
}

export function isAbortError(value: unknown): boolean {
  return (
    value instanceof Error &&
    (value.name === 'AbortError' || (value as { code?: unknown }).code === 'ABORT_ERR')
  );
}

const MAX_REDACT_DEPTH = 8;
const MAX_DIAGNOSTIC_LENGTH = 512;
const DEFAULT_INTERNAL_MESSAGE = 'The gateway could not complete the task.';

const REDACTION_MARKER_PATTERN = /\[(?:redacted|REDACTED)\]/g;

function unusedMarkerChar(sources: readonly string[]): string {
  for (let code = 0xe000; code <= 0xf8ff; code += 1) {
    const char = String.fromCharCode(code);
    if (sources.every((source) => !source.includes(char))) return char;
  }
  for (let code = 0; code <= 0x1f; code += 1) {
    const char = String.fromCharCode(code);
    if (sources.every((source) => !source.includes(char))) return char;
  }
  return '\u0000';
}

/**
 * Replaces every secret value with `marker` while preserving existing replacement markers,
 * so repeated redaction passes never expand or re-redact an already-redacted marker.
 */
export function redactSecretsWithMarker(
  text: string,
  secrets: readonly string[],
  marker: string,
): string {
  const values = [...new Set(secrets.filter((secret) => secret.length > 0))].sort(
    (left, right) => right.length - left.length,
  );
  if (text.length === 0 || values.length === 0) return text;
  const placeholder = unusedMarkerChar([text, marker, ...values]);
  const redactSegment = (segment: string): string => {
    let result = segment;
    for (const secret of values) result = result.split(secret).join(placeholder);
    return result;
  };
  let result = '';
  let lastIndex = 0;
  for (const match of text.matchAll(REDACTION_MARKER_PATTERN)) {
    const index = match.index ?? 0;
    result += redactSegment(text.slice(lastIndex, index));
    result += match[0];
    lastIndex = index + match[0].length;
  }
  result += redactSegment(text.slice(lastIndex));
  return result.split(placeholder).join(marker);
}

/** Replaces every known secret value in a string. Empty secrets are ignored. */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  return redactSecretsWithMarker(text, secrets, '[redacted]');
}

/** Recursively redacts string values for log payloads; bounded depth and arrays. */
export function redactValue(value: unknown, secrets: readonly string[], depth = 0): unknown {
  if (depth > MAX_REDACT_DEPTH) return '[truncated]';
  if (typeof value === 'string') return redactSecrets(value, secrets);
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 64).map((entry) => redactValue(entry, secrets, depth + 1));
  }
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>).slice(0, 64)) {
    result[redactSecrets(key, secrets)] = redactValue(entry, secrets, depth + 1);
  }
  return result;
}

export interface Redactor {
  text(value: string): string;
  value(value: unknown): unknown;
}

export function createRedactor(secrets: readonly string[]): Redactor {
  const safeSecrets = secrets.filter((secret) => secret.length > 0);
  return {
    text: (value) => redactSecrets(value, safeSecrets),
    value: (value) => redactValue(value, safeSecrets),
  };
}

export function boundedDiagnostic(value: string, secrets: readonly string[] = []): string {
  const clean = redactSecrets(value.replace(/\s+/g, ' ').trim(), secrets);
  return clean.length <= MAX_DIAGNOSTIC_LENGTH
    ? clean
    : `${clean.slice(0, MAX_DIAGNOSTIC_LENGTH - 1)}…`;
}

/** Maps any operational failure to a safe public envelope. Programmer bugs become `internal`. */
export function toGatewayErrorEnvelope(
  error: unknown,
  secrets: readonly string[] = [],
): LlmErrorEnvelope {
  if (error instanceof GatewayError) {
    const envelope = error.toEnvelope();
    return {
      ...envelope,
      message: boundedDiagnostic(envelope.message, secrets),
      ...(envelope.details
        ? {
            details: Object.fromEntries(
              Object.entries(envelope.details).map(([key, value]) => [
                key,
                typeof value === 'string' ? boundedDiagnostic(value, secrets) : value,
              ]),
            ),
          }
        : {}),
    };
  }
  if (isAbortError(error)) {
    return createLlmErrorEnvelope({ code: 'llm_cancelled', message: 'The task was cancelled.' });
  }
  if (isLlmErrorCode((error as { code?: unknown } | null)?.code)) {
    const code = (error as { code: LlmErrorCode }).code;
    const rawMessage = error instanceof Error ? error.message : 'Gateway failure';
    return createLlmErrorEnvelope({
      code,
      message: boundedDiagnostic(rawMessage || 'Gateway failure', secrets),
    });
  }
  return createLlmErrorEnvelope({ code: 'internal', message: DEFAULT_INTERNAL_MESSAGE });
}

export interface StructuredLogEntry {
  level: 'debug' | 'info' | 'warn' | 'error';
  event: string;
  fields?: Record<string, unknown>;
}

export interface StructuredLogSink {
  write(entry: StructuredLogEntry): void;
}

export interface SafeLogger {
  debug(event: string, fields?: Record<string, unknown>): void;
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, error: unknown, fields?: Record<string, unknown>): void;
}

/**
 * Privacy-preserving structured logger: never serializes prompts, tool arguments/results or
 * secrets; callers should pass only metadata fields.
 */
export function createSafeLogger(options: {
  sink: StructuredLogSink;
  secrets?: readonly string[];
  onError?: (error: unknown) => void;
}): SafeLogger {
  const redactor = createRedactor(options.secrets ?? []);
  const write = (entry: StructuredLogEntry): void => {
    try {
      const safeFields =
        entry.fields === undefined
          ? undefined
          : (redactor.value(entry.fields) as Record<string, unknown>);
      options.sink.write(safeFields === undefined ? entry : { ...entry, fields: safeFields });
    } catch (error) {
      options.onError?.(error);
    }
  };
  return {
    debug: (event, fields) =>
      write({ level: 'debug', event, ...(fields !== undefined ? { fields } : {}) }),
    info: (event, fields) =>
      write({ level: 'info', event, ...(fields !== undefined ? { fields } : {}) }),
    warn: (event, fields) =>
      write({ level: 'warn', event, ...(fields !== undefined ? { fields } : {}) }),
    error: (event, error, fields) =>
      write({
        level: 'error',
        event,
        fields: {
          ...(fields ?? {}),
          errorCode: error instanceof GatewayError ? error.code : 'internal',
          errorMessage: boundedDiagnostic(
            error instanceof Error ? error.message : String(error),
            options.secrets ?? [],
          ),
        },
      }),
  };
}
