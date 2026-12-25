// Canonical model-API provider contract for Ophinion's LLM gateway.
// Adapters translate provider wire protocols into these types and into protocol types
// (ProviderConfig, ProviderStatusInfo, ProviderCatalog, TaskUsage, LlmErrorEnvelope).
// Every external dependency is injected: fetch, clock and secret resolution.

import {
  LLM_CATALOG_MAX_MODELS,
  LLM_DIAGNOSTIC_MAX_LENGTH,
  LLM_LABEL_MAX_LENGTH,
  LLM_MODEL_ID_MAX_LENGTH,
  LLM_SETTINGS_STRING_MAX_LENGTH,
  LLM_TASK_RESULT_MAX_LENGTH,
  type CatalogModel,
  type JsonSchema,
  type JsonValue,
  type LlmErrorCode,
  type LlmErrorDetails,
  type LlmErrorEnvelope,
  type ModelPricing,
  type ProviderCapabilities,
  type ProviderCatalog,
  type ProviderConfig,
  type ProviderConfigValue,
  type ProviderStatusInfo,
  type TaskMessage,
  type TaskUsage,
  type ToolCall,
  type ToolCategory,
  type ToolDefinition,
} from '@ophinion/protocol/llm/descriptor';
import {
  createLlmErrorEnvelope,
  LLM_ERROR_MESSAGE_MAX_LENGTH,
} from '@ophinion/protocol/llm/errors';

export const MAX_PROVIDER_RESPONSE_BYTES = 8 * 1024 * 1024;
export const MAX_PROVIDER_LINE_CHARS = 1024 * 1024;
export const MAX_PROVIDER_TOOL_ARGUMENT_CHARS = 1024 * 1024;
export const MAX_PROVIDER_HEADERS = 32;
export const DEFAULT_STATUS_TIMEOUT_MS = 10_000;

// ---------------------------------------------------------------------------
// Injected dependencies
// ---------------------------------------------------------------------------

export interface Clock {
  now(): Date;
}

export interface FetchInit {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

export interface FetchResponseLike {
  status: number;
  headers: { get(name: string): string | null };
  body?: AsyncIterable<Uint8Array> | null;
  text(): Promise<string>;
}

export type FetchLike = (url: string, init: FetchInit) => Promise<FetchResponseLike>;

export interface ProviderRuntimeDeps {
  fetch: FetchLike;
  clock: Clock;
  /**
   * Resolves a provider secret at call time. Secrets live in the daemon secret store and
   * never in ProviderConfig.settings. Returning undefined/blank means "not set".
   */
  resolveSecret?: (
    config: ProviderConfig,
    field: string,
  ) => string | undefined | Promise<string | undefined>;
}

// ---------------------------------------------------------------------------
// Canonical request, response and event types
// ---------------------------------------------------------------------------

/** A TaskMessage plus assistant tool calls and tool-result error metadata. */
export interface CanonicalMessage extends TaskMessage {
  /** Tool calls emitted by the assistant in a previous turn. */
  toolCalls?: ToolCall[];
  /** Marks a role: 'tool' message as an error result. */
  isError?: boolean;
}

export interface ProviderRequest {
  model: string;
  messages: CanonicalMessage[];
  responseSchema?: JsonSchema;
  tools?: ToolDefinition[];
  maxOutputTokens?: number;
  temperature?: number;
  stream?: boolean;
}

export type ProviderFinishReason = 'stop' | 'tool_calls' | 'length' | 'content_filter' | 'other';

export interface ProviderResponse {
  text: string;
  structured?: JsonValue;
  toolCalls: ToolCall[];
  usage: TaskUsage;
  finishReason: ProviderFinishReason;
}

export type ProviderEvent =
  | { type: 'output_delta'; text: string }
  | { type: 'reasoning_delta'; text: string }
  | {
      type: 'tool_call_delta';
      index: number;
      id?: string;
      name?: string;
      argumentsDelta?: string;
    }
  | { type: 'tool_call'; call: ToolCall }
  | { type: 'usage'; usage: TaskUsage };

export interface GenerateOptions {
  signal?: AbortSignal;
  onEvent?: (event: ProviderEvent) => void;
}

export interface ProviderClient {
  generate(request: ProviderRequest, options?: GenerateOptions): Promise<ProviderResponse>;
}

export interface ProviderAdapter {
  readonly type: string;
  capabilities(config: ProviderConfig): ProviderCapabilities;
  status(config: ProviderConfig): Promise<ProviderStatusInfo>;
  listCatalog(config: ProviderConfig): Promise<ProviderCatalog>;
  createClient(config: ProviderConfig): ProviderClient;
}

// ---------------------------------------------------------------------------
// Errors and redaction
// ---------------------------------------------------------------------------

/** Operational provider failure carrying a bounded protocol error envelope. */
export class LlmProviderError extends Error {
  readonly envelope: LlmErrorEnvelope;

