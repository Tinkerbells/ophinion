// OpenAI-compatible chat completions adapter for Ophinion's LLM gateway.
// Maps canonical messages, tools, structured output and streaming into the chat completions
// wire format. Never logs or returns API keys or raw provider response bodies.

import {
  LLM_TOOL_CALLS_MAX_COUNT,
  type CatalogModel,
  type JsonSchema,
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
  iterateSseData,
  isRecord,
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
  configError,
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

export const OPENAI_COMPATIBLE_PROVIDER_TYPE = 'openai-compatible';
const LABEL = 'OpenAI-compatible';
const SECRET_FIELD = 'apiKey';

const CAPABILITY_DEFAULTS: ModelCapabilityDefaults = {
  supportsTools: true,
  supportsStructuredOutput: true,
  supportsVision: true,
};

type StructuredOutputMode = 'json_schema' | 'json_object' | 'none';

interface PreparedRequest {
  headers: Record<string, string>;
  secrets: string[];
  baseUrl: string;
  pricing: ModelPricing | undefined;
  defaults: ModelCapabilityDefaults;
  streaming: boolean;
  reasoningStream: boolean;
  structuredMode: StructuredOutputMode;
}

interface ToolCallAccumulator {
  id?: string;
  name?: string;
  arguments: string;
}

function readStructuredOutputMode(config: ProviderConfig): StructuredOutputMode {
  const raw = readStringSetting(config, 'structuredOutputMode')?.trim();
  if (raw === undefined || raw === '') return 'json_schema';
  if (raw === 'json_schema' || raw === 'json_object' || raw === 'none') return raw;
  throw configError(
    'Provider setting "structuredOutputMode" must be one of json_schema, json_object, none',
  );
}

async function prepare(
  deps: ProviderRuntimeDeps,
  config: ProviderConfig,
): Promise<PreparedRequest> {
  const baseUrl = resolveBaseUrl(config);
  const headers = readHeadersSetting(config);
  setHeader(headers, 'Content-Type', 'application/json');
  const apiKey = await readSecret(deps, config, SECRET_FIELD);
  if (apiKey !== undefined) setHeader(headers, 'Authorization', `Bearer ${apiKey}`);
  const streaming = readStreamingSetting(config);
  return {
    headers,
    secrets: sanitizeSecrets([apiKey]),
    baseUrl,
    pricing: readPricing(config),
    defaults: readModelCapabilityDefaults(config, CAPABILITY_DEFAULTS),
    streaming,
    // Reasoning fields are provider-specific extensions, so displayable reasoning is opt-in.
    reasoningStream: streaming && readReasoningStreamSetting(config, false),
    structuredMode: readStructuredOutputMode(config),
  };
}

function mapFinishReason(reason: unknown): ProviderResponse['finishReason'] {
  switch (reason) {
    case 'stop':
    case 'end_turn':
      return 'stop';
    case 'tool_calls':
    case 'function_call':
      return 'tool_calls';
    case 'length':
    case 'max_tokens':
      return 'length';
    case 'content_filter':
      return 'content_filter';
    default:
      return 'other';
  }
}

function messageContentToText(content: unknown, providerLabel: string): string {
  if (content === undefined || content === null) return '';
  if (typeof content === 'string') return appendBoundedText('', content);
  if (Array.isArray(content)) {
    let text = '';
    for (const part of content) {
      if (typeof part === 'string') {
        text = appendBoundedText(text, part);
        continue;
      }
      if (!isRecord(part)) continue;
      if (part.type === 'text' && typeof part.text === 'string') {
        text = appendBoundedText(text, part.text);
      }
    }
    return text;
  }
  throw protocolError(providerLabel, 'message content has an unexpected type');
}

function wireToolMessage(message: CanonicalMessage): Record<string, unknown> {
  if (typeof message.toolCallId !== 'string' || message.toolCallId.length === 0) {
    throw providerError('invalid_request', 'Tool result messages require a tool call id');
  }
  return { role: 'tool', tool_call_id: message.toolCallId, content: message.content };
}

function wireImageMessage(
  message: CanonicalMessage,
  supportsVision: boolean,
): Record<string, unknown> {
  if (message.role !== 'user') {
    throw providerError('invalid_request', 'Images are only supported on user messages');
  }
  if (!supportsVision) {
    throw providerError('unsupported', `${LABEL} model does not support image input`);
  }
  const parts: Array<Record<string, unknown>> = [];
  if (message.content.length > 0) parts.push({ type: 'text', text: message.content });
  for (const image of message.images ?? []) {
    if (!/^image\/[a-z0-9.+-]+$/i.test(image.mimeType)) {
      throw providerError('invalid_request', 'Unsupported image media type');
    }
    parts.push({
      type: 'image_url',
      image_url: { url: `data:${image.mimeType};base64,${image.dataBase64}` },
    });
  }
  return { role: 'user', content: parts };
}

function wireAssistantToolMessage(
  message: CanonicalMessage,
  indexed: number,
): Record<string, unknown> {
  const calls = message.toolCalls ?? [];
  if (calls.length > LLM_TOOL_CALLS_MAX_COUNT) {
    throw providerError('invalid_request', 'Too many assistant tool calls in one message');
  }
  const toolCalls = calls.map((call, callIndex) => {
    if (call.name.trim().length === 0) {
      throw providerError('invalid_request', 'Assistant tool call is missing a name');
    }
    const id = call.id.trim().length > 0 ? call.id : `call_${indexed}_${callIndex}`;
    return {
      id,
      type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
    };
  });
  return {
    role: 'assistant',
    content: message.content.length > 0 ? message.content : null,
    tool_calls: toolCalls,
  };
}

function toWireMessage(
  message: CanonicalMessage,
  indexed: number,
  supportsVision: boolean,
): Record<string, unknown> {
  if (message.role === 'tool') return wireToolMessage(message);
  if (message.images && message.images.length > 0) {
    return wireImageMessage(message, supportsVision);
  }
  if (message.role === 'assistant' && message.toolCalls && message.toolCalls.length > 0) {
    return wireAssistantToolMessage(message, indexed);
  }
  return { role: message.role, content: message.content };
}

function withSystemInstruction(
  messages: CanonicalMessage[],
  instruction: string | undefined,
): CanonicalMessage[] {
  if (!instruction) return messages;
  const firstSystemIndex = messages.findIndex((message) => message.role === 'system');
  if (firstSystemIndex === -1) {
    return [{ role: 'system', content: instruction }, ...messages];
  }
  return messages.map((message, index) =>
    index === firstSystemIndex
      ? { ...message, content: `${message.content}\n\n${instruction}` }
      : message,
  );
}

function mapMessages(
  messages: CanonicalMessage[],
  instruction: string | undefined,
  supportsVision: boolean,
): Array<Record<string, unknown>> {
  return withSystemInstruction(messages, instruction).map((message, index) =>
    toWireMessage(message, index, supportsVision),
  );
}

function mapTools(tools: readonly ToolDefinition[]): Array<Record<string, unknown>> {
  return tools.map((tool) => {
    if (tool.name.trim().length === 0) {
      throw providerError('invalid_request', 'Tool definition is missing a name');
    }
    return {
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
      },
    };
  });
}

