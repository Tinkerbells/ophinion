// Anthropic Messages API adapter for Ophinion's LLM gateway.
// Maps canonical messages, tools/tool_use/tool_result blocks, images, structured JSON
// instructions, usage, streaming SSE events and errors. No secret or raw body leaves here.

import {
  LLM_TOOL_CALLS_MAX_COUNT,
  type CatalogModel,
  type JsonSchema,
  type JsonValue,
  type ModelPricing,
  type ProviderCapabilities,
  type ProviderCatalog,
  type ProviderConfig,
  type ProviderStatusInfo,
  type ToolCall,
  type ToolDefinition,
} from '@ophinion/protocol/llm/descriptor';
import {
  appendBoundedText,
  boundCatalog,
  buildModelApiCapabilities,
  buildUsage,
  catalogFetchTime,
  catalogModel,
  createTimedSignal,
  DEFAULT_STATUS_TIMEOUT_MS,
  headerValue,
  httpError,
  isJsonContentType,
  isRecord,
  iterateSseData,
  jsonInstruction,
  LlmProviderError,
  mapTransportError,
  MAX_PROVIDER_TOOL_ARGUMENT_CHARS,
  parseRetryAfterMs,
  parseStructuredOutput,
  parseToolArgumentsValue,
  protocolError,
  providerError,
  readHeadersSetting,
  readJsonBody,
  readModelCapabilityDefaults,
  readPricing,
  readPositiveIntSetting,
  readReasoningStreamSetting,
  readSecret,
  readStreamingSetting,
  readStringSetting,
  readTimeoutSetting,
  requireObject,
  requireToolCallId,
  resolveBaseUrl,
  sanitizeSecrets,
  setHeader,
  type CanonicalMessage,
  type FetchResponseLike,
  type GenerateOptions,
  type ModelCapabilityDefaults,
  type ProviderAdapter,
  type ProviderClient,
  type ProviderEvent,
  type ProviderRequest,
  type ProviderResponse,
  type ProviderRuntimeDeps,
} from './types.js';

export const ANTHROPIC_PROVIDER_TYPE = 'anthropic';
const LABEL = 'Anthropic';
const SECRET_FIELD = 'apiKey';
const DEFAULT_BASE_URL = 'https://api.anthropic.com';
const DEFAULT_VERSION = '2023-06-01';
const DEFAULT_MAX_TOKENS = 4096;
const SUPPORTED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];

const CAPABILITY_DEFAULTS: ModelCapabilityDefaults = {
  supportsTools: true,
  supportsStructuredOutput: true,
  supportsVision: true,
};

interface PreparedRequest {
  headers: Record<string, string>;
  secrets: string[];
  baseUrl: string;
  pricing: ModelPricing | undefined;
  defaults: ModelCapabilityDefaults;
  streaming: boolean;
  reasoningStream: boolean;
  maxTokens: number;
}

interface ToolBlockAccumulator {
  id?: string;
  name?: string;
  arguments: string;
  initialInput?: JsonValue;
}

async function prepare(
  deps: ProviderRuntimeDeps,
  config: ProviderConfig,
): Promise<PreparedRequest> {
  const baseUrl = resolveBaseUrl(config, { fallback: DEFAULT_BASE_URL });
  const headers = readHeadersSetting(config);
  setHeader(headers, 'Content-Type', 'application/json');
  const version = readStringSetting(config, 'anthropicVersion')?.trim() || DEFAULT_VERSION;
  setHeader(headers, 'anthropic-version', version);
  const apiKey = await readSecret(deps, config, SECRET_FIELD);
  if (apiKey === undefined) {
    throw providerError('llm_auth_failed', `${LABEL} API key is not configured`, {
      details: { provider: LABEL },
    });
  }
  setHeader(headers, 'x-api-key', apiKey);
  const maxTokens =
    readPositiveIntSetting(config, 'defaultMaxTokens') ??
    readPositiveIntSetting(config, 'maxOutputTokens') ??
    DEFAULT_MAX_TOKENS;
  const streaming = readStreamingSetting(config);
  return {
    headers,
    secrets: sanitizeSecrets([apiKey]),
    baseUrl,
    pricing: readPricing(config),
    defaults: readModelCapabilityDefaults(config, CAPABILITY_DEFAULTS),
    streaming,
    // Native thinking_delta blocks are displayable reasoning unless disabled in settings.
    reasoningStream: streaming && readReasoningStreamSetting(config, true),
    maxTokens,
  };
}