  constructor(envelope: LlmErrorEnvelope) {
    super(envelope.message);
    this.name = 'LlmProviderError';
    this.envelope = envelope;
  }

  get code(): LlmErrorCode {
    return this.envelope.code;
  }
}

export interface ProviderErrorInit {
  retryable?: boolean;
  domainCode?: string;
  details?: LlmErrorDetails;
}

export function providerError(
  code: LlmErrorCode,
  message: string,
  init?: ProviderErrorInit,
): LlmProviderError {
  const boundedMessage = truncateText(message.trim() || code, LLM_ERROR_MESSAGE_MAX_LENGTH);
  return new LlmProviderError(
    createLlmErrorEnvelope({
      code,
      message: boundedMessage,
      ...(init?.retryable !== undefined ? { retryable: init.retryable } : {}),
      ...(init?.domainCode !== undefined ? { domainCode: truncateText(init.domainCode, 128) } : {}),
      ...(init?.details !== undefined ? { details: boundDetails(init.details) } : {}),
    }),
  );
}

function boundDetails(details: LlmErrorDetails): LlmErrorDetails {
  const bounded: LlmErrorDetails = {};
  let count = 0;
  for (const [key, value] of Object.entries(details)) {
    if (count >= 16) break;
    if (key.length === 0 || key.length > 64) continue;
    bounded[key] = typeof value === 'string' ? truncateText(value, 256) : value;
    count += 1;
  }
  return bounded;
}

export function truncateText(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  if (maxLength <= 1) return value.slice(0, Math.max(0, maxLength));
  return `${value.slice(0, maxLength - 1)}…`;
}

/** Replaces configured secret values and common credential shapes in diagnostics. */
export function redactSecrets(value: string, secrets: readonly string[] = []): string {
  let result = value;
  for (const secret of secrets) {
    if (secret.length === 0) continue;
    result = result.split(secret).join('[redacted]');
  }
  result = result.replace(/Bearer\s+[a-z0-9._~+/=-]+/gi, 'Bearer [redacted]');
  result = result.replace(
    /\b(x-api-key|api[-_]?key|authorization)\s*[:=]\s*\S+/gi,
    '$1=[redacted]',
  );
  return result;
}

/** Bounds and redacts provider-facing diagnostics; control characters are stripped. */
export function sanitizeDiagnostic(
  value: string,
  secrets: readonly string[] = [],
  maxLength: number = LLM_DIAGNOSTIC_MAX_LENGTH,
): string {
  const redacted = redactSecrets(value, secrets);
  // eslint-disable-next-line no-control-regex
  const withoutControl = redacted.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ');
  return truncateText(withoutControl.trim(), maxLength);
}

export function sanitizeSecrets(secrets: readonly (string | undefined)[]): string[] {
  return secrets.filter(
    (secret): secret is string => typeof secret === 'string' && secret.length > 0,
  );
}

export function httpError(
  providerLabel: string,
  status: number,
  retryAfterMs?: number,
): LlmProviderError {
  const details: LlmErrorDetails = { status, provider: providerLabel };
  if (status === 401 || status === 403) {
    return providerError(
      'llm_auth_failed',
      `${providerLabel} rejected authentication (HTTP ${status})`,
      {
        details,
      },
    );
  }
  if (status === 429) {
    const boundedRetry = boundRetryAfter(retryAfterMs);
    if (boundedRetry !== undefined) details.retryAfterMs = boundedRetry;
    return providerError(
      'llm_rate_limited',
      `${providerLabel} rate limited the request (HTTP 429)`,
      {
        details,
      },
    );
  }
  if (status === 408) {
    return providerError('llm_timeout', `${providerLabel} timed out the request (HTTP 408)`, {
      details,
    });
  }
  if (status >= 500) {
    return providerError('llm_unavailable', `${providerLabel} is unavailable (HTTP ${status})`, {
      details,
    });
  }
  return providerError(
    'invalid_request',
    `${providerLabel} rejected the request (HTTP ${status})`,
    {
      details,
    },
  );
}

function boundRetryAfter(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value < 0) return undefined;
  return Math.min(Math.trunc(value), 3_600_000);
}

