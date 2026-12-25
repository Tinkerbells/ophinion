import { describe, expect, it } from 'vitest';
import type { ProviderConfig, ProviderConfigValue } from '@ophinion/protocol/llm/descriptor';
import {
  createOpenAiCompatibleAdapter,
  OPENAI_COMPATIBLE_PROVIDER_TYPE,
} from './openai-compatible.js';
import {
  LlmProviderError,
  type FetchInit,
  type FetchLike,
  type FetchResponseLike,
  type ProviderRequest,
  type ProviderRuntimeDeps,
} from './types.js';

const SECRET = 'sk-test-secret-value';

function makeConfig(
  settings: Record<string, ProviderConfigValue> = {},
  overrides: Partial<ProviderConfig> = {},
): ProviderConfig {
  return {
    id: 'cfg-openai',
    type: OPENAI_COMPATIBLE_PROVIDER_TYPE,
    label: 'Test OpenAI',
    enabled: true,
    settings: { baseUrl: 'http://provider.test/v1', ...settings },
    tools: { enabled: false, disabledTools: [] },
    ...overrides,
  };
}

function makeDeps(fetch: FetchLike, secret: string | undefined = SECRET): ProviderRuntimeDeps {
  return {
    fetch,
    clock: { now: () => new Date('2026-01-02T03:04:05.000Z') },
    resolveSecret: (_config, field) => (field === 'apiKey' ? secret : undefined),
  };
}

function makeResponse(
  body: unknown,
  init: {
    status?: number;
    contentType?: string;
    rawText?: string;
    headers?: Record<string, string>;
  } = {},
): FetchResponseLike {
  const text = init.rawText ?? (typeof body === 'string' ? body : JSON.stringify(body));
  const headers = new Map<string, string>(
    Object.entries({
      'content-type': init.contentType ?? 'application/json',
      ...(init.headers ?? {}),
    }),
  );
  const bytes = new TextEncoder().encode(text);
  return {
    status: init.status ?? 200,
    headers: { get: (name) => headers.get(name.toLowerCase()) ?? null },
    body: (async function* () {
      yield bytes;
    })(),
    async text() {
      return text;
    },
  };
}

function makeStreamResponse(
  chunks: string[],
  contentType = 'text/event-stream',
): FetchResponseLike {
  const headers = {
    get: (name: string) => (name.toLowerCase() === 'content-type' ? contentType : null),
  };
  return {
    status: 200,
    headers,
    body: (async function* () {
      const encoder = new TextEncoder();
      for (const chunk of chunks) yield encoder.encode(chunk);
    })(),
    async text() {
      return chunks.join('');
    },
  };
}

function chunkString(text: string, size: number): string[] {
  const chunks: string[] = [];
  for (let index = 0; index < text.length; index += size) {
    chunks.push(text.slice(index, index + size));
  }
  return chunks;
}

function sseData(...events: Array<unknown | '[DONE]'>): string {
  return events
    .map((event) =>
      event === '[DONE]' ? 'data: [DONE]\n\n' : `data: ${JSON.stringify(event)}\n\n`,
    )
    .join('');
}

async function captureError(promise: Promise<unknown>): Promise<LlmProviderError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(LlmProviderError);
    return error as LlmProviderError;
  }
  throw new Error('expected a provider error');
}

function baseRequest(overrides: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    model: 'gpt-test',
    messages: [{ role: 'user', content: 'hello' }],
    ...overrides,
  };
}

interface FetchCall {
  url: string;
  init: FetchInit;
}

function recordingFetch(responses: FetchResponseLike[]): {
  calls: FetchCall[];
  fetch: FetchLike;
} {
  const calls: FetchCall[] = [];
  const queue = [...responses];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, init });
      const next = queue.shift();
      if (!next) throw new Error('unexpected fetch call');
      return next;
    },
  };
}