function mapStopReason(reason: unknown): ProviderResponse['finishReason'] {
  switch (reason) {
    case 'end_turn':
    case 'stop_sequence':
      return 'stop';
    case 'tool_use':
      return 'tool_calls';
    case 'max_tokens':
      return 'length';
    case 'refusal':
      return 'content_filter';
    default:
      return 'other';
  }
}

function validateImage(mimeType: string): void {
  if (!SUPPORTED_IMAGE_TYPES.includes(mimeType)) {
    throw providerError('unsupported', 'Anthropic does not support this image media type');
  }
}

function imageBlock(mimeType: string, dataBase64: string): Record<string, unknown> {
  validateImage(mimeType);
  return {
    type: 'image',
    source: { type: 'base64', media_type: mimeType, data: dataBase64 },
  };
}

function assistantToolUseBlocks(toolCalls: ToolCall[]): Array<Record<string, unknown>> {
  if (toolCalls.length > LLM_TOOL_CALLS_MAX_COUNT) {
    throw providerError('invalid_request', 'Too many assistant tool calls in one message');
  }
  return toolCalls.map((call) => {
    if (call.id.trim().length === 0) {
      throw providerError('invalid_request', 'Assistant tool call is missing an id');
    }
    if (call.name.trim().length === 0) {
      throw providerError('invalid_request', 'Assistant tool call is missing a name');
    }
    if (!isRecord(call.arguments)) {
      throw providerError('invalid_request', 'Anthropic tool call arguments must be an object');
    }
    return { type: 'tool_use', id: call.id, name: call.name, input: call.arguments };
  });
}

function assistantBlocks(message: CanonicalMessage): Array<Record<string, unknown>> {
  if (message.images && message.images.length > 0) {
    throw providerError('invalid_request', 'Images are only supported on user or tool messages');
  }
  const blocks: Array<Record<string, unknown>> = [];
  if (message.content.length > 0) blocks.push({ type: 'text', text: message.content });
  if (message.toolCalls) blocks.push(...assistantToolUseBlocks(message.toolCalls));
  if (blocks.length === 0) {
    throw providerError('invalid_request', 'Assistant message has no content or tool calls');
  }
  return blocks;
}

function toolResultBlocks(
  message: CanonicalMessage,
  supportsVision: boolean,
): Array<Record<string, unknown>> {
  if (typeof message.toolCallId !== 'string' || message.toolCallId.length === 0) {
    throw providerError('invalid_request', 'Tool result messages require a tool call id');
  }
  const block: Record<string, unknown> = {
    type: 'tool_result',
    tool_use_id: message.toolCallId,
  };
  if (message.images && message.images.length > 0) {
    if (!supportsVision) {
      throw providerError('unsupported', `${LABEL} model does not support image input`);
    }
    const content: Array<Record<string, unknown>> = [];
    if (message.content.length > 0) content.push({ type: 'text', text: message.content });
    for (const image of message.images) {
      content.push(imageBlock(image.mimeType, image.dataBase64));
    }
    block.content = content;
  } else {
    block.content = message.content;
  }
  if (message.isError === true) block.is_error = true;
  return [block];
}