function buildResponseFormat(
  mode: StructuredOutputMode,
  schema: JsonSchema | undefined,
  supportsStructuredOutput: boolean,
): Record<string, unknown> | undefined {
  if (!schema || !supportsStructuredOutput) return undefined;
  if (mode === 'json_schema') {
    return {
      type: 'json_schema',
      json_schema: { name: 'response', strict: true, schema },
    };
  }
  if (mode === 'json_object') return { type: 'json_object' };
  return undefined;
}

function parseToolCalls(raw: unknown, providerLabel: string): ToolCall[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw protocolError(providerLabel, 'tool_calls is not an array');
  if (raw.length > LLM_TOOL_CALLS_MAX_COUNT) {
    throw providerError('too_large', 'Provider returned too many tool calls');
  }
  const calls: ToolCall[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const entry = requireObject(raw[index], providerLabel, 'tool call');
    const fn = requireObject(entry.function, providerLabel, 'tool call function');
    if (typeof fn.name !== 'string' || fn.name.trim().length === 0) {
      throw protocolError(providerLabel, 'tool call is missing a function name');
    }
    calls.push({
      id: requireToolCallId(entry.id, index, providerLabel),
      name: fn.name,
      arguments: parseToolArgumentsValue(fn.arguments, providerLabel),
    });
  }
  return calls;
}

function extractNonStreamingResponse(
  body: unknown,
  providerLabel: string,
  pricing: ModelPricing | undefined,
  responseSchema: JsonSchema | undefined,
): ProviderResponse {
  const root = requireObject(body, providerLabel, 'response');
  if (!Array.isArray(root.choices) || root.choices.length === 0) {
    throw protocolError(providerLabel, 'response has no choices');
  }
  const choice = requireObject(root.choices[0], providerLabel, 'choice');
  const message = requireObject(choice.message, providerLabel, 'choice message');
  const text = messageContentToText(message.content, providerLabel);
  const toolCalls = parseToolCalls(message.tool_calls, providerLabel);
  const usageRecord =
    root.usage === undefined || root.usage === null
      ? undefined
      : requireObject(root.usage, providerLabel, 'usage');
  const usage = buildUsage(
    usageRecord?.prompt_tokens,
    usageRecord?.completion_tokens,
    usageRecord?.total_tokens,
    pricing,
    usageRecord?.cost,
  );
  const structured = parseStructuredOutput(text, responseSchema !== undefined);
  return {
    text,
    ...(structured !== undefined ? { structured } : {}),
    toolCalls,
    usage,
    finishReason: mapFinishReason(choice.finish_reason),
  };
}