export function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const seconds = Number(headerValue.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(headerValue);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return undefined;
}

export function protocolError(providerLabel: string, detail: string): LlmProviderError {
  return providerError('provider_protocol_error', `${providerLabel}: ${detail}`);
}

export function configError(detail: string): LlmProviderError {
  return providerError('provider_config_invalid', detail);
}

export interface TransportErrorContext {
  provider: string;
  signal?: AbortSignal;
  timedOut?: boolean;
  secrets?: readonly string[];
}

export function mapTransportError(
  error: unknown,
  context: TransportErrorContext,
): LlmProviderError {
  if (error instanceof LlmProviderError) return error;
  if (context.timedOut) {
    return providerError('llm_timeout', `${context.provider} request timed out`, {
      details: { provider: context.provider },
    });
  }
  if (context.signal?.aborted) {
    return providerError('llm_cancelled', `${context.provider} request was cancelled`, {
      retryable: false,
      details: { provider: context.provider },
    });
  }
  const isAbort =
    error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
  if (isAbort) {
    return providerError('llm_timeout', `${context.provider} request timed out`, {
      details: { provider: context.provider },
    });
  }
  const detail = sanitizeDiagnostic(transportErrorDetail(error), context.secrets ?? [], 128);
  const message =
    detail.length > 0 && detail !== 'Error'
      ? `${context.provider} request failed (${detail})`
      : `${context.provider} request failed`;
  return providerError('llm_unavailable', message, {
    details: { provider: context.provider },
  });
}

function transportErrorDetail(error: unknown): string {
  if (!(error instanceof Error)) return typeof error === 'string' ? error : 'unknown error';
  const cause = causeCode(error);
  if (cause !== undefined) return cause;
  if (error.message.length > 0) return error.message;
  return error.name;
}

function causeCode(error: Error): string | undefined {
  if (!('cause' in error)) return undefined;
  const cause = error.cause;
  if (cause && typeof cause === 'object' && 'code' in cause) {
    const code = cause.code;
    if (typeof code === 'string' && code.length > 0 && code.length <= 64) return code;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Timeout signal helper
// ---------------------------------------------------------------------------

export interface TimedSignal {
  signal: AbortSignal;
  timedOut(): boolean;
  dispose(): void;
}

export function createTimedSignal(
  outer: AbortSignal | undefined,
  timeoutMs: number | undefined,
): TimedSignal {
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort(outer?.reason);
  if (outer) {
    if (outer.aborted) controller.abort(outer.reason);
    else outer.addEventListener('abort', onAbort, { once: true });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (timeoutMs !== undefined && timeoutMs > 0 && !controller.signal.aborted) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timer.unref();
  }
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    dispose: () => {
      clearTimeout(timer);
      outer?.removeEventListener('abort', onAbort);
    },
  };
}

// ---------------------------------------------------------------------------
// Configuration settings helpers
// ---------------------------------------------------------------------------

export function readSetting(config: ProviderConfig, key: string): ProviderConfigValue | undefined {
  return Object.prototype.hasOwnProperty.call(config.settings, key)
    ? config.settings[key]
    : undefined;
}

export function readStringSetting(config: ProviderConfig, key: string): string | undefined {
  const value = readSetting(config, key);
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw configError(`Provider setting "${key}" must be a string`);
  return value;
}

export function readNumberSetting(config: ProviderConfig, key: string): number | undefined {
  const value = readSetting(config, key);
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw configError(`Provider setting "${key}" must be a finite number`);
  }
  return value;
}

export function readBooleanSetting(config: ProviderConfig, key: string): boolean | undefined {
  const value = readSetting(config, key);
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw configError(`Provider setting "${key}" must be a boolean`);
  return value;
}