function userBlocks(
  message: CanonicalMessage,
  supportsVision: boolean,
): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [];
  if (message.content.length > 0) blocks.push({ type: 'text', text: message.content });
  if (message.images && message.images.length > 0) {
    if (!supportsVision) {
      throw providerError('unsupported', `${LABEL} model does not support image input`);
    }
    for (const image of message.images) {
      blocks.push(imageBlock(image.mimeType, image.dataBase64));
    }
  }
  if (blocks.length === 0) {
    throw providerError('invalid_request', 'User message has no content or images');
  }
  return blocks;
}

interface WireMessage {
  role: 'user' | 'assistant';
  content: Array<Record<string, unknown>>;
}

function systemMessageContent(message: CanonicalMessage): string | undefined {
  if (message.images && message.images.length > 0) {
    throw providerError('invalid_request', 'System messages cannot contain images');
  }
  return message.content.length > 0 ? message.content : undefined;
}

function appendWireBlocks(
  wire: WireMessage[],
  role: 'user' | 'assistant',
  blocks: Array<Record<string, unknown>>,
): void {
  const last = wire[wire.length - 1];
  if (last && last.role === role) {
    last.content.push(...blocks);
    return;
  }
  wire.push({ role, content: blocks });
}

function messageRoleAndBlocks(
  message: CanonicalMessage,
  supportsVision: boolean,
): { role: 'user' | 'assistant'; blocks: Array<Record<string, unknown>> } {
  if (message.role === 'tool') {
    return { role: 'user', blocks: toolResultBlocks(message, supportsVision) };
  }
  if (message.role === 'assistant') {
    return { role: 'assistant', blocks: assistantBlocks(message) };
  }
  return { role: 'user', blocks: userBlocks(message, supportsVision) };
}

function mapMessages(
  messages: readonly CanonicalMessage[],
  instruction: string | undefined,
  supportsVision: boolean,
): { system: string | undefined; wire: WireMessage[] } {
  const systemParts: string[] = [];
  const wire: WireMessage[] = [];
  for (const message of messages) {
    if (message.role === 'system') {
      const content = systemMessageContent(message);
      if (content !== undefined) systemParts.push(content);
      continue;
    }
    const { role, blocks } = messageRoleAndBlocks(message, supportsVision);
    appendWireBlocks(wire, role, blocks);
  }
  if (instruction) systemParts.push(instruction);
  if (wire.length === 0) {
    throw providerError('invalid_request', 'At least one user or assistant message is required');
  }
  const system = systemParts.length > 0 ? systemParts.join('\n\n') : undefined;
  return { system, wire };
}

function mapTools(tools: readonly ToolDefinition[]): Array<Record<string, unknown>> {
  return tools.map((tool) => {
    if (tool.name.trim().length === 0) {
      throw providerError('invalid_request', 'Tool definition is missing a name');
    }
    return {
      name: tool.name,
      description: tool.description,
      input_schema: tool.inputSchema,
    };
  });
}

interface AnthropicContentState {
  text: string;
  toolCalls: ToolCall[];
}

function appendNonStreamingBlock(rawBlock: unknown, state: AnthropicContentState): void {
  const block = requireObject(rawBlock, LABEL, 'content block');
  if (block.type === 'text') {
    if (typeof block.text !== 'string') throw protocolError(LABEL, 'text block is missing text');
    state.text = appendBoundedText(state.text, block.text);
    return;
  }
  if (block.type !== 'tool_use') return;
  if (typeof block.name !== 'string' || block.name.trim().length === 0) {
    throw protocolError(LABEL, 'tool_use block is missing a name');
  }
  if (state.toolCalls.length >= LLM_TOOL_CALLS_MAX_COUNT) {
    throw providerError('too_large', 'Provider returned too many tool calls');
  }
  state.toolCalls.push({
    id: requireToolCallId(block.id, state.toolCalls.length, LABEL),
    name: block.name,
    arguments: parseToolArgumentsValue(block.input, LABEL),
  });
}