function mapStreamUsage(
  root: Record<string, unknown>,
  state: { usage?: Record<string, unknown>; reportedCost?: unknown },
  providerLabel: string,
): void {
  if (root.usage === undefined || root.usage === null) return;
  const usageRecord = requireObject(root.usage, providerLabel, 'usage');
  state.usage = usageRecord;
  if (usageRecord.cost !== undefined) state.reportedCost = usageRecord.cost;
}

function parseSseChunk(data: string, providerLabel: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data) as unknown;
  } catch {
    throw protocolError(providerLabel, 'stream event is not valid JSON');
  }
  return requireObject(parsed, providerLabel, 'stream event');
}

function parseStreamingDelta(
  record: Record<string, unknown>,
  providerLabel: string,
): Record<string, unknown> | undefined {
  if (record.choices === undefined || record.choices === null) return undefined;
  if (!Array.isArray(record.choices)) {
    throw protocolError(providerLabel, 'choices is not an array');
  }
  if (record.choices.length === 0) return undefined;
  return requireObject(record.choices[0], providerLabel, 'stream choice');
}

interface OpenAiStreamState {
  text: string;
  reasoningEnabled: boolean;
  toolAccumulators: Map<number, ToolCallAccumulator>;
  usageState: { usage?: Record<string, unknown>; reportedCost?: unknown };
  finishReason?: ProviderResponse['finishReason'];
  lastIndex: number;
  sawDone: boolean;
  sawChunk: boolean;
}

function resolveStreamIndex(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  return fallback;
}

function appendToolFunctionDelta(
  accumulator: ToolCallAccumulator,
  fn: Record<string, unknown>,
  providerLabel: string,
): { nameDelta?: string; argumentsDelta?: string } {
  let nameDelta: string | undefined;
  if (typeof fn.name === 'string' && fn.name.length > 0) {
    nameDelta = fn.name;
    accumulator.name = (accumulator.name ?? '') + fn.name;
  }
  if (fn.arguments === undefined || fn.arguments === null)
    return { ...(nameDelta ? { nameDelta } : {}) };
  if (typeof fn.arguments !== 'string') {
    throw protocolError(providerLabel, 'stream tool call arguments are not a string');
  }
  const next = accumulator.arguments + fn.arguments;
  if (next.length > MAX_PROVIDER_TOOL_ARGUMENT_CHARS) {
    throw providerError('too_large', 'Provider tool call arguments exceed the size limit');
  }
  accumulator.arguments = next;
  return {
    ...(nameDelta !== undefined ? { nameDelta } : {}),
    argumentsDelta: fn.arguments,
  };
}

function applyToolCallDelta(
  rawToolCall: unknown,
  state: OpenAiStreamState,
  providerLabel: string,
  emit: (event: ProviderEvent) => void,
): void {
  const record = requireObject(rawToolCall, providerLabel, 'stream tool call');
  const index = resolveStreamIndex(record.index, state.lastIndex);
  state.lastIndex = index;
  const accumulator = state.toolAccumulators.get(index) ?? { arguments: '' };
  if (typeof record.id === 'string' && record.id.trim().length > 0) {
    accumulator.id = record.id.trim();
  }
  const fn =
    record.function === undefined
      ? undefined
      : requireObject(record.function, providerLabel, 'stream tool function');
  const delta = fn ? appendToolFunctionDelta(accumulator, fn, providerLabel) : {};
  state.toolAccumulators.set(index, accumulator);
  emit({
    type: 'tool_call_delta',
    index,
    ...(typeof record.id === 'string' ? { id: record.id } : {}),
    ...(delta.nameDelta !== undefined ? { name: delta.nameDelta } : {}),
    ...(delta.argumentsDelta !== undefined ? { argumentsDelta: delta.argumentsDelta } : {}),
  });
}

function reasoningDeltaText(deltaRecord: Record<string, unknown>, providerLabel: string): string {
  for (const key of ['reasoning_content', 'reasoning'] as const) {
    const raw = deltaRecord[key];
    if (raw === undefined || raw === null) continue;
    const text = messageContentToText(raw, providerLabel);
    if (text.length > 0) return text;
  }
  return '';
}

