import { describe, expect, it } from 'vitest';
import type { ProviderConfig, ProviderConfigValue } from '@ophinion/protocol/llm/descriptor';
import { createOllamaAdapter, OLLAMA_PROVIDER_TYPE } from './ollama.js';
import {
  LlmProviderError,
  type FetchInit,
  type FetchLike,
  type FetchResponseLike,
  type ProviderRequest,
  type ProviderRuntimeDeps,
} from './types.js';

function makeConfig(
  settings: Record<string, ProviderConfigValue> = {},
  overrides: Partial<ProviderConfig> = {},
): ProviderConfig {
  return {
    id: 'cfg-ollama',
    type: OLLAMA_PROVIDER_TYPE,
    label: 'Test Ollama',
    enabled: true,
    settings: { baseUrl: 'http://ollama.test', ...settings },
    tools: { enabled: false, disabledTools: [] },
    ...overrides,
  };
}

function makeDeps(fetch: FetchLike, secret?: string): ProviderRuntimeDeps {
  return {
    fetch,
    clock: { now: () => new Date('2026-03-04T05:06:07.000Z') },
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

function makeStreamResponse(chunks: string[]): FetchResponseLike {
  return {
    status: 200,
    headers: {
      get: (name) => (name.toLowerCase() === 'content-type' ? 'application/x-ndjson' : null),
    },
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

function ndjson(...records: unknown[]): string {
  return records.map((record) => `${JSON.stringify(record)}\n`).join('');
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
    model: 'llama3:latest',
    messages: [{ role: 'user', content: 'hello' }],
    ...overrides,
  };
}

function recordingFetch(responses: FetchResponseLike[]): {
  calls: Array<{ url: string; init: FetchInit }>;
  fetch: FetchLike;
} {
  const calls: Array<{ url: string; init: FetchInit }> = [];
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

describe('Ollama adapter', () => {
  it('uses the local default base URL and requires no API key', async () => {
    const { calls, fetch } = recordingFetch([
      makeResponse({
        models: [
          {
            name: 'llama3:latest',
            capabilities: ['completion', 'tools', 'vision'],
            details: { context_length: 8192 },
          },
          { name: 'embed:latest', capabilities: ['embedding'] },
        ],
      }),
      makeResponse({ models: [] }),
    ]);
    const adapter = createOllamaAdapter(makeDeps(fetch));
    const catalog = await adapter.listCatalog(makeConfig({}, { settings: {} }));
    expect(calls[0]?.url).toBe('http://127.0.0.1:11434/api/tags');
    expect(calls[0]?.init.headers.Authorization).toBeUndefined();
    expect(catalog.fetchedAt).toBe('2026-03-04T05:06:07.000Z');
    expect(catalog.models[0]).toEqual(
      expect.objectContaining({
        id: 'llama3:latest',
        label: 'llama3:latest',
        supportsTools: true,
        supportsVision: true,
        contextWindow: 8192,
      }),
    );
    expect(catalog.models[1]?.supportsTools).toBe(false);
    expect(catalog.models[1]?.supportsVision).toBe(false);
    expect(adapter.capabilities(makeConfig()).toolCalling).toBe(true);
    expect(adapter.capabilities(makeConfig()).vision).toBe(true);
    expect(await adapter.status(makeConfig())).toEqual({ state: 'ready' });
  });

  it('sends an Authorization header only when an optional key is configured', async () => {
    const { calls, fetch } = recordingFetch([
      makeResponse({ message: { role: 'assistant', content: 'ok' }, done: true }),
    ]);
    const adapter = createOllamaAdapter(makeDeps(fetch, 'ollama-key'));
    await adapter.createClient(makeConfig()).generate(baseRequest());
    expect(calls[0]?.init.headers.Authorization).toBe('Bearer ollama-key');
  });

  it('derives capabilities from discovered model capabilities', async () => {
    const { fetch } = recordingFetch([
      makeResponse({ models: [{ name: 'embed:latest', capabilities: ['embedding'] }] }),
    ]);
    const adapter = createOllamaAdapter(makeDeps(fetch));
    const config = makeConfig();
    await adapter.listCatalog(config);
    const capabilities = adapter.capabilities(config);
    expect(capabilities.toolCalling).toBe(false);
    expect(capabilities.vision).toBe(false);
    expect(capabilities.webTools).toBe(false);

    const { calls, fetch: disabledFetch } = recordingFetch([]);
    const disabledAdapter = createOllamaAdapter(makeDeps(disabledFetch));
    const disabledConfig = makeConfig({ supportsTools: false });
    const error = await captureError(
      disabledAdapter.createClient(disabledConfig).generate(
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

  it('maps status states for reachability, auth failures and disabled configs', async () => {
    const unauth = createOllamaAdapter(
      makeDeps(recordingFetch([makeResponse({}, { status: 401 })]).fetch, 'ollama-key'),
    );
    expect((await unauth.status(makeConfig())).state).toBe('unauthenticated');

    const failing = createOllamaAdapter(
      makeDeps(async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:11434');
      }),
    );
    const unreachable = await failing.status(makeConfig());
    expect(unreachable.state).toBe('unreachable');
    expect(unreachable.diagnostic).toContain('ECONNREFUSED');

    const serverError = createOllamaAdapter(
      makeDeps(recordingFetch([makeResponse({}, { status: 503 })]).fetch),
    );
    expect((await serverError.status(makeConfig())).state).toBe('unreachable');

    const disabled = createOllamaAdapter(makeDeps(recordingFetch([]).fetch));
    expect(await disabled.status(makeConfig({}, { enabled: false }))).toEqual({
      state: 'disabled',
    });
  });

  it('maps /api/chat messages, tools, images, format and usage', async () => {
    const { calls, fetch } = recordingFetch([
      makeResponse({
        message: {
          role: 'assistant',
          content: '{"ok":true}',
          tool_calls: [{ function: { name: 'web_search', arguments: { query: 'dogs' } } }],
        },
        done: true,
        done_reason: 'stop',
        prompt_eval_count: 12,
        eval_count: 4,
      }),
    ]);
    const config = makeConfig({ inputPerMillion: 1, outputPerMillion: 3 });
    const adapter = createOllamaAdapter(makeDeps(fetch));
    const schema = {
      type: 'object',
      properties: { ok: { type: 'boolean' } },
      required: ['ok'],
    };
    const response = await adapter.createClient(config).generate(
      baseRequest({
        model: 'llama3:latest',
        maxOutputTokens: 128,
        temperature: 0.2,
        responseSchema: schema,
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
        messages: [
          { role: 'system', content: 'be brief' },
          {
            role: 'user',
            content: 'describe',
            images: [{ mimeType: 'image/png', dataBase64: 'AAAA' }],
          },
          {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'call_1', name: 'web_search', arguments: { query: 'cats' } }],
          },
          {
            role: 'tool',
            toolCallId: 'call_1',
            name: 'web_search',
            content: 'results',
            isError: true,
          },
        ],
      }),
    );
    expect(calls[0]?.url).toBe('http://ollama.test/api/chat');
    const body = JSON.parse(calls[0]?.init.body ?? '{}') as {
      model: string;
      stream: boolean;
      format: unknown;
      options: Record<string, unknown>;
      tools: Array<Record<string, unknown>>;
      messages: Array<Record<string, unknown>>;
    };
    expect(body.model).toBe('llama3:latest');
    expect(body.stream).toBe(false);
    expect(body.format).toEqual(schema);
    expect(body.options).toEqual({ num_predict: 128, temperature: 0.2 });
    expect(body.tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'web_search',
          description: 'Search the web',
          parameters: { type: 'object', properties: { query: { type: 'string' } } },
        },
      },
    ]);
    expect(body.messages[0]).toEqual({ role: 'system', content: 'be brief' });
    expect(body.messages[1]).toEqual({
      role: 'user',
      content: 'describe',
      images: ['AAAA'],
    });
    expect(body.messages[2]).toEqual({
      role: 'assistant',
      content: '',
      tool_calls: [{ function: { name: 'web_search', arguments: { query: 'cats' } } }],
    });
    expect(body.messages[3]).toEqual({
      role: 'tool',
      content: 'results',
      tool_name: 'web_search',
    });
    expect(response.text).toBe('{"ok":true}');
    expect(response.structured).toEqual({ ok: true });
    expect(response.toolCalls).toEqual([
      { id: 'call_0', name: 'web_search', arguments: { query: 'dogs' } },
    ]);
    expect(response.finishReason).toBe('tool_calls');
    expect(response.usage).toEqual({
      inputTokens: 12,
      outputTokens: 4,
      totalTokens: 16,
      costUsd: (12 / 1_000_000) * 1 + (4 / 1_000_000) * 3,
      costKnown: true,
    });
  });

  it('falls back to a JSON system instruction when structured output is disabled', async () => {
    const { calls, fetch } = recordingFetch([
      makeResponse({
        message: { role: 'assistant', content: '{"answer":"yes"}' },
        done: true,
        prompt_eval_count: 2,
        eval_count: 1,
      }),
    ]);
    const adapter = createOllamaAdapter(makeDeps(fetch));
    const response = await adapter
      .createClient(makeConfig({ supportsStructuredOutput: false }))
      .generate(
        baseRequest({
          responseSchema: { type: 'object', properties: { answer: { type: 'string' } } },
        }),
      );
    const body = JSON.parse(calls[0]?.init.body ?? '{}') as {
      format?: unknown;
      messages: Array<{ role: string; content: string }>;
    };
    expect(body.format).toBeUndefined();
    expect(body.messages[0]?.role).toBe('system');
    expect(body.messages[0]?.content).toContain('JSON Schema');
    expect(response.structured).toEqual({ answer: 'yes' });
  });

  it('rejects images when vision is disabled', async () => {
    const { calls, fetch } = recordingFetch([]);
    const adapter = createOllamaAdapter(makeDeps(fetch));
    const error = await captureError(
      adapter.createClient(makeConfig({ supportsVision: false })).generate(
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
    expect(calls).toHaveLength(0);
  });

  it('aggregates NDJSON streaming text, tool calls and usage', async () => {
    const stream = ndjson(
      { message: { content: 'Hel' }, done: false },
      { message: { content: 'lo' }, done: false },
      {
        message: {
          tool_calls: [{ function: { name: 'web_search', arguments: { query: 'cats' } } }],
        },
        done: false,
      },
      { done: true, done_reason: 'stop', prompt_eval_count: 5, eval_count: 3 },
    );
    const { calls, fetch } = recordingFetch([makeStreamResponse(chunkString(stream, 29))]);
    const adapter = createOllamaAdapter(makeDeps(fetch));
    const events: Array<Record<string, unknown>> = [];
    const response = await adapter
      .createClient(makeConfig({ inputPerMillion: 2, outputPerMillion: 6 }))
      .generate(baseRequest({ stream: true }), {
        onEvent: (event) => events.push(event as unknown as Record<string, unknown>),
      });
    const body = JSON.parse(calls[0]?.init.body ?? '{}') as { stream: boolean };
    expect(body.stream).toBe(true);
    expect(response.text).toBe('Hello');
    expect(response.toolCalls).toEqual([
      { id: 'call_0', name: 'web_search', arguments: { query: 'cats' } },
    ]);
    expect(response.finishReason).toBe('tool_calls');
    expect(response.usage).toEqual({
      inputTokens: 5,
      outputTokens: 3,
      totalTokens: 8,
      costUsd: (5 / 1_000_000) * 2 + (3 / 1_000_000) * 6,
      costKnown: true,
    });
    expect(events.filter((event) => event.type === 'output_delta')).toHaveLength(2);
    expect(events.some((event) => event.type === 'tool_call')).toBe(true);
    expect(events.at(-1)?.type).toBe('usage');
  });

  it('streams thinking as displayable reasoning without changing answer text', async () => {
    const stream = ndjson(
      { message: { thinking: 'reason ' }, done: false },
      { message: { thinking: 'more' }, done: false },
      { message: { content: 'Hello' }, done: false },
      { done: true, done_reason: 'stop', prompt_eval_count: 4, eval_count: 2 },
    );
    const chunks = chunkString(stream, 33);
    const { fetch } = recordingFetch([
      makeStreamResponse(chunks),
      makeStreamResponse(chunks),
      makeStreamResponse(chunks),
    ]);
    const adapter = createOllamaAdapter(makeDeps(fetch));
    expect(adapter.capabilities(makeConfig()).reasoningStream).toBe(true);
    const events: Array<Record<string, unknown>> = [];
    const response = await adapter
      .createClient(makeConfig())
      .generate(baseRequest({ stream: true }), {
        onEvent: (event) => events.push(event as unknown as Record<string, unknown>),
      });
    expect(response.text).toBe('Hello');
    expect(
      events
        .filter((event) => event.type === 'reasoning_delta' || event.type === 'output_delta')
        .map((event) => [event.type, event.text]),
    ).toEqual([
      ['reasoning_delta', 'reason '],
      ['reasoning_delta', 'more'],
      ['output_delta', 'Hello'],
    ]);

    const disabledAdapter = createOllamaAdapter(makeDeps(fetch));
    const disabledConfig = makeConfig({ supportsReasoningStream: false });
    expect(disabledAdapter.capabilities(disabledConfig)).not.toHaveProperty('reasoningStream');
    const hiddenEvents: Array<Record<string, unknown>> = [];
    const hidden = await disabledAdapter
      .createClient(disabledConfig)
      .generate(baseRequest({ stream: true }), {
        onEvent: (event) => hiddenEvents.push(event as unknown as Record<string, unknown>),
      });
    expect(hidden.text).toBe('Hello');
    expect(hiddenEvents.some((event) => event.type === 'reasoning_delta')).toBe(false);

    expect(
      createOllamaAdapter(makeDeps(fetch)).capabilities(makeConfig({ supportsStreaming: false })),
    ).not.toHaveProperty('reasoningStream');
  });

  it('preserves streaming structured output with thinking deltas', async () => {
    const stream = ndjson(
      { message: { thinking: 'draft' }, done: false },
      { message: { content: '{"ok":true}' }, done: false },
      { done: true, done_reason: 'stop' },
    );
    const { fetch } = recordingFetch([makeStreamResponse([stream])]);
    const adapter = createOllamaAdapter(makeDeps(fetch));
    const response = await adapter.createClient(makeConfig()).generate(
      baseRequest({
        stream: true,
        responseSchema: {
          type: 'object',
          properties: { ok: { type: 'boolean' } },
          required: ['ok'],
        },
      }),
    );
    expect(response.structured).toEqual({ ok: true });
  });

  it('handles JSON fallback for stream requests and malformed streams', async () => {
    const { calls, fetch } = recordingFetch([
      makeResponse({ message: { role: 'assistant', content: 'sync' }, done: true }),
    ]);
    const adapter = createOllamaAdapter(makeDeps(fetch));
    const fallback = await adapter
      .createClient(makeConfig())
      .generate(baseRequest({ stream: true }));
    expect(fallback.text).toBe('sync');
    const body = JSON.parse(calls[0]?.init.body ?? '{}') as { stream: boolean };
    expect(body.stream).toBe(true);

    const errorStream = ndjson({ error: 'model crashed' });
    const { fetch: errorFetch } = recordingFetch([makeStreamResponse([errorStream])]);
    const errorAdapter = createOllamaAdapter(makeDeps(errorFetch));
    const streamError = await captureError(
      errorAdapter.createClient(makeConfig()).generate(baseRequest({ stream: true })),
    );
    expect(streamError.code).toBe('llm_unavailable');

    const truncated = ndjson({ message: { content: 'hi' }, done: false });
    const { fetch: truncatedFetch } = recordingFetch([makeStreamResponse([truncated])]);
    const truncatedAdapter = createOllamaAdapter(makeDeps(truncatedFetch));
    const protocol = await captureError(
      truncatedAdapter.createClient(makeConfig()).generate(baseRequest({ stream: true })),
    );
    expect(protocol.code).toBe('provider_protocol_error');

    const { fetch: malformedFetch } = recordingFetch([makeStreamResponse(['{"message":\n'])]);
    const malformed = createOllamaAdapter(makeDeps(malformedFetch));
    const malformedError = await captureError(
      malformed.createClient(makeConfig()).generate(baseRequest({ stream: true })),
    );
    expect(malformedError.code).toBe('provider_protocol_error');
  });

  it('maps HTTP and network failures including missing models without leaking bodies or secrets', async () => {
    const cases: Array<[number, string, boolean]> = [
      [401, 'llm_auth_failed', false],
      [403, 'llm_auth_failed', false],
      [429, 'llm_rate_limited', true],
      [500, 'llm_unavailable', true],
      [503, 'llm_unavailable', true],
      [400, 'invalid_request', false],
      [404, 'invalid_request', false],
    ];
    for (const [status, code, retryable] of cases) {
      const bodyText = `RAW_BODY_MARKER model 'missing' not found`;
      const { fetch } = recordingFetch([makeResponse(bodyText, { status, rawText: bodyText })]);
      const adapter = createOllamaAdapter(makeDeps(fetch, 'ollama-key'));
      const error = await captureError(
        adapter.createClient(makeConfig()).generate(baseRequest({ model: 'missing' })),
      );
      expect(error.code).toBe(code);
      expect(error.envelope.retryable).toBe(retryable);
      const serialized = JSON.stringify(error.envelope);
      expect(serialized).not.toContain('RAW_BODY_MARKER');
      expect(serialized).not.toContain('ollama-key');
    }

    const networkFetch: FetchLike = async () => {
      throw new Error('socket failed for ollama-key');
    };
    const adapter = createOllamaAdapter(makeDeps(networkFetch, 'ollama-key'));
    const networkError = await captureError(
      adapter.createClient(makeConfig()).generate(baseRequest()),
    );
    expect(networkError.code).toBe('llm_unavailable');
    expect(networkError.envelope.message).not.toContain('ollama-key');
    expect(networkError.envelope.message).toContain('[redacted]');
  });

  it('bounds oversized output and cancels pre-aborted and in-flight requests', async () => {
    const huge = 'x'.repeat(1_000_001);
    const { fetch } = recordingFetch([
      makeResponse({ message: { role: 'assistant', content: huge }, done: true }),
    ]);
    const adapter = createOllamaAdapter(makeDeps(fetch));
    const tooLarge = await captureError(adapter.createClient(makeConfig()).generate(baseRequest()));
    expect(tooLarge.code).toBe('too_large');

    const { calls, fetch: errorFetch } = recordingFetch([]);
    const cancelling = createOllamaAdapter(makeDeps(errorFetch));
    const controller = new AbortController();
    controller.abort();
    const preAborted = await captureError(
      cancelling.createClient(makeConfig()).generate(baseRequest(), { signal: controller.signal }),
    );
    expect(preAborted.code).toBe('llm_cancelled');
    expect(calls).toHaveLength(0);

    let signalStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    const abortableFetch: FetchLike = (_url, init) => {
      signalStarted();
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
    const aborting = createOllamaAdapter(makeDeps(abortableFetch));
    const inflight = new AbortController();
    const pending = aborting
      .createClient(makeConfig())
      .generate(baseRequest(), { signal: inflight.signal });
    await started;
    inflight.abort();
    const cancelled = await captureError(pending);
    expect(cancelled.code).toBe('llm_cancelled');
  });

  it('reports catalog malformed lists and failures', async () => {
    const { fetch } = recordingFetch([makeResponse({})]);
    const adapter = createOllamaAdapter(makeDeps(fetch));
    const malformed = await captureError(adapter.listCatalog(makeConfig()));
    expect(malformed.code).toBe('provider_protocol_error');

    const { fetch: failing } = recordingFetch([makeResponse({}, { status: 500 })]);
    const failingAdapter = createOllamaAdapter(makeDeps(failing));
    const error = await captureError(failingAdapter.listCatalog(makeConfig()));
    expect(error.code).toBe('llm_unavailable');
  });
});