function extractNonStreamingResponse(
  body: unknown,
  pricing: ModelPricing | undefined,
  responseSchema: JsonSchema | undefined,
): ProviderResponse {
  const root = requireObject(body, LABEL, 'response');
  if (!Array.isArray(root.content)) throw protocolError(LABEL, 'response has no content array');
  const state: AnthropicContentState = { text: '', toolCalls: [] };
  for (const rawBlock of root.content) appendNonStreamingBlock(rawBlock, state);
  const usageRecord =
    root.usage === undefined || root.usage === null
      ? undefined
      : requireObject(root.usage, LABEL, 'usage');
  const usage = buildUsage(
    usageRecord?.input_tokens,
    usageRecord?.output_tokens,
    usageRecord?.total_tokens,
    pricing,
    usageRecord?.cost,
  );
  const structured = parseStructuredOutput(state.text, responseSchema !== undefined);
  return {
    text: state.text,
    ...(structured !== undefined ? { structured } : {}),
    toolCalls: state.toolCalls,
    usage,
    finishReason: mapStopReason(root.stop_reason),
  };
}

function parseSseRecord(data: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data) as unknown;
  } catch {
    throw protocolError(LABEL, 'stream event is not valid JSON');
  }
  return requireObject(parsed, LABEL, 'stream event');
}

function streamErrorForType(type: string): LlmProviderError {
  const details = { provider: LABEL, errorType: type };
  switch (type) {
    case 'overloaded_error':
    case 'api_error':
      return providerError('llm_unavailable', `${LABEL} stream failed (${type})`, { details });
    case 'rate_limit_error':
      return providerError('llm_rate_limited', `${LABEL} stream rate limited (${type})`, {
        details,
      });
    case 'authentication_error':
    case 'permission_error':
      return providerError('llm_auth_failed', `${LABEL} stream rejected authentication (${type})`, {
        details,
      });
    case 'invalid_request_error':
    case 'request_too_large':
    case 'not_found_error':
      return providerError('invalid_request', `${LABEL} stream rejected the request (${type})`, {
        details,
      });
    default:
      return protocolError(LABEL, `stream reported an error (${type})`);
  }
}

interface AnthropicStreamState {
  text: string;
  reasoningEnabled: boolean;
  toolAccumulators: Map<number, ToolBlockAccumulator>;
  inputTokens: number | null;
  outputTokens: number | null;
  reportedCost: unknown;
  stopReason?: ProviderResponse['finishReason'];
  sawMessageStop: boolean;
  lastIndex: number;
}

function resolveAnthropicIndex(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  return fallback;
}

function applyAnthropicUsage(usage: unknown, state: AnthropicStreamState): void {
  if (!isRecord(usage)) return;
  if (typeof usage.input_tokens === 'number') state.inputTokens = usage.input_tokens;
  if (typeof usage.output_tokens === 'number') state.outputTokens = usage.output_tokens;
  if (usage.cost !== undefined) state.reportedCost = usage.cost;
}

function createToolBlockAccumulator(block: Record<string, unknown>): ToolBlockAccumulator {
  if (typeof block.name !== 'string' || block.name.trim().length === 0) {
    throw protocolError(LABEL, 'stream tool_use block is missing a name');
  }
  const accumulator: ToolBlockAccumulator = { arguments: '', name: block.name };
  if (typeof block.id === 'string') accumulator.id = block.id;
  if (block.input !== undefined && block.input !== null) {
    const input = parseToolArgumentsValue(block.input, LABEL);
    if (!isRecord(input) || Object.keys(input).length > 0) accumulator.initialInput = input;
  }
  return accumulator;
}

function handleAnthropicBlockStart(
  record: Record<string, unknown>,
  state: AnthropicStreamState,
  emit: (event: ProviderEvent) => void,
): void {
  const index = resolveAnthropicIndex(record.index, state.lastIndex);
  state.lastIndex = index;
  const block = requireObject(record.content_block, LABEL, 'content_block_start');
  if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
    state.text = appendBoundedText(state.text, block.text);
    emit({ type: 'output_delta', text: block.text });
    return;
  }
  if (block.type === 'thinking' && state.reasoningEnabled) {
    // Redacted thinking blocks and signature deltas stay hidden; only visible thinking streams.
    if (typeof block.thinking === 'string' && block.thinking.length > 0) {
      emit({ type: 'reasoning_delta', text: block.thinking });
    }
    return;
  }
  if (block.type === 'tool_use') {
    state.toolAccumulators.set(index, createToolBlockAccumulator(block));
  }
}