function applyStreamChoice(
  choice: Record<string, unknown>,
  state: OpenAiStreamState,
  providerLabel: string,
  emit: (event: ProviderEvent) => void,
): void {
  if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
    state.finishReason = mapFinishReason(choice.finish_reason);
  }
  const delta = choice.delta;
  if (delta === undefined || delta === null) return;
  const deltaRecord = requireObject(delta, providerLabel, 'stream delta');
  if (state.reasoningEnabled) {
    const reasoning = reasoningDeltaText(deltaRecord, providerLabel);
    if (reasoning.length > 0) emit({ type: 'reasoning_delta', text: reasoning });
  }
  if (deltaRecord.content !== undefined && deltaRecord.content !== null) {
    const piece = messageContentToText(deltaRecord.content, providerLabel);
    if (piece.length > 0) {
      state.text = appendBoundedText(state.text, piece);
      emit({ type: 'output_delta', text: piece });
    }
  }
  if (deltaRecord.tool_calls === undefined || deltaRecord.tool_calls === null) return;
  if (!Array.isArray(deltaRecord.tool_calls)) {
    throw protocolError(providerLabel, 'stream tool_calls is not an array');
  }
  for (const rawToolCall of deltaRecord.tool_calls) {
    applyToolCallDelta(rawToolCall, state, providerLabel, emit);
  }
}

function buildStreamToolCalls(state: OpenAiStreamState, providerLabel: string): ToolCall[] {
  if (state.toolAccumulators.size > LLM_TOOL_CALLS_MAX_COUNT) {
    throw providerError('too_large', 'Provider returned too many tool calls');
  }
  const toolCalls: ToolCall[] = [];
  const sortedIndexes = [...state.toolAccumulators.keys()].sort((a, b) => a - b);
  for (const index of sortedIndexes) {
    const accumulator = state.toolAccumulators.get(index);
    if (!accumulator) continue;
    if (!accumulator.name || accumulator.name.trim().length === 0) {
      throw protocolError(providerLabel, 'stream tool call is missing a function name');
    }
    toolCalls.push({
      id: requireToolCallId(accumulator.id, index, providerLabel),
      name: accumulator.name,
      arguments: parseToolArgumentsValue(accumulator.arguments, providerLabel),
    });
  }
  return toolCalls;
}

function resolveOpenAiFinishReason(
  explicit: ProviderResponse['finishReason'] | undefined,
  hasToolCalls: boolean,
  textLength: number,
): ProviderResponse['finishReason'] {
  if (explicit) return explicit;
  if (hasToolCalls) return 'tool_calls';
  return textLength > 0 ? 'stop' : 'other';
}

async function consumeStream(
  response: FetchResponseLike,
  request: ProviderRequest,
  options: GenerateOptions | undefined,
  prepared: PreparedRequest,
  providerLabel: string,
): Promise<ProviderResponse> {
  const state: OpenAiStreamState = {
    text: '',
    reasoningEnabled: prepared.reasoningStream,
    toolAccumulators: new Map(),
    usageState: {},
    lastIndex: 0,
    sawDone: false,
    sawChunk: false,
  };
  const emit = (event: ProviderEvent) => {
    options?.onEvent?.(event);
  };
  for await (const data of iterateSseData(response)) {
    if (data.trim() === '[DONE]') {
      state.sawDone = true;
      break;
    }
    const record = parseSseChunk(data, providerLabel);
    state.sawChunk = true;
    mapStreamUsage(record, state.usageState, providerLabel);
    const choice = parseStreamingDelta(record, providerLabel);
    if (choice) applyStreamChoice(choice, state, providerLabel, emit);
  }
  if (!state.sawChunk) throw protocolError(providerLabel, 'stream contained no response chunks');
  if (state.finishReason === undefined && !state.sawDone) {
    throw protocolError(providerLabel, 'stream ended unexpectedly');
  }
  const toolCalls = buildStreamToolCalls(state, providerLabel);
  const usage = buildUsage(
    state.usageState.usage?.prompt_tokens,
    state.usageState.usage?.completion_tokens,
    state.usageState.usage?.total_tokens,
    prepared.pricing,
    state.usageState.reportedCost,
  );
  emit({ type: 'usage', usage });
  const structured = parseStructuredOutput(state.text, request.responseSchema !== undefined);
  return {
    text: state.text,
    ...(structured !== undefined ? { structured } : {}),
    toolCalls,
    usage,
    finishReason: resolveOpenAiFinishReason(
      state.finishReason,
      toolCalls.length > 0,
      state.text.length,
    ),
  };
}

