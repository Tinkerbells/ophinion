// Ollama native API adapter for Ophinion's LLM gateway.
// Uses /api/tags for discovery and /api/chat for generation, with no required API key,
// optional tools, JSON-schema format output, images, NDJSON streaming and usage counts.

import {
  LLM_TASK_RESULT_MAX_LENGTH,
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
  isRecord,
  iterateNdjson,
  jsonInstruction,
  LlmProviderError,
  mapTransportError,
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

export const OLLAMA_PROVIDER_TYPE = 'ollama';
const LABEL = 'Ollama';
const SECRET_FIELD = 'apiKey';
const DEFAULT_BASE_URL = 'http://127.0.0.1:11434';
const CATALOG_CACHE_LIMIT = 256;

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
}

interface CatalogCacheEntry {
  settingsSignature: string;
  models: CatalogModel[];
}

async function prepare(
  deps: ProviderRuntimeDeps,
  config: ProviderConfig,
): Promise<PreparedRequest> {
  const baseUrl = resolveBaseUrl(config, { fallback: DEFAULT_BASE_URL });
  const headers = readHeadersSetting(config);
  setHeader(headers, 'Content-Type', 'application/json');
  setHeader(headers, 'Accept', 'application/json');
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
    // Native message.thinking chunks are displayable reasoning unless disabled in settings.
    reasoningStream: streaming && readReasoningStreamSetting(config, true),
  };
}

function settingsSignature(config: ProviderConfig): string {
  return JSON.stringify({
    enabled: config.enabled,
    settings: config.settings,
    tools: config.tools,
  });
}

function applyOllamaInstruction(
  messages: readonly CanonicalMessage[],
  instruction: string | undefined,
): readonly CanonicalMessage[] {
  if (!instruction) return messages;
  const firstSystemIndex = messages.findIndex((message) => message.role === 'system');
  if (firstSystemIndex === -1) {
    return [{ role: 'system', content: instruction }, ...messages];
  }
  return messages.map((message, index) => {
    if (index !== firstSystemIndex) return message;
    const content =
      message.content.length > 0 ? `${message.content}\n\n${instruction}` : instruction;
    return { ...message, content };
  });
}

function mapOllamaToolCalls(toolCalls: ToolCall[]): Array<Record<string, unknown>> {
  if (toolCalls.length > LLM_TOOL_CALLS_MAX_COUNT) {
    throw providerError('invalid_request', 'Too many assistant tool calls in one message');
  }
  return toolCalls.map((call) => {
    if (call.name.trim().length === 0) {
      throw providerError('invalid_request', 'Assistant tool call is missing a name');
    }
    if (!isRecord(call.arguments)) {
      throw providerError('invalid_request', 'Ollama tool call arguments must be an object');
    }
    return { function: { name: call.name, arguments: call.arguments } };
  });
}

function mapOllamaAssistant(message: CanonicalMessage): Record<string, unknown> {
  if (message.images && message.images.length > 0) {
    throw providerError('invalid_request', 'Images are only supported on user messages');
  }
  const wire: Record<string, unknown> = { role: 'assistant', content: message.content };
  if (message.toolCalls && message.toolCalls.length > 0) {
    wire.tool_calls = mapOllamaToolCalls(message.toolCalls);
  }
  return wire;
}

function mapOllamaTool(message: CanonicalMessage): Record<string, unknown> {
  if (message.images && message.images.length > 0) {
    throw providerError('invalid_request', 'Tool messages cannot contain images');
  }
  const wire: Record<string, unknown> = { role: 'tool', content: message.content };
  if (typeof message.name === 'string' && message.name.length > 0) {
    wire.tool_name = message.name;
  }
  return wire;
}

function mapOllamaUser(
  message: CanonicalMessage,
  supportsVision: boolean,
): Record<string, unknown> {
  const wire: Record<string, unknown> = { role: 'user', content: message.content };
  if (!message.images || message.images.length === 0) return wire;
  if (!supportsVision) {
    throw providerError('unsupported', `${LABEL} model does not support image input`);
  }
  wire.images = message.images.map((image) => {
    if (!/^image\/[a-z0-9.+-]+$/i.test(image.mimeType)) {
      throw providerError('invalid_request', 'Unsupported image media type');
    }
    return image.dataBase64;
  });
  return wire;
}

function mapOllamaMessage(
  message: CanonicalMessage,
  supportsVision: boolean,
): Record<string, unknown> {
  if (message.role === 'system') {
    if (message.images && message.images.length > 0) {
      throw providerError('invalid_request', 'System messages cannot contain images');
    }
    return { role: 'system', content: message.content };
  }
  if (message.role === 'tool') return mapOllamaTool(message);
  if (message.role === 'assistant') return mapOllamaAssistant(message);
  return mapOllamaUser(message, supportsVision);
}