describe('OpenAI-compatible adapter', () => {
  it('lists models with auth headers and injected clock', async () => {
    const { calls, fetch } = recordingFetch([
      makeResponse({
        data: [{ id: 'gpt-a', name: 'GPT A' }, { id: 'gpt-b' }, { id: '' }],
      }),
    ]);
    const adapter = createOpenAiCompatibleAdapter(makeDeps(fetch));
    const catalog = await adapter.listCatalog(makeConfig());
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('http://provider.test/v1/models');
    expect(calls[0]?.init.method).toBe('GET');
    expect(calls[0]?.init.headers.Authorization).toBe(`Bearer ${SECRET}`);
    expect(catalog.fetchedAt).toBe('2026-01-02T03:04:05.000Z');
    expect(catalog.models.map((model) => model.id)).toEqual(['gpt-a', 'gpt-b']);
    expect(catalog.models[0]?.label).toBe('GPT A');
    expect(catalog.models.every((model) => model.supportsTools)).toBe(true);
    expect(catalog.models[0]?.pricing).toBeUndefined();
  });

  it('maps status for ready, auth failure, missing discovery and unreachable endpoints', async () => {
    const ready = createOpenAiCompatibleAdapter(
      makeDeps(recordingFetch([makeResponse({ data: [] })]).fetch),
    );
    expect(await ready.status(makeConfig())).toEqual({ state: 'ready' });

    const unauth = createOpenAiCompatibleAdapter(
      makeDeps(recordingFetch([makeResponse({}, { status: 401 })]).fetch),
    );
    const unauthStatus = await unauth.status(makeConfig());
    expect(unauthStatus.state).toBe('unauthenticated');
    expect(JSON.stringify(unauthStatus)).not.toContain(SECRET);

    const noDiscovery = createOpenAiCompatibleAdapter(
      makeDeps(recordingFetch([makeResponse({}, { status: 404 })]).fetch),
    );
    const noDiscoveryStatus = await noDiscovery.status(makeConfig());
    expect(noDiscoveryStatus.state).toBe('ready');
    expect(noDiscoveryStatus.diagnostic).toContain('model discovery');

    const failing: FetchLike = async () => {
      throw new Error(`network failed for ${SECRET}`);
    };
    const unreachable = createOpenAiCompatibleAdapter(makeDeps(failing));
    const unreachableStatus = await unreachable.status(makeConfig());
    expect(unreachableStatus.state).toBe('unreachable');
    expect(unreachableStatus.diagnostic).not.toContain(SECRET);
    expect(unreachableStatus.diagnostic).toContain('[redacted]');

    const disabled = createOpenAiCompatibleAdapter(makeDeps(recordingFetch([]).fetch));
    expect(await disabled.status(makeConfig({}, { enabled: false }))).toEqual({
      state: 'disabled',
    });
  });

  it('rejects missing base URL as a config error before fetching', async () => {
    const { calls, fetch } = recordingFetch([]);
    const adapter = createOpenAiCompatibleAdapter(makeDeps(fetch));
    const error = await captureError(adapter.listCatalog(makeConfig({}, { settings: {} })));
    expect(error.code).toBe('provider_config_invalid');
    expect(calls).toHaveLength(0);
  });

  it('sends structured response_format and maps usage and pricing', async () => {
    const { calls, fetch } = recordingFetch([
      makeResponse({
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: '{"ok":true,"count":2}' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
    ]);
    const config = makeConfig({ inputPerMillion: 2, outputPerMillion: 4 });
    const adapter = createOpenAiCompatibleAdapter(makeDeps(fetch));
    expect(adapter.capabilities(config).costReporting).toBe(true);
    const schema = {
      type: 'object',
      properties: { ok: { type: 'boolean' }, count: { type: 'number' } },
      required: ['ok', 'count'],
    };
    const response = await adapter.createClient(config).generate(
      baseRequest({
        responseSchema: schema,
        maxOutputTokens: 256,
        temperature: 0.5,
        tools: [
          {
            name: 'web_search',
            description: 'Search the web',
            inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
            source: { kind: 'builtin-web' },
            group: 'web',
            category: 'web',
            requiredGrant: 'web',
          },
        ],
      }),
    );
    const body = JSON.parse(calls[0]?.init.body ?? '{}') as Record<string, unknown>;
    expect(body.response_format).toEqual({
      type: 'json_schema',
      json_schema: { name: 'response', strict: true, schema },
    });
    expect(body.max_tokens).toBe(256);
    expect(body.temperature).toBe(0.5);
    expect(Array.isArray(body.tools)).toBe(true);
    expect(calls[0]?.init.headers.Authorization).toBe(`Bearer ${SECRET}`);
    expect(response.text).toBe('{"ok":true,"count":2}');
    expect(response.structured).toEqual({ ok: true, count: 2 });
    expect(response.toolCalls).toEqual([]);
    expect(response.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      costUsd: (10 / 1_000_000) * 2 + (5 / 1_000_000) * 4,
      costKnown: true,
    });
    expect(response.finishReason).toBe('stop');
  });

  it('falls back to a JSON system instruction when structured output is unsupported', async () => {
    const { calls, fetch } = recordingFetch([
      makeResponse({
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: '{"answer":"yes"}' },
            finish_reason: 'stop',
          },
        ],
      }),
    ]);
    const config = makeConfig({ supportsStructuredOutput: false });
    const adapter = createOpenAiCompatibleAdapter(makeDeps(fetch));
    expect(adapter.capabilities(config).structuredOutput).toBe(false);
    const response = await adapter.createClient(config).generate(
      baseRequest({
        responseSchema: { type: 'object', properties: { answer: { type: 'string' } } },
      }),
    );
    const body = JSON.parse(calls[0]?.init.body ?? '{}') as {
      response_format?: unknown;
      messages: Array<{ role: string; content: unknown }>;
    };
    expect(body.response_format).toBeUndefined();
    expect(body.messages[0]?.role).toBe('system');
    expect(String(body.messages[0]?.content)).toContain('JSON Schema');
    expect(response.structured).toEqual({ answer: 'yes' });
  });

  it('maps tool definitions, assistant tool calls and tool results round-trip', async () => {
    const { calls, fetch } = recordingFetch([
      makeResponse({
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call_1',
                  type: 'function',
                  function: { name: 'web_search', arguments: '{"query":"cats"}' },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
        usage: { prompt_tokens: 4, completion_tokens: 2 },
      }),
      makeResponse({
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'done' },
            finish_reason: 'stop',
          },
        ],
      }),
    ]);
    const config = makeConfig();
    const adapter = createOpenAiCompatibleAdapter(makeDeps(fetch));
    const client = adapter.createClient(config);
    const tool = {
      name: 'web_search',
      description: 'Search the web',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
      source: { kind: 'builtin-web' as const },
      group: 'web' as const,
      category: 'web' as const,
      requiredGrant: 'web' as const,
    };
    const first = await client.generate(baseRequest({ tools: [tool] }));
    expect(first.finishReason).toBe('tool_calls');
    expect(first.toolCalls).toEqual([
      { id: 'call_1', name: 'web_search', arguments: { query: 'cats' } },
    ]);
    expect(first.usage).toEqual({
      inputTokens: 4,
      outputTokens: 2,
      totalTokens: 6,
      costUsd: null,
      costKnown: false,
    });
    const firstBody = JSON.parse(calls[0]?.init.body ?? '{}') as {
      tools: Array<Record<string, unknown>>;
    };
    expect(firstBody.tools[0]).toEqual({
      type: 'function',
      function: {
        name: 'web_search',
        description: 'Search the web',
        parameters: tool.inputSchema,
      },
    });

    const second = await client.generate(
      baseRequest({
        tools: [tool],
        messages: [
          { role: 'user', content: 'find cats' },
          {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'call_1', name: 'web_search', arguments: { query: 'cats' } }],
          },
          { role: 'tool', toolCallId: 'call_1', name: 'web_search', content: 'results' },
        ],
      }),
    );
    expect(second.text).toBe('done');
    const secondBody = JSON.parse(calls[1]?.init.body ?? '{}') as {
      messages: Array<Record<string, unknown>>;
    };
    expect(secondBody.messages[1]).toEqual({
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: 'call_1',
          type: 'function',
          function: { name: 'web_search', arguments: '{"query":"cats"}' },
        },
      ],
    });
    expect(secondBody.messages[2]).toEqual({
      role: 'tool',
      tool_call_id: 'call_1',
      content: 'results',
    });
  });

  it('never sends tool definitions when tool calling is disabled', async () => {
    const { calls, fetch } = recordingFetch([]);
    const adapter = createOpenAiCompatibleAdapter(makeDeps(fetch));
    const config = makeConfig({ supportsTools: false });
    expect(adapter.capabilities(config).toolCalling).toBe(false);
    expect(adapter.capabilities(config).webTools).toBe(false);
    const error = await captureError(
      adapter.createClient(config).generate(
        baseRequest({
          tools: [
            {
              name: 'web_search',
              description: 'Search',
              inputSchema: { type: 'object' },
              source: { kind: 'builtin-web' },
              group: 'web',
              category: 'web',
              requiredGrant: 'web',
            },
          ],
        }),
      ),
    );
    expect(error.code).toBe('unsupported');
    expect(calls).toHaveLength(0);
  });

  it('maps user images to data URLs and rejects unsupported vision', async () => {
    const { calls, fetch } = recordingFetch([
      makeResponse({
        choices: [
          { index: 0, message: { role: 'assistant', content: 'seen' }, finish_reason: 'stop' },
        ],
      }),
    ]);
    const adapter = createOpenAiCompatibleAdapter(makeDeps(fetch));
    await adapter.createClient(makeConfig()).generate(
      baseRequest({
        messages: [
          {
            role: 'user',
            content: 'describe',
            images: [{ mimeType: 'image/png', dataBase64: 'AAAA' }],
          },
        ],
      }),
    );
    const body = JSON.parse(calls[0]?.init.body ?? '{}') as {
      messages: Array<{ content: Array<Record<string, unknown>> }>;
    };
    expect(body.messages[0]?.content).toEqual([
      { type: 'text', text: 'describe' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    ]);

    const { calls: disabledCalls, fetch: disabledFetch } = recordingFetch([]);
    const disabledAdapter = createOpenAiCompatibleAdapter(makeDeps(disabledFetch));
    const error = await captureError(
      disabledAdapter.createClient(makeConfig({ supportsVision: false })).generate(
        baseRequest({
          messages: [
            {
              role: 'user',
              content: 'describe',
              images: [{ mimeType: 'image/png', dataBase64: 'AAAA' }],
            },
          ],
        }),
      ),
    );
    expect(error.code).toBe('unsupported');
    expect(disabledCalls).toHaveLength(0);
  });

  it('aggregates streaming text, tool calls and usage from SSE chunks', async () => {
    const stream = sseData(
      {
        choices: [{ index: 0, delta: { role: 'assistant', content: 'Hel' }, finish_reason: null }],
      },
      {
        choices: [{ index: 0, delta: { content: 'lo' }, finish_reason: null }],
      },
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_a',
                  type: 'function',
                  function: { name: 'web_search', arguments: '{"q":' },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      },
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: 0, function: { arguments: '"cats"}' } }],
            },
            finish_reason: null,
          },
        ],
      },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      { choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } },
      '[DONE]',
    );
    const { calls, fetch } = recordingFetch([makeStreamResponse(chunkString(stream, 41))]);
    const adapter = createOpenAiCompatibleAdapter(makeDeps(fetch));
    const events: Array<Record<string, unknown>> = [];
    const response = await adapter
      .createClient(makeConfig({ inputPerMillion: 1, outputPerMillion: 1 }))
      .generate(baseRequest({ stream: true }), {
        onEvent: (event) => events.push(event as unknown as Record<string, unknown>),
      });
    const body = JSON.parse(calls[0]?.init.body ?? '{}') as Record<string, unknown>;
    expect(body.stream).toBe(true);
    expect(body.stream_options).toEqual({ include_usage: true });
    expect(response.text).toBe('Hello');
    expect(response.toolCalls).toEqual([
      { id: 'call_a', name: 'web_search', arguments: { q: 'cats' } },
    ]);
    expect(response.finishReason).toBe('tool_calls');
    expect(response.usage).toEqual({
      inputTokens: 7,
      outputTokens: 3,
      totalTokens: 10,
      costUsd: (7 / 1_000_000) * 1 + (3 / 1_000_000) * 1,
      costKnown: true,
    });
    expect(events.filter((event) => event.type === 'output_delta')).toHaveLength(2);
    expect(events.some((event) => event.type === 'tool_call_delta')).toBe(true);
    expect(events.at(-1)?.type).toBe('usage');
  });

  it('streams opt-in reasoning fields separately from answer text', async () => {
    const stream = sseData(
      {
        choices: [
          {
            index: 0,
            delta: { role: 'assistant', reasoning_content: 'plan ' },
            finish_reason: null,
          },
        ],
      },
      {
        choices: [{ index: 0, delta: { reasoning: 'more' }, finish_reason: null }],
      },
      {
        choices: [{ index: 0, delta: { content: 'answer' }, finish_reason: 'stop' }],
      },
      { choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
      '[DONE]',
    );
    const chunks = chunkString(stream, 37);
    const { fetch } = recordingFetch([
      makeStreamResponse(chunks),
      makeStreamResponse(chunks),
      makeStreamResponse(chunks),
    ]);
    const adapter = createOpenAiCompatibleAdapter(makeDeps(fetch));
    const config = makeConfig({ supportsReasoningStream: true });
    expect(adapter.capabilities(config).reasoningStream).toBe(true);
    const events: Array<Record<string, unknown>> = [];
    const response = await adapter.createClient(config).generate(baseRequest({ stream: true }), {
      onEvent: (event) => events.push(event as unknown as Record<string, unknown>),
    });
    expect(response.text).toBe('answer');
    expect(
      events
        .filter((event) => event.type === 'reasoning_delta' || event.type === 'output_delta')
        .map((event) => [event.type, event.text]),
    ).toEqual([
      ['reasoning_delta', 'plan '],
      ['reasoning_delta', 'more'],
      ['output_delta', 'answer'],
    ]);
    expect(events.filter((event) => event.type === 'reasoning_delta')).toHaveLength(2);

    const defaultAdapter = createOpenAiCompatibleAdapter(makeDeps(fetch));
    expect(defaultAdapter.capabilities(makeConfig())).not.toHaveProperty('reasoningStream');
    const hiddenEvents: Array<Record<string, unknown>> = [];
    const hidden = await defaultAdapter
      .createClient(makeConfig())
      .generate(baseRequest({ stream: true }), {
        onEvent: (event) => hiddenEvents.push(event as unknown as Record<string, unknown>),
      });
    expect(hidden.text).toBe('answer');
    expect(hiddenEvents.some((event) => event.type === 'reasoning_delta')).toBe(false);

    const disabled = createOpenAiCompatibleAdapter(makeDeps(fetch));
    expect(disabled.capabilities(makeConfig({ supportsStreaming: false }))).not.toHaveProperty(
      'reasoningStream',
    );
  });

  it('preserves streaming structured output and tool calls with reasoning opt-in', async () => {
    const stream = sseData(
      {
        choices: [
          {
            index: 0,
            delta: { reasoning_content: 'check schema ' },
            finish_reason: null,
          },
        ],
      },
      {
        choices: [{ index: 0, delta: { content: '{"ok":true}' }, finish_reason: 'stop' }],
      },
      '[DONE]',
    );
    const { fetch } = recordingFetch([makeStreamResponse(chunkString(stream, 23))]);
    const adapter = createOpenAiCompatibleAdapter(makeDeps(fetch));
    const events: Array<Record<string, unknown>> = [];
    const response = await adapter
      .createClient(makeConfig({ supportsReasoningStream: true }))
      .generate(
        baseRequest({
          stream: true,
          responseSchema: {
            type: 'object',
            properties: { ok: { type: 'boolean' } },
            required: ['ok'],
          },
        }),
        { onEvent: (event) => events.push(event as unknown as Record<string, unknown>) },
      );
    expect(response.text).toBe('{"ok":true}');
    expect(response.structured).toEqual({ ok: true });
    expect(events.some((event) => event.type === 'reasoning_delta')).toBe(true);
    expect(events.some((event) => event.type === 'output_delta')).toBe(true);
  });

  it('ignores stream requests when streaming is disabled', async () => {
    const { calls, fetch } = recordingFetch([
      makeResponse({
        choices: [
          { index: 0, message: { role: 'assistant', content: 'sync' }, finish_reason: 'stop' },
        ],
      }),
    ]);
    const adapter = createOpenAiCompatibleAdapter(makeDeps(fetch));
    const response = await adapter
      .createClient(makeConfig({ supportsStreaming: false }))
      .generate(baseRequest({ stream: true }));
    const body = JSON.parse(calls[0]?.init.body ?? '{}') as { stream: boolean };
    expect(body.stream).toBe(false);
    expect(response.text).toBe('sync');
  });

  it('maps HTTP and network failures to the error taxonomy without leaking bodies or secrets', async () => {
    const cases: Array<[number, string, boolean]> = [
      [401, 'llm_auth_failed', false],
      [403, 'llm_auth_failed', false],
      [429, 'llm_rate_limited', true],
      [500, 'llm_unavailable', true],
      [503, 'llm_unavailable', true],
      [400, 'invalid_request', false],
    ];
    for (const [status, code, retryable] of cases) {
      const bodyText = `RAW_BODY_MARKER ${SECRET}`;
      const { fetch } = recordingFetch([
        makeResponse(bodyText, {
          status,
          rawText: bodyText,
          headers: status === 429 ? { 'retry-after': '2' } : {},
        }),
      ]);
      const adapter = createOpenAiCompatibleAdapter(makeDeps(fetch));
      const error = await captureError(adapter.createClient(makeConfig()).generate(baseRequest()));
      expect(error.code).toBe(code);
      expect(error.envelope.retryable).toBe(retryable);
      const serialized = JSON.stringify(error.envelope);
      expect(serialized).not.toContain(SECRET);
      expect(serialized).not.toContain('RAW_BODY_MARKER');
      if (status === 429) expect(error.envelope.details?.retryAfterMs).toBe(2000);
    }

    const networkFetch: FetchLike = async () => {
      throw new Error(`socket closed for ${SECRET}`);
    };
    const adapter = createOpenAiCompatibleAdapter(makeDeps(networkFetch));
    const networkError = await captureError(
      adapter.createClient(makeConfig()).generate(baseRequest()),
    );
    expect(networkError.code).toBe('llm_unavailable');
    expect(networkError.envelope.message).not.toContain(SECRET);
    expect(networkError.envelope.message).toContain('[redacted]');

    const { fetch: malformedFetch } = recordingFetch([
      makeResponse('', { rawText: `{"choices": [${SECRET}` }),
    ]);
    const malformed = createOpenAiCompatibleAdapter(makeDeps(malformedFetch));
    const parseError = await captureError(
      malformed.createClient(makeConfig()).generate(baseRequest()),
    );
    expect(parseError.code).toBe('provider_protocol_error');
    expect(JSON.stringify(parseError.envelope)).not.toContain(SECRET);
  });

  it('cancels pre-aborted requests and in-flight aborts', async () => {
    const { calls, fetch } = recordingFetch([]);
    const adapter = createOpenAiCompatibleAdapter(makeDeps(fetch));
    const controller = new AbortController();
    controller.abort();
    const preAborted = await captureError(
      adapter.createClient(makeConfig()).generate(baseRequest(), { signal: controller.signal }),
    );
    expect(preAborted.code).toBe('llm_cancelled');
    expect(preAborted.envelope.retryable).toBe(false);
    expect(calls).toHaveLength(0);

    let started: (() => void) | undefined;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const abortableFetch: FetchLike = (_url, init) => {
      started?.();
      if (init.signal?.aborted) {
        const error = new Error('aborted');
        error.name = 'AbortError';
        return Promise.reject(error);
      }
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        });
      });
    };
    const aborting = createOpenAiCompatibleAdapter(makeDeps(abortableFetch));
    const inflightController = new AbortController();
    const pending = aborting
      .createClient(makeConfig())
      .generate(baseRequest(), { signal: inflightController.signal });
    await startedPromise;
    inflightController.abort();
    const cancelled = await captureError(pending);
    expect(cancelled.code).toBe('llm_cancelled');
  });

  it('bounds oversized output and malformed streams', async () => {
    const huge = 'x'.repeat(1_000_001);
    const { fetch } = recordingFetch([
      makeResponse({
        choices: [
          { index: 0, message: { role: 'assistant', content: huge }, finish_reason: 'stop' },
        ],
      }),
    ]);
    const adapter = createOpenAiCompatibleAdapter(makeDeps(fetch));
    const tooLarge = await captureError(adapter.createClient(makeConfig()).generate(baseRequest()));
    expect(tooLarge.code).toBe('too_large');

    const { fetch: streamFetch } = recordingFetch([
      makeStreamResponse([sseData({ choices: [{ index: 0, delta: { content: 'hi' } }] })]),
    ]);
    const streamAdapter = createOpenAiCompatibleAdapter(makeDeps(streamFetch));
    const truncated = await captureError(
      streamAdapter.createClient(makeConfig()).generate(baseRequest({ stream: true })),
    );
    expect(truncated.code).toBe('provider_protocol_error');
  });

  it('reports catalog failures with taxonomy codes', async () => {
    const { fetch } = recordingFetch([makeResponse({}, { status: 500 })]);
    const adapter = createOpenAiCompatibleAdapter(makeDeps(fetch));
    const error = await captureError(adapter.listCatalog(makeConfig()));
    expect(error.code).toBe('llm_unavailable');

    const { fetch: notFoundFetch } = recordingFetch([makeResponse({}, { status: 404 })]);
    const notFound = createOpenAiCompatibleAdapter(makeDeps(notFoundFetch));
    const missing = await captureError(notFound.listCatalog(makeConfig()));
    expect(missing.code).toBe('unsupported');
  });
});