function validateOpenAiRequest(request: ProviderRequest): void {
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

function buildChatRequestBody(
  request: ProviderRequest,
  prepared: PreparedRequest,
  shouldStream: boolean,
): Record<string, unknown> {
  const tools = request.tools ?? [];
  const schema = request.responseSchema;
  const responseFormat = buildResponseFormat(
    prepared.structuredMode,
    schema,
    prepared.defaults.supportsStructuredOutput,
  );
  const instruction = schema && !responseFormat ? jsonInstruction(schema) : undefined;
  const body: Record<string, unknown> = {
    model: request.model,
    messages: mapMessages(request.messages, instruction, prepared.defaults.supportsVision),
    stream: shouldStream,
  };
  if (request.maxOutputTokens !== undefined) body.max_tokens = request.maxOutputTokens;
  if (request.temperature !== undefined) body.temperature = request.temperature;
  if (tools.length > 0) body.tools = mapTools(tools);
  if (responseFormat !== undefined) body.response_format = responseFormat;
  if (shouldStream) body.stream_options = { include_usage: true };
  return body;
}

async function readChatResponse(
  response: FetchResponseLike,
  request: ProviderRequest,
  options: GenerateOptions | undefined,
  prepared: PreparedRequest,
  shouldStream: boolean,
): Promise<ProviderResponse> {
  if (shouldStream && !isJsonContentType(response)) {
    return consumeStream(response, request, options, prepared, LABEL);
  }
  const parsed = await readJsonBody(response, LABEL);
  return extractNonStreamingResponse(parsed, LABEL, prepared.pricing, request.responseSchema);
}

async function executeChatRequest(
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
    const response = await deps.fetch(`${prepared.baseUrl}/chat/completions`, {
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
    return await readChatResponse(response, request, options, prepared, shouldStream);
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
      validateOpenAiRequest(request);
      const prepared = await prepare(deps, config);
      const tools = request.tools ?? [];
      if (tools.length > 0 && !prepared.defaults.supportsTools) {
        throw providerError('unsupported', `${LABEL} provider is configured without tool calling`);
      }
      const shouldStream = request.stream === true && prepared.streaming;
      const body = buildChatRequestBody(request, prepared, shouldStream);
      return executeChatRequest(deps, config, prepared, request, options, body, shouldStream);
    },
  };
}

function parseModelList(body: unknown, config: ProviderConfig): CatalogModel[] {
  const root = requireObject(body, LABEL, 'model list');
  if (!Array.isArray(root.data)) throw protocolError(LABEL, 'model list has no data array');
  const models: CatalogModel[] = [];
  for (const item of root.data) {
    if (!isRecord(item)) continue;
    if (typeof item.id !== 'string' || item.id.trim().length === 0) continue;
    const overrides: Partial<CatalogModel> = {};
    if (typeof item.name === 'string' && item.name.trim().length > 0) {
      overrides.label = item.name.trim();
    }
    models.push(catalogModel(config, item.id, CAPABILITY_DEFAULTS, overrides));
  }
  return models;
}

export function createOpenAiCompatibleAdapter(deps: ProviderRuntimeDeps): ProviderAdapter {
  return {
    type: OPENAI_COMPATIBLE_PROVIDER_TYPE,

    capabilities(config: ProviderConfig): ProviderCapabilities {
      const defaults = readModelCapabilityDefaults(config, CAPABILITY_DEFAULTS);
      const streaming = readStreamingSetting(config);
      return buildModelApiCapabilities({
        toolCalling: defaults.supportsTools,
        structuredOutput: defaults.supportsStructuredOutput,
        vision: defaults.supportsVision,
        streaming,
        reasoningStream: streaming && readReasoningStreamSetting(config, false),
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
        if (error instanceof LlmProviderError) {
          return { state: 'unreachable', diagnostic: error.envelope.message.slice(0, 512) };
        }
        throw error;
      }
      const timed = createTimedSignal(
        undefined,
        readTimeoutSetting(config, DEFAULT_STATUS_TIMEOUT_MS),
      );
      try {
        const response = await deps.fetch(`${prepared.baseUrl}/models`, {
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
        if (response.status < 200 || response.status >= 300) {
          return {
            state: 'unreachable',
            diagnostic: `${LABEL} returned HTTP ${response.status}`,
          };
        }
        return { state: 'ready' };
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
        const response = await deps.fetch(`${prepared.baseUrl}/models`, {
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
        const catalog = boundCatalog(parseModelList(parsed, config), catalogFetchTime(deps));
        return catalog;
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