function mapMessages(
  messages: readonly CanonicalMessage[],
  instruction: string | undefined,
  supportsVision: boolean,
): Array<Record<string, unknown>> {
  const effective = applyOllamaInstruction(messages, instruction);
  const prepared = effective.map((message) => mapOllamaMessage(message, supportsVision));
  if (prepared.length === 0) {
    throw providerError('invalid_request', 'At least one message is required');
  }
  return prepared;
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

function parseToolCalls(raw: unknown): ToolCall[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw protocolError(LABEL, 'tool_calls is not an array');
  if (raw.length > LLM_TOOL_CALLS_MAX_COUNT) {
    throw providerError('too_large', 'Provider returned too many tool calls');
  }
  const calls: ToolCall[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const entry = requireObject(raw[index], LABEL, 'tool call');
    const fn = requireObject(entry.function, LABEL, 'tool call function');
    if (typeof fn.name !== 'string' || fn.name.trim().length === 0) {
      throw protocolError(LABEL, 'tool call is missing a function name');
    }
    calls.push({
      id: requireToolCallId(entry.id, index, LABEL),
      name: fn.name,
      arguments: parseToolArgumentsValue(fn.arguments, LABEL),
    });
  }
  return calls;
}

function mapDoneReason(reason: unknown): ProviderResponse['finishReason'] {
  switch (reason) {
    case 'stop':
      return 'stop';
    case 'length':
      return 'length';
    case 'tool_calls':
      return 'tool_calls';
    default:
      return 'other';
  }
}

function extractResponse(
  body: unknown,
  pricing: ModelPricing | undefined,
  responseSchema: JsonSchema | undefined,
): ProviderResponse {
  const root = requireObject(body, LABEL, 'response');
  if (typeof root.error === 'string' && root.error.length > 0) {
    throw providerError('llm_unavailable', `${LABEL} returned an error`, {
      details: { provider: LABEL },
    });
  }
  const message = requireObject(root.message, LABEL, 'response message');
  if (message.content !== undefined && typeof message.content !== 'string') {
    throw protocolError(LABEL, 'message content is not a string');
  }
  const text = typeof message.content === 'string' ? message.content : '';
  if (text.length > LLM_TASK_RESULT_MAX_LENGTH) {
    throw providerError('too_large', 'Provider output exceeds the response size limit');
  }
  const toolCalls = parseToolCalls(message.tool_calls);
  const usage = buildUsage(
    root.prompt_eval_count,
    root.eval_count,
    root.total_tokens,
    pricing,
    root.cost,
  );
  const structured = parseStructuredOutput(text, responseSchema !== undefined);
  return {
    text,
    ...(structured !== undefined ? { structured } : {}),
    toolCalls,
    usage,
    finishReason: resolveOllamaFinishReason(toolCalls.length, root.done_reason, 'stop'),
  };
}

function resolveOllamaFinishReason(
  toolCallCount: number,
  doneReason: unknown,
  fallback: ProviderResponse['finishReason'],
): ProviderResponse['finishReason'] {
  if (toolCallCount > 0) return 'tool_calls';
  if (doneReason !== undefined && doneReason !== null) return mapDoneReason(doneReason);
  return fallback;
}

interface OllamaStreamState {
  text: string;
  reasoningEnabled: boolean;
  toolCalls: ToolCall[];
  usageInput: unknown;
  usageOutput: unknown;
  usageTotal: unknown;
  reportedCost: unknown;
  doneReason: unknown;
  sawDone: boolean;
}

function appendOllamaStreamReasoning(
  message: Record<string, unknown>,
  state: OllamaStreamState,
  emit: (event: ProviderEvent) => void,
): void {
  if (!state.reasoningEnabled || message.thinking === undefined || message.thinking === null) {
    return;
  }
  if (typeof message.thinking !== 'string') {
    throw protocolError(LABEL, 'stream message thinking is not a string');
  }
  if (message.thinking.length > 0) {
    emit({ type: 'reasoning_delta', text: message.thinking });
  }
}

function appendOllamaStreamMessage(
  message: Record<string, unknown>,
  state: OllamaStreamState,
  emit: (event: ProviderEvent) => void,
): void {
  appendOllamaStreamReasoning(message, state, emit);
  if (message.content !== undefined && message.content !== null) {
    if (typeof message.content !== 'string') {
      throw protocolError(LABEL, 'stream message content is not a string');
    }
    if (message.content.length > 0) {
      state.text = appendBoundedText(state.text, message.content);
      emit({ type: 'output_delta', text: message.content });
    }
  }
  if (message.tool_calls === undefined || message.tool_calls === null) return;
  for (const call of parseToolCalls(message.tool_calls)) {
    if (state.toolCalls.length >= LLM_TOOL_CALLS_MAX_COUNT) {
      throw providerError('too_large', 'Provider returned too many tool calls');
    }
    state.toolCalls.push(call);
    emit({ type: 'tool_call', call });
  }
}

function applyOllamaStreamDone(record: Record<string, unknown>, state: OllamaStreamState): void {
  if (record.done !== true) return;
  state.sawDone = true;
  if (record.done_reason !== undefined) state.doneReason = record.done_reason;
  if (record.prompt_eval_count !== undefined) state.usageInput = record.prompt_eval_count;
  if (record.eval_count !== undefined) state.usageOutput = record.eval_count;
  if (record.total_tokens !== undefined) state.usageTotal = record.total_tokens;
  if (record.cost !== undefined) state.reportedCost = record.cost;
}

function applyOllamaStreamChunk(
  record: Record<string, unknown>,
  state: OllamaStreamState,
  emit: (event: ProviderEvent) => void,
): void {
  if (typeof record.error === 'string' && record.error.length > 0) {
    throw providerError('llm_unavailable', `${LABEL} stream reported an error`, {
      details: { provider: LABEL },
    });
  }
  if (record.message !== undefined && record.message !== null) {
    const message = requireObject(record.message, LABEL, 'stream message');
    appendOllamaStreamMessage(message, state, emit);
  }
  applyOllamaStreamDone(record, state);
}

async function consumeStream(
  response: FetchResponseLike,
  request: ProviderRequest,
  options: GenerateOptions | undefined,
  prepared: PreparedRequest,
): Promise<ProviderResponse> {
  const state: OllamaStreamState = {
    text: '',
    reasoningEnabled: prepared.reasoningStream,
    toolCalls: [],
    usageInput: undefined,
    usageOutput: undefined,
    usageTotal: undefined,
    reportedCost: undefined,
    doneReason: undefined,
    sawDone: false,
  };
  const emit = (event: ProviderEvent) => {
    options?.onEvent?.(event);
  };
  let sawChunk = false;
  for await (const rawLine of iterateNdjson(response, LABEL)) {
    const record = requireObject(rawLine, LABEL, 'stream chunk');
    sawChunk = true;
    applyOllamaStreamChunk(record, state, emit);
  }
  if (!sawChunk) throw protocolError(LABEL, 'stream contained no response chunks');
  if (!state.sawDone) throw protocolError(LABEL, 'stream ended unexpectedly');
  const usage = buildUsage(
    state.usageInput,
    state.usageOutput,
    state.usageTotal,
    prepared.pricing,
    state.reportedCost,
  );
  emit({ type: 'usage', usage });
  const structured = parseStructuredOutput(state.text, request.responseSchema !== undefined);
  return {
    text: state.text,
    ...(structured !== undefined ? { structured } : {}),
    toolCalls: state.toolCalls,
    usage,
    finishReason: resolveOllamaFinishReason(state.toolCalls.length, state.doneReason, 'stop'),
  };
}

function validateOllamaRequest(request: ProviderRequest): void {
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

function buildOllamaChatBody(
  request: ProviderRequest,
  prepared: PreparedRequest,
  shouldStream: boolean,
): Record<string, unknown> {
  const tools = request.tools ?? [];
  const schema = request.responseSchema;
  const structuredNative = schema !== undefined && prepared.defaults.supportsStructuredOutput;
  const instruction =
    schema !== undefined && !structuredNative ? jsonInstruction(schema) : undefined;
  const body: Record<string, unknown> = {
    model: request.model,
    messages: mapMessages(request.messages, instruction, prepared.defaults.supportsVision),
    stream: shouldStream,
  };
  if (structuredNative) body.format = schema;
  if (tools.length > 0) body.tools = mapTools(tools);
  const wireOptions: Record<string, unknown> = {};
  if (request.maxOutputTokens !== undefined) wireOptions.num_predict = request.maxOutputTokens;
  if (request.temperature !== undefined) wireOptions.temperature = request.temperature;
  if (Object.keys(wireOptions).length > 0) body.options = wireOptions;
  return body;
}

async function readOllamaResponse(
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
  return extractResponse(parsed, prepared.pricing, request.responseSchema);
}

async function executeOllamaRequest(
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
    const response = await deps.fetch(`${prepared.baseUrl}/api/chat`, {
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
    return await readOllamaResponse(response, request, options, prepared, shouldStream);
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
      validateOllamaRequest(request);
      const prepared = await prepare(deps, config);
      const tools = request.tools ?? [];
      if (tools.length > 0 && !prepared.defaults.supportsTools) {
        throw providerError('unsupported', `${LABEL} provider is configured without tool calling`);
      }
      const shouldStream = request.stream === true && prepared.streaming;
      const body = buildOllamaChatBody(request, prepared, shouldStream);
      return executeOllamaRequest(deps, config, prepared, request, options, body, shouldStream);
    },
  };
}

function ollamaModelName(item: Record<string, unknown>): string | undefined {
  if (typeof item.name === 'string' && item.name.trim().length > 0) return item.name;
  if (typeof item.model === 'string' && item.model.trim().length > 0) return item.model;
  return undefined;
}

function ollamaModelOverrides(item: Record<string, unknown>, name: string): Partial<CatalogModel> {
  const overrides: Partial<CatalogModel> = { label: name };
  if (Array.isArray(item.capabilities)) {
    overrides.supportsTools = item.capabilities.includes('tools');
    overrides.supportsVision = item.capabilities.includes('vision');
  }
  if (isRecord(item.details)) {
    const length = item.details.context_length;
    if (typeof length === 'number' && Number.isInteger(length) && length > 0) {
      overrides.contextWindow = length;
    }
  }
  return overrides;
}

function parseOllamaCatalogItem(item: unknown, config: ProviderConfig): CatalogModel | undefined {
  if (!isRecord(item)) return undefined;
  const name = ollamaModelName(item);
  if (name === undefined) return undefined;
  return catalogModel(config, name, CAPABILITY_DEFAULTS, ollamaModelOverrides(item, name));
}

function parseModelList(body: unknown, config: ProviderConfig): CatalogModel[] {
  const root = requireObject(body, LABEL, 'tag list');
  if (!Array.isArray(root.models)) throw protocolError(LABEL, 'tag list has no models array');
  const models: CatalogModel[] = [];
  for (const item of root.models) {
    const model = parseOllamaCatalogItem(item, config);
    if (model !== undefined) models.push(model);
  }
  return models;
}

export function createOllamaAdapter(deps: ProviderRuntimeDeps): ProviderAdapter {
  const catalogCache = new Map<string, CatalogCacheEntry>();

  const rememberCatalog = (config: ProviderConfig, models: CatalogModel[]): void => {
    if (!catalogCache.has(config.id) && catalogCache.size >= CATALOG_CACHE_LIMIT) {
      const oldestKey = catalogCache.keys().next().value;
      if (oldestKey !== undefined) catalogCache.delete(oldestKey);
    }
    catalogCache.set(config.id, { settingsSignature: settingsSignature(config), models });
  };

  const cachedCatalog = (config: ProviderConfig): CatalogModel[] | undefined => {
    const entry = catalogCache.get(config.id);
    if (!entry) return undefined;
    if (entry.settingsSignature !== settingsSignature(config)) return undefined;
    return entry.models;
  };

  return {
    type: OLLAMA_PROVIDER_TYPE,

    capabilities(config: ProviderConfig): ProviderCapabilities {
      const defaults = readModelCapabilityDefaults(config, CAPABILITY_DEFAULTS);
      const cached = cachedCatalog(config);
      let toolCalling = defaults.supportsTools;
      let vision = defaults.supportsVision;
      let structuredOutput = defaults.supportsStructuredOutput;
      if (cached && cached.length > 0) {
        toolCalling = cached.some((model) => model.supportsTools);
        vision = cached.some((model) => model.supportsVision === true);
        structuredOutput = cached.some((model) => model.supportsStructuredOutput === true);
      }
      const streaming = readStreamingSetting(config);
      return buildModelApiCapabilities({
        toolCalling,
        structuredOutput,
        vision,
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
        const response = await deps.fetch(`${prepared.baseUrl}/api/tags`, {
          method: 'GET',
          headers: prepared.headers,
          signal: timed.signal,
        });
        if (response.status === 401 || response.status === 403) {
          return { state: 'unauthenticated', diagnostic: `${LABEL} rejected authentication` };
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
        const response = await deps.fetch(`${prepared.baseUrl}/api/tags`, {
          method: 'GET',
          headers: prepared.headers,
          signal: timed.signal,
        });
        if (response.status < 200 || response.status >= 300) {
          throw httpError(LABEL, response.status);
        }
        const parsed = await readJsonBody(response, LABEL);
        const models = parseModelList(parsed, config);
        const catalog = boundCatalog(models, catalogFetchTime(deps));
        rememberCatalog(config, catalog.models);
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