function appendInputJsonDelta(
  index: number,
  partialJson: unknown,
  state: AnthropicStreamState,
  emit: (event: ProviderEvent) => void,
): void {
  if (typeof partialJson !== 'string') {
    throw protocolError(LABEL, 'input_json_delta is missing partial_json');
  }
  const accumulator = state.toolAccumulators.get(index) ?? { arguments: '' };
  const next = accumulator.arguments + partialJson;
  if (next.length > MAX_PROVIDER_TOOL_ARGUMENT_CHARS) {
    throw providerError('too_large', 'Provider tool call arguments exceed the size limit');
  }
  accumulator.arguments = next;
  state.toolAccumulators.set(index, accumulator);
  emit({
    type: 'tool_call_delta',
    index,
    ...(accumulator.id !== undefined ? { id: accumulator.id } : {}),
    ...(accumulator.name !== undefined ? { name: accumulator.name } : {}),
    argumentsDelta: partialJson,
  });
}

function handleAnthropicBlockDelta(
  record: Record<string, unknown>,
  state: AnthropicStreamState,
  emit: (event: ProviderEvent) => void,
): void {
  const index = resolveAnthropicIndex(record.index, state.lastIndex);
  state.lastIndex = index;
  const delta = requireObject(record.delta, LABEL, 'content_block_delta.delta');
  if (delta.type === 'text_delta' && typeof delta.text === 'string') {
    if (delta.text.length > 0) {
      state.text = appendBoundedText(state.text, delta.text);
      emit({ type: 'output_delta', text: delta.text });
    }
    return;
  }
  if (delta.type === 'thinking_delta') {
    if (state.reasoningEnabled && typeof delta.thinking === 'string' && delta.thinking.length > 0) {
      emit({ type: 'reasoning_delta', text: delta.thinking });
    }
    return;
  }
  if (delta.type === 'input_json_delta') {
    appendInputJsonDelta(index, delta.partial_json, state, emit);
  }
}

function handleAnthropicMessageDelta(
  record: Record<string, unknown>,
  state: AnthropicStreamState,
): void {
  const delta = isRecord(record.delta) ? record.delta : undefined;
  if (delta && delta.stop_reason !== undefined && delta.stop_reason !== null) {
    state.stopReason = mapStopReason(delta.stop_reason);
  }
  applyAnthropicUsage(record.usage, state);
}

function applyAnthropicEvent(
  record: Record<string, unknown>,
  state: AnthropicStreamState,
  emit: (event: ProviderEvent) => void,
): void {
  const type = record.type;
  if (type === 'error') {
    const errorRecord = isRecord(record.error) ? record.error : undefined;
    const errorType =
      errorRecord && typeof errorRecord.type === 'string' ? errorRecord.type : 'unknown_error';
    throw streamErrorForType(errorType);
  }
  if (type === 'message_start') {
    const message = requireObject(record.message, LABEL, 'message_start.message');
    applyAnthropicUsage(message.usage, state);
    return;
  }
  if (type === 'content_block_start') {
    handleAnthropicBlockStart(record, state, emit);
    return;
  }
  if (type === 'content_block_delta') {
    handleAnthropicBlockDelta(record, state, emit);
    return;
  }
  if (type === 'message_delta') {
    handleAnthropicMessageDelta(record, state);
    return;
  }
  if (type === 'message_stop') state.sawMessageStop = true;
}

