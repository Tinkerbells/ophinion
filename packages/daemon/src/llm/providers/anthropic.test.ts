import { describe, expect, it } from 'vitest';
import type { ProviderConfig, ProviderConfigValue } from '@ophinion/protocol/llm/descriptor';
import { createAnthropicAdapter, ANTHROPIC_PROVIDER_TYPE } from './anthropic.js';
import {
  LlmProviderError,
  type FetchInit,
  type FetchLike,
  type FetchResponseLike,
  type ProviderRequest,
  type ProviderRuntimeDeps,
} from './types.js';

const SECRET = 'ant-test-secret-value';

function makeConfig(
  settings: Record<string, ProviderConfigValue> = {},
  overrides: Partial<ProviderConfig> = {},
): ProviderConfig {
  return {
    id: 'cfg-anthropic',
    type: ANTHROPIC_PROVIDER_TYPE,
    label: 'Test Anthropic',
    enabled: true,
    settings: { baseUrl: 'http://anthropic.test', ...settings },
    tools: { enabled: false, disabledTools: [] },
    ...overrides,
  };
}

function makeDeps(fetch: FetchLike, secret: string | undefined = SECRET): ProviderRuntimeDeps {
  return {
    fetch,
    clock: { now: () => new Date('2026-02-03T04:05:06.000Z') },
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
      get: (name) => (name.toLowerCase() === 'content-type' ? 'text/event-stream' : null),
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

function sseEvents(...events: Array<Record<string, unknown>>): string {
  return events
    .map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`)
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
    model: 'claude-test',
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

describe('Anthropic adapter', () => {
  it('requires an API key for status, catalog and generation', async () => {
    const { calls, fetch } = recordingFetch([]);
    const adapter = createAnthropicAdapter(makeDeps(fetch, ''));
    const status = await adapter.status(makeConfig());
    expect(status.state).toBe('unauthenticated');
    expect(JSON.stringify(status)).not.toContain(SECRET);
    const catalogError = await captureError(adapter.listCatalog(makeConfig()));
    expect(catalogError.code).toBe('llm_auth_failed');
    const generateError = await captureError(
      adapter.createClient(makeConfig()).generate(baseRequest()),
    );
    expect(generateError.code).toBe('llm_auth_failed');
    expect(calls).toHaveLength(0);
  });

  it('uses the default Anthropic base URL and sends version headers', async () => {
    const { calls, fetch } = recordingFetch([
      makeResponse({
        data: [
          {
            id: 'claude-a',
            display_name: 'Claude A',
            context_window: 200_000,
            max_tokens: 8192,
          },
        ],
      }),
    ]);
    const adapter = createAnthropicAdapter(makeDeps(fetch));
    const catalog = await adapter.listCatalog(makeConfig({}, { settings: {} }));
    expect(calls[0]?.url).toBe('https://api.anthropic.com/v1/models?limit=1000');
    expect(calls[0]?.init.headers['x-api-key']).toBe(SECRET);
    expect(calls[0]?.init.headers['anthropic-version']).toBe('2023-06-01');
    expect(catalog.fetchedAt).toBe('2026-02-03T04:05:06.000Z');
    expect(catalog.models).toEqual([
      expect.objectContaining({
        id: 'claude-a',
        label: 'Claude A',
        contextWindow: 200_000,
        maxOutputTokens: 8192,
        supportsTools: true,
      }),
    ]);
  });

  it('maps status states', async () => {
    const ready = createAnthropicAdapter(
      makeDeps(recordingFetch([makeResponse({ data: [] })]).fetch),
    );
    expect(await ready.status(makeConfig())).toEqual({ state: 'ready' });

    const unauth = createAnthropicAdapter(
      makeDeps(recordingFetch([makeResponse({}, { status: 401 })]).fetch),
    );
    expect((await unauth.status(makeConfig())).state).toBe('unauthenticated');

    const unreachableTest = createAnthropicAdapter(
      makeDeps(recordingFetch([makeResponse({}, { status: 503 })]).fetch),
    );
    expect((await unreachableTest.status(makeConfig())).state).toBe('unreachable');

    const networkTest = createAnthropicAdapter(
      makeDeps(async () => {
        throw new Error(`connect failed ${SECRET}`);
      }),
    );
    const networkStatus = await networkTest.status(makeConfig());
    expect(networkStatus.state).toBe('unreachable');
    expect(networkStatus.diagnostic).not.toContain(SECRET);

    const disabled = createAnthropicAdapter(makeDeps(recordingFetch([]).fetch));
    expect(await disabled.status(makeConfig({}, { enabled: false }))).toEqual({
      state: 'disabled',
    });
  });

  it('maps system, user, assistant tool_use blocks and tool_result round-trip', async () => {
    const { calls, fetch } = recordingFetch([
      makeResponse({
        content: [
          { type: 'text', text: 'result text' },
          { type: 'tool_use', id: 'toolu_2', name: 'web_search', input: { query: 'dogs' } },
        ],
        stop_reason: 'tool_use',
        usage: { input_tokens: 11, output_tokens: 7 },
      }),
    ]);
    const config = makeConfig({ inputPerMillion: 3, outputPerMillion: 15 });
    const adapter = createAnthropicAdapter(makeDeps(fetch));
    const response = await adapter.createClient(config).generate(
      baseRequest({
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
          { role: 'user', content: 'hello' },
          {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'toolu_1', name: 'web_search', arguments: { query: 'cats' } }],
          },
          {
            role: 'tool',
            toolCallId: 'toolu_1',
            name: 'web_search',
            content: 'tool output',
            isError: true,
          },
        ],
      }),
    );
    const body = JSON.parse(calls[0]?.init.body ?? '{}') as {
      system?: string;
      messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
      tools: Array<Record<string, unknown>>;
      max_tokens: number;
      stream: boolean;
    };
    expect(calls[0]?.url).toBe('http://anthropic.test/v1/messages');
    expect(calls[0]?.init.headers['x-api-key']).toBe(SECRET);
    expect(body.system).toBe('be brief');
    expect(body.max_tokens).toBe(4096);
    expect(body.stream).toBe(false);
    expect(body.tools).toEqual([
      {
        name: 'web_search',
        description: 'Search the web',
        input_schema: { type: 'object', properties: { query: { type: 'string' } } },
      },
    ]);
    expect(body.messages[0]).toEqual({
      role: 'user',
      content: [{ type: 'text', text: 'hello' }],
    });
    expect(body.messages[1]).toEqual({
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'toolu_1', name: 'web_search', input: { query: 'cats' } }],
    });
    expect(body.messages[2]).toEqual({
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'toolu_1',
          content: 'tool output',
          is_error: true,
        },
      ],
    });
    expect(response.text).toBe('result text');
    expect(response.toolCalls).toEqual([
      { id: 'toolu_2', name: 'web_search', arguments: { query: 'dogs' } },
    ]);
    expect(response.finishReason).toBe('tool_calls');
    expect(response.usage).toEqual({
      inputTokens: 11,
      outputTokens: 7,
      totalTokens: 18,
      costUsd: (11 / 1_000_000) * 3 + (7 / 1_000_000) * 15,
      costKnown: true,
    });
  });

  it('requests and parses structured JSON output via system instruction', async () => {
    const { calls, fetch } = recordingFetch([
      makeResponse({
        content: [{ type: 'text', text: '{"ok":true}' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 5, output_tokens: 2 },
      }),
    ]);
    const adapter = createAnthropicAdapter(makeDeps(fetch));
    const response = await adapter.createClient(makeConfig()).generate(
      baseRequest({
        responseSchema: {
          type: 'object',
          properties: { ok: { type: 'boolean' } },
          required: ['ok'],
        },
      }),
    );
    const body = JSON.parse(calls[0]?.init.body ?? '{}') as {
      system?: string;
      response_format?: unknown;
    };
    expect(body.response_format).toBeUndefined();
    expect(body.system).toContain('JSON Schema');
    expect(response.structured).toEqual({ ok: true });
    expect(response.finishReason).toBe('stop');
  });

  it('maps images and rejects unsupported or disabled vision input', async () => {
    const { calls, fetch } = recordingFetch([
      makeResponse({
        content: [{ type: 'text', text: 'seen' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    ]);
    const adapter = createAnthropicAdapter(makeDeps(fetch));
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
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
      },
    ]);

    const { calls: badMimeCalls, fetch: badMimeFetch } = recordingFetch([]);
    const badMime = createAnthropicAdapter(makeDeps(badMimeFetch));
    const mimeError = await captureError(
      badMime.createClient(makeConfig()).generate(
        baseRequest({
          messages: [
            {
              role: 'user',
              content: 'describe',
              images: [{ mimeType: 'image/bmp', dataBase64: 'AAAA' }],
            },
          ],
        }),
      ),
    );
    expect(mimeError.code).toBe('unsupported');
    expect(badMimeCalls).toHaveLength(0);

    const { calls: noVisionCalls, fetch: noVisionFetch } = recordingFetch([]);
    const noVision = createAnthropicAdapter(makeDeps(noVisionFetch));
    const visionError = await captureError(
      noVision.createClient(makeConfig({ supportsVision: false })).generate(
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
    expect(visionError.code).toBe('unsupported');
    expect(noVisionCalls).toHaveLength(0);
  });

  it('rejects tool definitions when tool calling is disabled', async () => {
    const { calls, fetch } = recordingFetch([]);
    const adapter = createAnthropicAdapter(makeDeps(fetch));
    const error = await captureError(
      adapter.createClient(makeConfig({ supportsTools: false })).generate(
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

  it('aggregates streaming text, tool input JSON deltas and usage', async () => {
    const stream = sseEvents(
      {
        type: 'message_start',
        message: { usage: { input_tokens: 9, output_tokens: 0 } },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'Hel' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'lo' },
      },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'tool_use', id: 'toolu_9', name: 'web_search', input: {} },
      },
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'input_json_delta', partial_json: '{"query":' },
      },
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'input_json_delta', partial_json: '"cats"}' },
      },
      { type: 'content_block_stop', index: 1 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'tool_use' },
        usage: { output_tokens: 6 },
      },
      { type: 'message_stop' },
    );
    const { calls, fetch } = recordingFetch([makeStreamResponse(chunkString(stream, 37))]);
    const adapter = createAnthropicAdapter(makeDeps(fetch));
    const events: Array<Record<string, unknown>> = [];
    const response = await adapter
      .createClient(makeConfig({ inputPerMillion: 2, outputPerMillion: 4 }))
      .generate(baseRequest({ stream: true }), {
        onEvent: (event) => events.push(event as unknown as Record<string, unknown>),
      });
    const body = JSON.parse(calls[0]?.init.body ?? '{}') as { stream: boolean };
    expect(body.stream).toBe(true);
    expect(response.text).toBe('Hello');
    expect(response.toolCalls).toEqual([
      { id: 'toolu_9', name: 'web_search', arguments: { query: 'cats' } },
    ]);
    expect(response.finishReason).toBe('tool_calls');
    expect(response.usage).toEqual({
      inputTokens: 9,
      outputTokens: 6,
      totalTokens: 15,
      costUsd: (9 / 1_000_000) * 2 + (6 / 1_000_000) * 4,
      costKnown: true,
    });
    expect(events.filter((event) => event.type === 'output_delta')).toHaveLength(2);
    expect(events.some((event) => event.type === 'tool_call_delta')).toBe(true);
    expect(events.at(-1)?.type).toBe('usage');
  });

  it('streams displayable thinking as reasoning and ignores signatures and redacted blocks', async () => {
    const stream = sseEvents(
      {
        type: 'message_start',
        message: { usage: { input_tokens: 4, output_tokens: 0 } },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'thinking', thinking: '' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'thinking_delta', thinking: 'weigh ' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'thinking_delta', thinking: 'options' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'signature_delta', signature: 'opaque-signature' },
      },
      {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'redacted_thinking', data: 'REDACTED_MARKER' },
      },
      {
        type: 'content_block_start',
        index: 2,
        content_block: { type: 'text', text: '' },
      },
      {
        type: 'content_block_delta',
        index: 2,
        delta: { type: 'text_delta', text: 'Answer' },
      },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } },
      { type: 'message_stop' },
    );
    const { fetch } = recordingFetch([makeStreamResponse(chunkString(stream, 31))]);
    const adapter = createAnthropicAdapter(makeDeps(fetch));
    const events: Array<Record<string, unknown>> = [];
    const response = await adapter
      .createClient(makeConfig())
      .generate(baseRequest({ stream: true }), {
        onEvent: (event) => events.push(event as unknown as Record<string, unknown>),
      });
    expect(response.text).toBe('Answer');
    expect(
      events
        .filter((event) => event.type === 'reasoning_delta' || event.type === 'output_delta')
        .map((event) => [event.type, event.text ?? event.delta]),
    ).toEqual([
      ['reasoning_delta', 'weigh '],
      ['reasoning_delta', 'options'],
      ['output_delta', 'Answer'],
    ]);
    expect(JSON.stringify(events)).not.toContain('REDACTED_MARKER');
    expect(JSON.stringify(events)).not.toContain('opaque-signature');
    expect(adapter.capabilities(makeConfig()).reasoningStream).toBe(true);

    const noStream = createAnthropicAdapter(makeDeps(fetch));
    const noStreamCaps = noStream.capabilities(makeConfig({ supportsStreaming: false }));
    expect(noStreamCaps.streaming).toBe(false);
    expect(noStreamCaps).not.toHaveProperty('reasoningStream');

    const disabledReasoning = createAnthropicAdapter(makeDeps(fetch));
    const disabledCaps = disabledReasoning.capabilities(
      makeConfig({ supportsReasoningStream: false }),
    );
    expect(disabledCaps.streaming).toBe(true);
    expect(disabledCaps).not.toHaveProperty('reasoningStream');
  });

  it('falls back to non-streaming JSON when a stream request returns JSON', async () => {
    const { calls, fetch } = recordingFetch([
      makeResponse({
        content: [{ type: 'text', text: 'json reply' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 2, output_tokens: 1 },
      }),
    ]);
    const adapter = createAnthropicAdapter(makeDeps(fetch));
    const events: unknown[] = [];
    const response = await adapter
      .createClient(makeConfig())
      .generate(baseRequest({ stream: true }), { onEvent: (event) => events.push(event) });
    const body = JSON.parse(calls[0]?.init.body ?? '{}') as { stream: boolean };
    expect(body.stream).toBe(true);
    expect(response.text).toBe('json reply');
    expect(events).toEqual([]);
  });

  it('streams structured JSON output with usage', async () => {
    const stream = sseEvents(
      { type: 'message_start', message: { usage: { input_tokens: 3, output_tokens: 0 } } },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: '{"ok":' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'true}' },
      },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
      { type: 'message_stop' },
    );
    const { fetch } = recordingFetch([makeStreamResponse(chunkString(stream, 29))]);
    const adapter = createAnthropicAdapter(makeDeps(fetch));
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
    expect(response.text).toBe('{"ok":true}');
    expect(response.structured).toEqual({ ok: true });
    expect(response.usage.inputTokens).toBe(3);
    expect(response.usage.outputTokens).toBe(2);
  });

  it('maps stream error events and truncated streams', async () => {
    const errorStream = sseEvents({
      type: 'error',
      error: { type: 'overloaded_error', message: `body ${SECRET}` },
    });
    const { fetch } = recordingFetch([makeStreamResponse(chunkString(errorStream, 23))]);
    const adapter = createAnthropicAdapter(makeDeps(fetch));
    const streamError = await captureError(
      adapter.createClient(makeConfig()).generate(baseRequest({ stream: true })),
    );
    expect(streamError.code).toBe('llm_unavailable');
    expect(JSON.stringify(streamError.envelope)).not.toContain(SECRET);

    const truncated = sseEvents({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: 'hi' },
    });
    const { fetch: truncatedFetch } = recordingFetch([
      makeStreamResponse(chunkString(truncated, 17)),
    ]);
    const truncatedAdapter = createAnthropicAdapter(makeDeps(truncatedFetch));
    const protocol = await captureError(
      truncatedAdapter.createClient(makeConfig()).generate(baseRequest({ stream: true })),
    );
    expect(protocol.code).toBe('provider_protocol_error');
  });

  it('maps HTTP and network failures without leaking bodies or secrets', async () => {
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
      const { fetch } = recordingFetch([makeResponse(bodyText, { status, rawText: bodyText })]);
      const adapter = createAnthropicAdapter(makeDeps(fetch));
      const error = await captureError(adapter.createClient(makeConfig()).generate(baseRequest()));
      expect(error.code).toBe(code);
      expect(error.envelope.retryable).toBe(retryable);
      const serialized = JSON.stringify(error.envelope);
      expect(serialized).not.toContain(SECRET);
      expect(serialized).not.toContain('RAW_BODY_MARKER');
    }

    const networkFetch: FetchLike = async () => {
      throw new Error(`socket failed ${SECRET}`);
    };
    const adapter = createAnthropicAdapter(makeDeps(networkFetch));
    const networkError = await captureError(
      adapter.createClient(makeConfig()).generate(baseRequest()),
    );
    expect(networkError.code).toBe('llm_unavailable');
    expect(networkError.envelope.message).not.toContain(SECRET);
    expect(networkError.envelope.message).toContain('[redacted]');
  });

  it('bounds oversized output and cancels pre-aborted and in-flight requests', async () => {
    const huge = 'x'.repeat(1_000_001);
    const { fetch } = recordingFetch([
      makeResponse({
        content: [{ type: 'text', text: huge }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    ]);
    const oversized = createAnthropicAdapter(makeDeps(fetch));
    const tooLarge = await captureError(
      oversized.createClient(makeConfig()).generate(baseRequest()),
    );
    expect(tooLarge.code).toBe('too_large');

    const { calls, fetch: errorFetch } = recordingFetch([]);
    const adapter = createAnthropicAdapter(makeDeps(errorFetch));
    const controller = new AbortController();
    controller.abort();
    const preAborted = await captureError(
      adapter.createClient(makeConfig()).generate(baseRequest(), { signal: controller.signal }),
    );
    expect(preAborted.code).toBe('llm_cancelled');
    expect(calls).toHaveLength(0);

    let signalStarted: () => void = () => {};
    const startedDeferred = new Promise<void>((resolve) => {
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
    const aborting = createAnthropicAdapter(makeDeps(abortableFetch));
    const inflight = new AbortController();
    const pending = aborting
      .createClient(makeConfig())
      .generate(baseRequest(), { signal: inflight.signal });
    await startedDeferred;
    inflight.abort();
    const cancelled = await captureError(pending);
    expect(cancelled.code).toBe('llm_cancelled');
  });

  it('reports catalog failures and disabled status', async () => {
    const { fetch } = recordingFetch([makeResponse({}, { status: 500 })]);
    const adapter = createAnthropicAdapter(makeDeps(fetch));
    const error = await captureError(adapter.listCatalog(makeConfig()));
    expect(error.code).toBe('llm_unavailable');

    const { fetch: notFoundFetch } = recordingFetch([makeResponse({}, { status: 404 })]);
    const missing = createAnthropicAdapter(makeDeps(notFoundFetch));
    const notFound = await captureError(missing.listCatalog(makeConfig()));
    expect(notFound.code).toBe('unsupported');

    const disabled = createAnthropicAdapter(makeDeps(recordingFetch([]).fetch));
    expect(await disabled.status(makeConfig({}, { enabled: false }))).toEqual({
      state: 'disabled',
    });
  });
});