export function readPositiveIntSetting(config: ProviderConfig, key: string): number | undefined {
  const value = readNumberSetting(config, key);
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value <= 0) {
    throw configError(`Provider setting "${key}" must be a positive integer`);
  }
  return value;
}

export function resolveBaseUrl(
  config: ProviderConfig,
  options: { settingKey?: string; fallback?: string } = {},
): string {
  const key = options.settingKey ?? 'baseUrl';
  const raw = readStringSetting(config, key)?.trim() ?? options.fallback;
  if (!raw) throw configError(`Provider setting "${key}" is required`);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw configError(`Provider setting "${key}" is not a valid URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw configError(`Provider setting "${key}" must use http or https`);
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw configError(`Provider setting "${key}" must not embed credentials`);
  }
  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    throw configError(`Provider setting "${key}" must not contain a query or fragment`);
  }
  let normalized = parsed.toString();
  while (normalized.endsWith('/')) normalized = normalized.slice(0, -1);
  return normalized;
}

const HEADER_NAME_PATTERN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

export function readHeadersSetting(
  config: ProviderConfig,
  key = 'headers',
): Record<string, string> {
  const raw = readStringSetting(config, key)?.trim();
  if (!raw) return {};
  if (raw.length > LLM_SETTINGS_STRING_MAX_LENGTH) {
    throw configError(`Provider setting "${key}" exceeds the size limit`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw configError(`Provider setting "${key}" must be a JSON object`);
  }
  if (!isRecord(parsed)) throw configError(`Provider setting "${key}" must be a JSON object`);
  const entries = Object.entries(parsed);
  if (entries.length > MAX_PROVIDER_HEADERS) {
    throw configError(`Provider setting "${key}" has too many headers`);
  }
  const headers: Record<string, string> = {};
  for (const [name, value] of entries) {
    if (!HEADER_NAME_PATTERN.test(name) || name.length > 128) {
      throw configError(`Provider setting "${key}" contains an invalid header name`);
    }
    if (typeof value !== 'string' || value.length > 4096 || /[\r\n]/.test(value)) {
      throw configError(`Provider setting "${key}" contains an invalid header value`);
    }
    setHeader(headers, name, value);
  }
  return headers;
}

export function setHeader(headers: Record<string, string>, name: string, value: string): void {
  const lower = name.toLowerCase();
  for (const existing of Object.keys(headers)) {
    if (existing.toLowerCase() === lower) delete headers[existing];
  }
  headers[name] = value;
}

export async function readSecret(
  deps: ProviderRuntimeDeps,
  config: ProviderConfig,
  field: string,
): Promise<string | undefined> {
  if (!deps.resolveSecret) return undefined;
  const value = await deps.resolveSecret(config, field);
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function readTimeoutSetting(config: ProviderConfig, fallback?: number): number | undefined {
  const value = readPositiveIntSetting(config, 'timeoutMs');
  return value ?? fallback;
}

// ---------------------------------------------------------------------------
// Capabilities, pricing and catalog helpers
// ---------------------------------------------------------------------------

export interface ModelApiCapabilityOptions {
  toolCalling: boolean;
  structuredOutput: boolean;
  vision: boolean;
  streaming: boolean;
  reasoningStream?: boolean;
  usageReporting: boolean;
  costReporting: boolean;
  modelDiscovery: boolean;
}

export function buildModelApiCapabilities(
  options: ModelApiCapabilityOptions,
): ProviderCapabilities {
  const toolCategories: ToolCategory[] = options.toolCalling ? ['web', 'mcp', 'other'] : [];
  return {
    structuredOutput: options.structuredOutput,
    streaming: options.streaming,
    ...(options.streaming && options.reasoningStream === true ? { reasoningStream: true } : {}),
    vision: options.vision,
    toolCalling: options.toolCalling,
    harnessTools: false,
    coreMcpTools: false,
    webTools: options.toolCalling,
    toolCategories,
    permissionTiers: [],
    usageReporting: options.usageReporting,
    costReporting: options.costReporting,
    modelDiscovery: options.modelDiscovery,
  };
}

export interface ModelCapabilityDefaults {
  supportsTools: boolean;
  supportsStructuredOutput: boolean;
  supportsVision: boolean;
}

export function readModelCapabilityDefaults(
  config: ProviderConfig,
  defaults: ModelCapabilityDefaults,
): ModelCapabilityDefaults {
  return {
    supportsTools: readBooleanSetting(config, 'supportsTools') ?? defaults.supportsTools,
    supportsStructuredOutput:
      readBooleanSetting(config, 'supportsStructuredOutput') ?? defaults.supportsStructuredOutput,
    supportsVision: readBooleanSetting(config, 'supportsVision') ?? defaults.supportsVision,
  };
}

export function readStreamingSetting(config: ProviderConfig, defaultValue = true): boolean {
  return readBooleanSetting(config, 'supportsStreaming') ?? defaultValue;
}

export function readReasoningStreamSetting(config: ProviderConfig, defaultValue = false): boolean {
  return readBooleanSetting(config, 'supportsReasoningStream') ?? defaultValue;
}

export function readPricing(config: ProviderConfig): ModelPricing | undefined {
  const input = readNumberSetting(config, 'inputPerMillion');
  const output = readNumberSetting(config, 'outputPerMillion');
  if (input === undefined || output === undefined) return undefined;
  if (input < 0 || output < 0) {
    throw configError('Provider pricing settings must be non-negative');
  }
  return { inputPerMillion: input, outputPerMillion: output };
}

export function hasPricing(config: ProviderConfig): boolean {
  try {
    return readPricing(config) !== undefined;
  } catch {
    return false;
  }
}

export function catalogModel(
  config: ProviderConfig,
  id: string,
  defaults: ModelCapabilityDefaults,
  overrides: Partial<CatalogModel> = {},
): CatalogModel {
  const capabilities = readModelCapabilityDefaults(config, defaults);
  const pricing = readPricing(config);
  const contextWindow = readPositiveIntSetting(config, 'contextWindow');
  const maxOutputTokens = readPositiveIntSetting(config, 'maxOutputTokens');
  const trimmedId = id.trim().slice(0, LLM_MODEL_ID_MAX_LENGTH);
  const label = (overrides.label ?? trimmedId).slice(0, LLM_LABEL_MAX_LENGTH);
  const model: CatalogModel = {
    id: trimmedId,
    label,
    supportsTools: overrides.supportsTools ?? capabilities.supportsTools,
    ...((overrides.supportsStructuredOutput ?? capabilities.supportsStructuredOutput)
      ? { supportsStructuredOutput: true }
      : { supportsStructuredOutput: false }),
    ...((overrides.supportsVision ?? capabilities.supportsVision)
      ? { supportsVision: true }
      : { supportsVision: false }),
    ...((overrides.contextWindow ?? contextWindow) !== undefined
      ? { contextWindow: overrides.contextWindow ?? contextWindow }
      : {}),
    ...((overrides.maxOutputTokens ?? maxOutputTokens) !== undefined
      ? { maxOutputTokens: overrides.maxOutputTokens ?? maxOutputTokens }
      : {}),
    ...(overrides.thinkingOptions !== undefined
      ? { thinkingOptions: overrides.thinkingOptions }
      : {}),
    ...((overrides.pricing ?? pricing !== undefined)
      ? { pricing: overrides.pricing ?? pricing }
      : {}),
  };
  return model;
}

export function boundCatalog(models: CatalogModel[], fetchedAt: string): ProviderCatalog {
  return {
    models: models.filter((model) => model.id.length > 0).slice(0, LLM_CATALOG_MAX_MODELS),
    fetchedAt,
  };
}

export function catalogFetchTime(deps: ProviderRuntimeDeps): string {
  return deps.clock.now().toISOString();
}

// ---------------------------------------------------------------------------
// Usage and structured-output helpers
// ---------------------------------------------------------------------------

export function normalizeTokenCount(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.trunc(value);
}

export function buildUsage(
  inputTokensRaw: unknown,
  outputTokensRaw: unknown,
  totalTokensRaw: unknown,
  pricing: ModelPricing | undefined,
  reportedCostRaw?: unknown,
): TaskUsage {
  const inputTokens = normalizeTokenCount(inputTokensRaw);
  const outputTokens = normalizeTokenCount(outputTokensRaw);
  const reportedTotal = normalizeTokenCount(totalTokensRaw);
  let totalTokens = reportedTotal;
  if (totalTokens === null && inputTokens !== null && outputTokens !== null) {
    totalTokens = inputTokens + outputTokens;
  }
  const reportedCost =
    typeof reportedCostRaw === 'number' && Number.isFinite(reportedCostRaw) && reportedCostRaw >= 0
      ? reportedCostRaw
      : undefined;
  if (reportedCost !== undefined) {
    return { inputTokens, outputTokens, totalTokens, costUsd: reportedCost, costKnown: true };
  }
  if (
    pricing !== undefined &&
    inputTokens !== null &&
    outputTokens !== null &&
    pricing.inputPerMillion !== undefined &&
    pricing.outputPerMillion !== undefined
  ) {
    const cost =
      (inputTokens / 1_000_000) * pricing.inputPerMillion +
      (outputTokens / 1_000_000) * pricing.outputPerMillion;
    return { inputTokens, outputTokens, totalTokens, costUsd: cost, costKnown: true };
  }
  return { inputTokens, outputTokens, totalTokens, costUsd: null, costKnown: false };
}

export function unknownUsage(): TaskUsage {
  return {
    inputTokens: null,
    outputTokens: null,
    totalTokens: null,
    costUsd: null,
    costKnown: false,
  };
}

export function parseStructuredOutput(text: string, requested: boolean): JsonValue | undefined {
  if (!requested) return undefined;
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;
  try {
    return JSON.parse(trimmed) as JsonValue;
  } catch {
    return undefined;
  }
}

export function jsonInstruction(schema: JsonSchema): string {
  const encoded = JSON.stringify(schema);
  const bounded = encoded.length > 16_384 ? `${encoded.slice(0, 16_384)}…` : encoded;
  return `Respond with a single JSON value conforming to this JSON Schema and no surrounding text: ${bounded}`;
}

export function parseToolArgumentsValue(raw: unknown, providerLabel: string): JsonValue {
  if (raw === undefined || raw === null) return {};
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return {};
    if (trimmed.length > MAX_PROVIDER_TOOL_ARGUMENT_CHARS) {
      throw providerError('too_large', 'Provider tool call arguments exceed the size limit');
    }
    try {
      return JSON.parse(trimmed) as JsonValue;
    } catch {
      throw protocolError(providerLabel, 'tool call arguments are not valid JSON');
    }
  }
  return raw as JsonValue;
}

export function requireToolCallId(id: unknown, index: number, providerLabel: string): string {
  if (typeof id === 'string' && id.trim().length > 0) return id.trim();
  if (id !== undefined && id !== null) {
    throw protocolError(providerLabel, 'tool call id is malformed');
  }
  return `call_${index}`;
}

export function requireObject(
  value: unknown,
  providerLabel: string,
  what: string,
): Record<string, unknown> {
  if (!isRecord(value)) throw protocolError(providerLabel, `${what} is not an object`);
  return value;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function appendBoundedText(current: string, addition: string): string {
  if (addition.length === 0) return current;
  const nextLength = current.length + addition.length;
  if (nextLength > LLM_TASK_RESULT_MAX_LENGTH) {
    throw providerError('too_large', 'Provider output exceeds the response size limit');
  }
  return current + addition;
}

// ---------------------------------------------------------------------------
// Bounded body, SSE and NDJSON readers
// ---------------------------------------------------------------------------

async function* readResponseChunks(
  response: FetchResponseLike,
  maxBytes: number,
): AsyncGenerator<Uint8Array> {
  if (!response.body) {
    const text = await response.text();
    const bytes = new TextEncoder().encode(text);
    if (bytes.byteLength > maxBytes) {
      throw providerError('too_large', 'Provider response exceeds the size limit');
    }
    if (bytes.byteLength > 0) yield bytes;
    return;
  }
  let totalBytes = 0;
  for await (const chunk of response.body) {
    totalBytes += chunk.byteLength;
    if (totalBytes > maxBytes) {
      throw providerError('too_large', 'Provider response exceeds the size limit');
    }
    if (chunk.byteLength > 0) yield chunk;
  }
}

export async function readResponseText(
  response: FetchResponseLike,
  maxBytes: number = MAX_PROVIDER_RESPONSE_BYTES,
): Promise<string> {
  const decoder = new TextDecoder();
  let text = '';
  for await (const chunk of readResponseChunks(response, maxBytes)) {
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

export async function readJsonBody(
  response: FetchResponseLike,
  providerLabel: string,
  maxBytes: number = MAX_PROVIDER_RESPONSE_BYTES,
): Promise<unknown> {
  const text = await readResponseText(response, maxBytes);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw protocolError(providerLabel, 'response body is not valid JSON');
  }
}

interface SseState {
  dataLines: string[];
  dataChars: number;
}

function consumeSseLine(rawLine: string, state: SseState, maxBytes: number): string | undefined {
  const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
  if (line === '') {
    if (state.dataLines.length === 0) return undefined;
    const data = state.dataLines.join('\n');
    state.dataLines.length = 0;
    state.dataChars = 0;
    return data;
  }
  if (line.startsWith(':') || !line.startsWith('data:')) return undefined;
  const value = line.slice(5);
  const data = value.startsWith(' ') ? value.slice(1) : value;
  state.dataChars += data.length;
  if (state.dataChars > maxBytes) {
    throw providerError('too_large', 'Provider stream event exceeds the size limit');
  }
  state.dataLines.push(data);
  return undefined;
}

function consumeSseLines(lines: readonly string[], state: SseState, maxBytes: number): string[] {
  const events: string[] = [];
  for (const line of lines) {
    const data = consumeSseLine(line, state, maxBytes);
    if (data !== undefined) events.push(data);
  }
  return events;
}

export async function* iterateSseData(
  response: FetchResponseLike,
  maxBytes: number = MAX_PROVIDER_RESPONSE_BYTES,
): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  const state: SseState = { dataLines: [], dataChars: 0 };
  let carry = '';
  let totalBytes = 0;

  for await (const chunk of readResponseChunks(response, maxBytes)) {
    totalBytes += chunk.byteLength;
    if (totalBytes > maxBytes) {
      throw providerError('too_large', 'Provider response exceeds the size limit');
    }
    carry += decoder.decode(chunk, { stream: true });
    if (carry.length > MAX_PROVIDER_LINE_CHARS) {
      throw providerError('too_large', 'Provider stream line exceeds the size limit');
    }
    const parts = carry.split('\n');
    carry = parts.pop() ?? '';
    for (const data of consumeSseLines(parts, state, maxBytes)) yield data;
  }
  const tail = decoder.decode();
  if (tail.length > 0) carry += tail;
  if (carry.length > 0) {
    for (const data of consumeSseLines(`${carry}\n`.split('\n'), state, maxBytes)) yield data;
  }
  if (state.dataLines.length > 0) {
    yield state.dataLines.join('\n');
  }
}

export async function* iterateNdjson(
  response: FetchResponseLike,
  providerLabel: string,
  maxBytes: number = MAX_PROVIDER_RESPONSE_BYTES,
): AsyncGenerator<unknown> {
  const decoder = new TextDecoder();
  let carry = '';
  let totalBytes = 0;

  const parseLine = (rawLine: string): unknown | undefined => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.trim().length === 0) return undefined;
    try {
      return JSON.parse(line) as unknown;
    } catch {
      throw protocolError(providerLabel, 'stream line is not valid JSON');
    }
  };

  for await (const chunk of readResponseChunks(response, maxBytes)) {
    totalBytes += chunk.byteLength;
    if (totalBytes > maxBytes) {
      throw providerError('too_large', 'Provider response exceeds the size limit');
    }
    carry += decoder.decode(chunk, { stream: true });
    if (carry.length > MAX_PROVIDER_LINE_CHARS) {
      throw providerError('too_large', 'Provider stream line exceeds the size limit');
    }
    const parts = carry.split('\n');
    carry = parts.pop() ?? '';
    for (const part of parts) {
      const parsed = parseLine(part);
      if (parsed !== undefined) yield parsed;
    }
  }
  const tail = decoder.decode();
  if (tail.length > 0) carry += tail;
  if (carry.length > 0) {
    const parsed = parseLine(carry);
    if (parsed !== undefined) yield parsed;
  }
}

export function headerValue(response: FetchResponseLike, name: string): string | null {
  return response.headers.get(name);
}

export function isJsonContentType(response: FetchResponseLike): boolean {
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
  return contentType.includes('application/json');
}