function buildAnthropicStreamToolCalls(state: AnthropicStreamState): ToolCall[] {
  const toolCalls: ToolCall[] = [];
  const sortedIndexes = [...state.toolAccumulators.keys()].sort((a, b) => a - b);
  for (const index of sortedIndexes) {
    const accumulator = state.toolAccumulators.get(index);
    if (!accumulator) continue;
    if (!accumulator.name || accumulator.name.trim().length === 0) {
      throw protocolError(LABEL, 'stream tool call is missing a name');
    }
    const argumentsValue =
      accumulator.arguments.trim().length > 0
        ? parseToolArgumentsValue(accumulator.arguments, LABEL)
        : (accumulator.initialInput ?? {});
    toolCalls.push({
      id: requireToolCallId(accumulator.id, index, LABEL),
      name: accumulator.name,
      arguments: argumentsValue,
    });
  }
  return toolCalls;
}

function resolveAnthropicFinishReason(
  stopReason: ProviderResponse['finishReason'] | undefined,
  hasToolCalls: boolean,
  textLength: number,
): ProviderResponse['finishReason'] {
  if (stopReason) return stopReason;
  if (hasToolCalls) return 'tool_calls';
  return textLength > 0 ? 'stop' : 'other';
}

async function consumeStream(
  response: FetchResponseLike,
  request: ProviderRequest,
  options: GenerateOptions | undefined,
  prepared: PreparedRequest,
): Promise<ProviderResponse> {
  const state: AnthropicStreamState = {
    text: '',
    reasoningEnabled: prepared.reasoningStream,
    toolAccumulators: new Map(),
    inputTokens: null,
    outputTokens: null,
    reportedCost: undefined,
    sawMessageStop: false,
    lastIndex: 0,
  };
  const emit = (event: ProviderEvent) => {
    options?.onEvent?.(event);
  };
  let sawEvent = false;
  for await (const data of iterateSseData(response)) {
    const record = parseSseRecord(data);
    sawEvent = true;
    applyAnthropicEvent(record, state, emit);
  }
  if (!sawEvent) throw protocolError(LABEL, 'stream contained no events');
  if (!state.sawMessageStop && state.stopReason === undefined) {
    throw protocolError(LABEL, 'stream ended unexpectedly');
  }
  const toolCalls = buildAnthropicStreamToolCalls(state);
  const usage = buildUsage(
    state.inputTokens,
    state.outputTokens,
    null,
    prepared.pricing,
    state.reportedCost,
  );
  emit({ type: 'usage', usage });
  const structured = parseStructuredOutput(state.text, request.responseSchema !== undefined);
  return {
    text: state.text,
    ...(structured !== undefined ? { structured } : {}),
    toolCalls,
    usage,
    finishReason: resolveAnthropicFinishReason(
      state.stopReason,
      toolCalls.length > 0,
      state.text.length,
    ),
  };
}

function validateAnthropicRequest(request: ProviderRequest): void {
  if (request.model.trim().length === 0) {
    throw providerError('invalid_request', 'Model id is required');
  }
  if (request.messages.length === 0) {
    throw providerError('invalid_request', 'At least one message is required');
  }
  if (
    request.maxOutputTokens !== undefined &&
    (!Number.isInteger(request.maxOutputTokens) || request.maxOutputTokens <= 0)
  ) {
    throw providerError('invalid_request', 'maxOutputTokens must be a positive integer');
  }
  if (request.temperature !== undefined && !Number.isFinite(request.temperature)) {
    throw providerError('invalid_request', 'temperature must be finite');
  }
}

function buildMessagesRequestBody(
  request: ProviderRequest,
  prepared: PreparedRequest,
  shouldStream: boolean,
  maxTokens: number,
): Record<string, unknown> {
  const tools = request.tools ?? [];
  const instruction = request.responseSchema ? jsonInstruction(request.responseSchema) : undefined;
  const { system, wire } = mapMessages(
    request.messages,
    instruction,
    prepared.defaults.supportsVision,
  );
  const body: Record<string, unknown> = {
    model: request.model,
    max_tokens: maxTokens,
    messages: wire,
    stream: shouldStream,
  };
  if (system !== undefined) body.system = system;
  if (request.temperature !== undefined) body.temperature = request.temperature;
  if (tools.length > 0) body.tools = mapTools(tools);
  return body;
}

async function readMessagesResponse(
  response: FetchResponseLike,
  request: ProviderRequest,
  options: GenerateOptions | undefined,
  prepared: PreparedRequest,
  shouldStream: boolean,
): Promise<ProviderResponse> {
  if (shouldStream && !isJsonContentType(response)) {
    return consumeStream(response, request, options, prepared);
  }
  const parsed = await readJsonBody(response, LABEL);
  return extractNonStreamingResponse(parsed, prepared.pricing, request.responseSchema);
}

async function executeMessagesRequest(
  deps: ProviderRuntimeDeps,
  config: ProviderConfig,
  prepared: PreparedRequest,
  request: ProviderRequest,
  options: GenerateOptions | undefined,
  body: Record<string, unknown>,
  shouldStream: boolean,
): Promise<ProviderResponse> {
  if (options?.signal?.aborted) {
    throw providerError('llm_cancelled', `${LABEL} request was cancelled`, {
      retryable: false,
      details: { provider: LABEL },
    });
  }
  const timed = createTimedSignal(options?.signal, readTimeoutSetting(config));
  try {
    const response = await deps.fetch(`${prepared.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: prepared.headers,
      body: JSON.stringify(body),
      signal: timed.signal,
    });
    if (response.status < 200 || response.status >= 300) {
      const retryAfter =
        response.status === 429
          ? parseRetryAfterMs(headerValue(response, 'retry-after'))
          : undefined;
      throw httpError(LABEL, response.status, retryAfter);
    }
    return await readMessagesResponse(response, request, options, prepared, shouldStream);
  } catch (error) {
    throw mapTransportError(error, {
      provider: LABEL,
      signal: options?.signal,
      timedOut: timed.timedOut(),
      secrets: prepared.secrets,
    });
  } finally {
    timed.dispose();
  }
}

function createClient(deps: ProviderRuntimeDeps, config: ProviderConfig): ProviderClient {
  return {
    async generate(request: ProviderRequest, options?: GenerateOptions): Promise<ProviderResponse> {
      validateAnthropicRequest(request);
      const prepared = await prepare(deps, config);
      const tools = request.tools ?? [];
      if (tools.length > 0 && !prepared.defaults.supportsTools) {
        throw providerError('unsupported', `${LABEL} provider is configured without tool calling`);
      }
      const shouldStream = request.stream === true && prepared.streaming;
      const maxTokens = request.maxOutputTokens ?? prepared.maxTokens;
      const body = buildMessagesRequestBody(request, prepared, shouldStream, maxTokens);
      return executeMessagesRequest(deps, config, prepared, request, options, body, shouldStream);
    },
  };
}

function positiveIntegerValue(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
  return undefined;
}

function parseCatalogItem(item: unknown, config: ProviderConfig): CatalogModel | undefined {
  if (!isRecord(item)) return undefined;
  if (typeof item.id !== 'string' || item.id.trim().length === 0) return undefined;
  const overrides: Partial<CatalogModel> = {};
  if (typeof item.display_name === 'string' && item.display_name.trim().length > 0) {
    overrides.label = item.display_name.trim();
  }
  const context =
    positiveIntegerValue(item.context_window) ?? positiveIntegerValue(item.max_input_tokens);
  if (context !== undefined) overrides.contextWindow = context;
  const maxTokens = positiveIntegerValue(item.max_tokens);
  if (maxTokens !== undefined) overrides.maxOutputTokens = maxTokens;
  return catalogModel(config, item.id, CAPABILITY_DEFAULTS, overrides);
}

function parseModelList(body: unknown, config: ProviderConfig): CatalogModel[] {
  const root = requireObject(body, LABEL, 'model list');
  if (!Array.isArray(root.data)) throw protocolError(LABEL, 'model list has no data array');
  const models: CatalogModel[] = [];
  for (const item of root.data) {
    const model = parseCatalogItem(item, config);
    if (model !== undefined) models.push(model);
  }
  return models;
}

export function createAnthropicAdapter(deps: ProviderRuntimeDeps): ProviderAdapter {
  return {
    type: ANTHROPIC_PROVIDER_TYPE,

    capabilities(config: ProviderConfig): ProviderCapabilities {
      const defaults = readModelCapabilityDefaults(config, CAPABILITY_DEFAULTS);
      const streaming = readStreamingSetting(config);
      return buildModelApiCapabilities({
        toolCalling: defaults.supportsTools,
        structuredOutput: defaults.supportsStructuredOutput,
        vision: defaults.supportsVision,
        streaming,
        reasoningStream: streaming && readReasoningStreamSetting(config, true),
        usageReporting: true,
        costReporting: readPricing(config) !== undefined,
        modelDiscovery: true,
      });
    },

    async status(config: ProviderConfig): Promise<ProviderStatusInfo> {
      if (!config.enabled) return { state: 'disabled' };
      let prepared: PreparedRequest;
      try {
        prepared = await prepare(deps, config);
      } catch (error) {
        if (error instanceof LlmProviderError && error.code === 'llm_auth_failed') {
          return { state: 'unauthenticated', diagnostic: error.envelope.message };
        }
        if (error instanceof LlmProviderError) {
          return { state: 'unreachable', diagnostic: error.envelope.message };
        }
        throw error;
      }
      const timed = createTimedSignal(
        undefined,
        readTimeoutSetting(config, DEFAULT_STATUS_TIMEOUT_MS),
      );
      try {
        const response = await deps.fetch(`${prepared.baseUrl}/v1/models?limit=1`, {
          method: 'GET',
          headers: prepared.headers,
          signal: timed.signal,
        });
        if (response.status === 401 || response.status === 403) {
          return { state: 'unauthenticated', diagnostic: `${LABEL} rejected authentication` };
        }
        if (response.status === 404 || response.status === 405) {
          return {
            state: 'ready',
            diagnostic: `${LABEL} endpoint is reachable but model discovery is unavailable`,
          };
        }
        if (response.status >= 200 && response.status < 300) return { state: 'ready' };
        return { state: 'unreachable', diagnostic: `${LABEL} returned HTTP ${response.status}` };
      } catch (error) {
        const mapped = mapTransportError(error, {
          provider: LABEL,
          timedOut: timed.timedOut(),
          secrets: prepared.secrets,
        });
        return { state: 'unreachable', diagnostic: mapped.envelope.message };
      } finally {
        timed.dispose();
      }
    },

    async listCatalog(config: ProviderConfig): Promise<ProviderCatalog> {
      const prepared = await prepare(deps, config);
      const timed = createTimedSignal(
        undefined,
        readTimeoutSetting(config, DEFAULT_STATUS_TIMEOUT_MS),
      );
      try {
        const response = await deps.fetch(`${prepared.baseUrl}/v1/models?limit=1000`, {
          method: 'GET',
          headers: prepared.headers,
          signal: timed.signal,
        });
        if (response.status === 404 || response.status === 405) {
          throw providerError('unsupported', `${LABEL} endpoint does not expose model discovery`, {
            details: { provider: LABEL },
          });
        }
        if (response.status < 200 || response.status >= 300) {
          throw httpError(LABEL, response.status);
        }
        const parsed = await readJsonBody(response, LABEL);
        return boundCatalog(parseModelList(parsed, config), catalogFetchTime(deps));
      } catch (error) {
        throw mapTransportError(error, {
          provider: LABEL,
          timedOut: timed.timedOut(),
          secrets: prepared.secrets,
        });
      } finally {
        timed.dispose();
      }
    },

    createClient(config: ProviderConfig): ProviderClient {
      return createClient(deps, config);
    },
  };
}
