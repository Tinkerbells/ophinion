import { describe, expect, it } from 'vitest';
import type { ProviderConfig, ProviderConfigValue } from '@ophinion/protocol/llm/descriptor';
import { createOpenAiCompatibleAdapter } from './openai-compatible.js';
import { createAnthropicAdapter } from './anthropic.js';
import { createOllamaAdapter } from './ollama.js';
import {
  buildModelApiCapabilities,
  buildUsage,
  httpError,
  iterateNdjson,
  iterateSseData,
  LlmProviderError,
  parseToolArgumentsValue,
  providerError,
  readResponseText,
  readReasoningStreamSetting,
  redactSecrets,
  sanitizeDiagnostic,
  type FetchInit,
  type FetchLike,
  type FetchResponseLike,
  type ProviderAdapter,
  type ProviderEvent,
  type ProviderRequest,
  type ProviderRuntimeDeps,
} from './types.js';

const SECRET = 'contract-secret-value';

interface AdapterSpec {
  name: string;
  type: string;
  makeAdapter(deps: ProviderRuntimeDeps): ProviderAdapter;
  baseUrl: string;
  catalogBody: unknown;
  chatBody(inputTokens: number, outputTokens: number): unknown;
  reasoningStream: boolean;
}

const SPECS: AdapterSpec[] = [
  {
    name: 'openai-compatible',
    type: 'openai-compatible',
    makeAdapter: createOpenAiCompatibleAdapter,
    baseUrl: 'https://openai.contract/v1',
    catalogBody: { data: [{ id: 'contract-model' }] },
    reasoningStream: false,
    chatBody: (input, output) => ({
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: '{"ok":true}' },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: input, completion_tokens: output, total_tokens: input + output },
    }),
  },
  {
    name: 'anthropic',
    type: 'anthropic',
    makeAdapter: createAnthropicAdapter,
    baseUrl: 'https://anthropic.contract',
    catalogBody: { data: [{ id: 'contract-model' }] },
    reasoningStream: true,
    chatBody: (input, output) => ({
      content: [{ type: 'text', text: '{"ok":true}' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: input, output_tokens: output },
    }),
  },
  {
    name: 'ollama',
    type: 'ollama',
    makeAdapter: createOllamaAdapter,
    baseUrl: 'https://ollama.contract',
    catalogBody: { models: [{ name: 'contract-model' }] },
    reasoningStream: true,
    chatBody: (input, output) => ({
      message: { role: 'assistant', content: '{"ok":true}' },
      done: true,
      done_reason: 'stop',
      prompt_eval_count: input,
      eval_count: output,
    }),
  },
];

function makeConfig(
  spec: AdapterSpec,
  settings: Record<string, ProviderConfigValue> = {},
  overrides: Partial<ProviderConfig> = {},
): ProviderConfig {
  return {
    id: `contract-${spec.type}`,
    type: spec.type,
    label: spec.name,
    enabled: true,
    settings: { baseUrl: spec.baseUrl, ...settings },
    tools: { enabled: false, disabledTools: [] },
    ...overrides,
  };
}

function makeDeps(fetch: FetchLike, secret = SECRET): ProviderRuntimeDeps {
  return {
    fetch,
    clock: { now: () => new Date('2026-04-05T06:07:08.000Z') },
    resolveSecret: (_config, field) => (field === 'apiKey' ? secret : undefined),
  };
}

function makeResponse(
  body: unknown,
  init: { status?: number; rawText?: string; contentType?: string } = {},
): FetchResponseLike {
  const text = init.rawText ?? (typeof body === 'string' ? body : JSON.stringify(body));
  const bytes = new TextEncoder().encode(text);
  return {
    status: init.status ?? 200,
    headers: {
      get: (name) =>
        name.toLowerCase() === 'content-type' ? (init.contentType ?? 'application/json') : null,
    },
    body: (async function* () {
      if (bytes.byteLength > 0) yield bytes;
    })(),
    async text() {
      return text;
    },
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

async function captureError(promise: Promise<unknown>): Promise<LlmProviderError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(LlmProviderError);
    return error as LlmProviderError;
  }
  throw new Error('expected a provider error');
}

function baseRequest(): ProviderRequest {
  return { model: 'contract-model', messages: [{ role: 'user', content: 'hello' }] };
}

describe.each(SPECS)('$name adapter contract', (spec) => {
  it('advertises capabilities and pricing consistently with its catalog', async () => {
    const { fetch } = recordingFetch([makeResponse(spec.catalogBody)]);
    const adapter = spec.makeAdapter(makeDeps(fetch));
    const config = makeConfig(spec);
    const capabilities = adapter.capabilities(config);
    expect(capabilities).toEqual({
      structuredOutput: true,
      streaming: true,
      ...(spec.reasoningStream ? { reasoningStream: true } : {}),
      vision: true,
      toolCalling: true,
      harnessTools: false,
      coreMcpTools: false,
      webTools: true,
      toolCategories: ['web', 'mcp', 'other'],
      permissionTiers: [],
      usageReporting: true,
      costReporting: false,
      modelDiscovery: true,
    });
    const catalog = await adapter.listCatalog(config);
    expect(catalog.models).toHaveLength(1);
    expect(catalog.models[0]?.supportsTools).toBe(true);
    expect(catalog.models[0]?.pricing).toBeUndefined();

    const { fetch: pricedFetch } = recordingFetch([makeResponse(spec.catalogBody)]);
    const pricedAdapter = spec.makeAdapter(makeDeps(pricedFetch));
    const pricedConfig = makeConfig(spec, { inputPerMillion: 1, outputPerMillion: 2 });
    expect(pricedAdapter.capabilities(pricedConfig).costReporting).toBe(true);
    const pricedCatalog = await pricedAdapter.listCatalog(pricedConfig);
    expect(pricedCatalog.models[0]?.pricing).toEqual({
      inputPerMillion: 1,
      outputPerMillion: 2,
    });

    const { fetch: disabledFetch } = recordingFetch([makeResponse(spec.catalogBody)]);
    const disabledAdapter = spec.makeAdapter(makeDeps(disabledFetch));
    const disabledConfig = makeConfig(spec, {
      supportsTools: false,
      supportsStructuredOutput: false,
      supportsVision: false,
      supportsStreaming: false,
    });
    const disabledCapabilities = disabledAdapter.capabilities(disabledConfig);
    expect(disabledCapabilities).toEqual({
      structuredOutput: false,
      streaming: false,
      vision: false,
      toolCalling: false,
      harnessTools: false,
      coreMcpTools: false,
      webTools: false,
      toolCategories: [],
      permissionTiers: [],
      usageReporting: true,
      costReporting: false,
      modelDiscovery: true,
    });
    const disabledCatalog = await disabledAdapter.listCatalog(disabledConfig);
    expect(disabledCatalog.models[0]?.supportsTools).toBe(false);
    expect(disabledCatalog.models[0]?.supportsVision).toBe(false);
    expect(disabledCatalog.models[0]?.supportsStructuredOutput).toBe(false);
  });

  it('reports usage and cost only when pricing or provider reporting exists', async () => {
    const { fetch } = recordingFetch([makeResponse(spec.chatBody(10, 5))]);
    const unpriced = spec.makeAdapter(makeDeps(fetch));
    const unpricedConfig = makeConfig(spec);
    const unpricedResponse = await unpriced.createClient(unpricedConfig).generate(baseRequest());
    expect(unpricedResponse.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      costUsd: null,
      costKnown: false,
    });

    const { fetch: pricedFetch } = recordingFetch([makeResponse(spec.chatBody(10, 5))]);
    const priced = spec.makeAdapter(makeDeps(pricedFetch));
    const pricedConfig = makeConfig(spec, { inputPerMillion: 1, outputPerMillion: 2 });
    const pricedResponse = await priced.createClient(pricedConfig).generate(baseRequest());
    expect(pricedResponse.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      costUsd: (10 / 1_000_000) * 1 + (5 / 1_000_000) * 2,
      costKnown: true,
    });
  });

  it('maps the shared error taxonomy without leaking secrets or raw bodies', async () => {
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
      const bodyText = `SECRET_BODY ${SECRET}`;
      const { fetch } = recordingFetch([makeResponse(bodyText, { status, rawText: bodyText })]);
      const adapter = spec.makeAdapter(makeDeps(fetch));
      const error = await captureError(
        adapter.createClient(makeConfig(spec)).generate(baseRequest()),
      );
      expect(error.code).toBe(code);
      expect(error.envelope.retryable).toBe(retryable);
      expect(error.envelope.message.length).toBeLessThanOrEqual(1024);
      const serialized = JSON.stringify(error.envelope);
      expect(serialized).not.toContain(SECRET);
      expect(serialized).not.toContain('SECRET_BODY');
    }

    const networkFetch: FetchLike = async () => {
      throw new Error(`connect failed for ${SECRET} ${'detail '.repeat(400)}`);
    };
    const networkAdapter = spec.makeAdapter(makeDeps(networkFetch));
    const networkError = await captureError(
      networkAdapter.createClient(makeConfig(spec)).generate(baseRequest()),
    );
    expect(networkError.code).toBe('llm_unavailable');
    expect(networkError.envelope.message.length).toBeLessThanOrEqual(1024);
    expect(JSON.stringify(networkError.envelope)).not.toContain(SECRET);
    expect(networkError.envelope.message).toContain('[redacted]');

    const statusAdapter = spec.makeAdapter(makeDeps(networkFetch));
    const status = await statusAdapter.status(makeConfig(spec));
    expect(status.state).toBe('unreachable');
    expect(status.diagnostic?.length ?? 0).toBeLessThanOrEqual(512);
    expect(status.diagnostic).toContain('[redacted]');
    expect(status.diagnostic).not.toContain(SECRET);
  });

  it('cancels pre-aborted requests before touching the network', async () => {
    const { calls, fetch } = recordingFetch([]);
    const adapter = spec.makeAdapter(makeDeps(fetch));
    const controller = new AbortController();
    controller.abort();
    const error = await captureError(
      adapter.createClient(makeConfig(spec)).generate(baseRequest(), {
        signal: controller.signal,
      }),
    );
    expect(error.code).toBe('llm_cancelled');
    expect(error.envelope.retryable).toBe(false);
    expect(calls).toHaveLength(0);
  });
});

describe('provider adapter helpers', () => {
  it('redacts secrets, credential shapes and control characters in bounded diagnostics', () => {
    const raw = `Bearer tok_12345 api_key=topsecret ${SECRET}\u0000\n${'x'.repeat(1000)}`;
    const redacted = redactSecrets(raw, [SECRET]);
    expect(redacted).not.toContain(SECRET);
    expect(redacted).not.toContain('tok_12345');
    expect(redacted).not.toContain('topsecret');
    const diagnostic = sanitizeDiagnostic(raw, [SECRET]);
    expect(diagnostic.length).toBeLessThanOrEqual(512);
    expect(diagnostic).not.toContain(SECRET);
    for (const char of diagnostic) {
      expect(char.charCodeAt(0) > 0x1f).toBe(true);
    }
  });

  it('maps HTTP statuses to stable error codes and bounds retry-after', () => {
    expect(httpError('P', 401).code).toBe('llm_auth_failed');
    expect(httpError('P', 403).code).toBe('llm_auth_failed');
    expect(httpError('P', 429, 5000).code).toBe('llm_rate_limited');
    expect(httpError('P', 429, 5000).envelope.details?.retryAfterMs).toBe(5000);
    expect(httpError('P', 429, 99_999_999).envelope.details?.retryAfterMs).toBe(3_600_000);
    expect(httpError('P', 408).code).toBe('llm_timeout');
    expect(httpError('P', 500).code).toBe('llm_unavailable');
    expect(httpError('P', 502).envelope.retryable).toBe(true);
    expect(httpError('P', 400).code).toBe('invalid_request');
    expect(httpError('P', 422).code).toBe('invalid_request');
  });

  it('builds usage with unknown, reported and priced costs', () => {
    expect(buildUsage(undefined, undefined, undefined, undefined)).toEqual({
      inputTokens: null,
      outputTokens: null,
      totalTokens: null,
      costUsd: null,
      costKnown: false,
    });
    expect(buildUsage(10, 5, undefined, undefined)).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      costUsd: null,
      costKnown: false,
    });
    expect(buildUsage(10, 5, 15, undefined, 0.25)).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      costUsd: 0.25,
      costKnown: true,
    });
    expect(buildUsage(10, null, undefined, { inputPerMillion: 1, outputPerMillion: 2 })).toEqual({
      inputTokens: 10,
      outputTokens: null,
      totalTokens: null,
      costUsd: null,
      costKnown: false,
    });
    expect(buildUsage(-1, 2.9, undefined, undefined)).toEqual({
      inputTokens: null,
      outputTokens: 2,
      totalTokens: null,
      costUsd: null,
      costKnown: false,
    });
  });

  it('parses tool arguments strictly and bounds invalid values', () => {
    expect(parseToolArgumentsValue('', 'Test')).toEqual({});
    expect(parseToolArgumentsValue('  ', 'Test')).toEqual({});
    expect(parseToolArgumentsValue('{"a":1}', 'Test')).toEqual({ a: 1 });
    expect(parseToolArgumentsValue({ a: 1 }, 'Test')).toEqual({ a: 1 });
    let caught: LlmProviderError | undefined;
    try {
      parseToolArgumentsValue('{broken', 'Test');
    } catch (error) {
      caught = error as LlmProviderError;
    }
    expect(caught?.code).toBe('provider_protocol_error');
    expect(caught?.envelope.message).not.toContain('{broken');
  });

  it('rejects malformed base URLs and unsafe headers before fetching', async () => {
    const invalidSettings: Array<Record<string, ProviderConfigValue>> = [
      { baseUrl: 'ftp://host.example' },
      { baseUrl: 'http://user:pass@host.example' },
      { baseUrl: 'http://host.example/?token=1' },
      { baseUrl: 'not a url' },
      { baseUrl: 'http://host.example', headers: 'not-json' },
      { baseUrl: 'http://host.example', headers: '{"X-Bad":"a\\r\\nb"}' },
      { baseUrl: 'http://host.example', headers: '{"Bad Header":"value"}' },
    ];
    for (const settings of invalidSettings) {
      const { calls, fetch } = recordingFetch([]);
      const adapter = createOpenAiCompatibleAdapter(makeDeps(fetch));
      const config = makeConfig(SPECS[0] as AdapterSpec, settings);
      const error = await captureError(adapter.listCatalog(config));
      expect(error.code).toBe('provider_config_invalid');
      expect(calls).toHaveLength(0);
    }

    const { calls, fetch } = recordingFetch([makeResponse({ data: [{ id: 'm1' }] })]);
    const adapter = createOpenAiCompatibleAdapter(makeDeps(fetch));
    await adapter.listCatalog(
      makeConfig(SPECS[0] as AdapterSpec, { headers: '{"X-Extra":"one"}' }),
    );
    expect(calls[0]?.init.headers['X-Extra']).toBe('one');
  });

  it('parses SSE data lines across chunks and ignores non-data fields', async () => {
    const raw =
      'event: message\r\ndata: line1\r\ndata: line2\r\n\r\n:comment\r\nevent: ping\r\ndata: tail';
    const chunks = [raw.slice(0, 11), raw.slice(11, 29), raw.slice(29)];
    const response: FetchResponseLike = {
      status: 200,
      headers: { get: () => 'text/event-stream' },
      body: (async function* () {
        const encoder = new TextEncoder();
        for (const chunk of chunks) yield encoder.encode(chunk);
      })(),
      async text() {
        return raw;
      },
    };
    const events: string[] = [];
    for await (const data of iterateSseData(response)) events.push(data);
    expect(events).toEqual(['line1\nline2', 'tail']);
  });

  it('rejects malformed NDJSON and oversized response bodies', async () => {
    const malformed: FetchResponseLike = {
      status: 200,
      headers: { get: () => 'application/x-ndjson' },
      body: (async function* () {
        yield new TextEncoder().encode('{"ok":1}\n{bad\n');
      })(),
      async text() {
        return '{"ok":1}\n{bad\n';
      },
    };
    const collectMalformed = async () => {
      for await (const record of iterateNdjson(malformed, 'Test')) {
        expect(record).toBeDefined();
      }
    };
    const malformedError = await captureError(collectMalformed());
    expect(malformedError.code).toBe('provider_protocol_error');

    const large: FetchResponseLike = {
      status: 200,
      headers: { get: () => 'application/json' },
      body: (async function* () {
        yield new Uint8Array(16);
      })(),
      async text() {
        return 'x'.repeat(16);
      },
    };
    const tooLarge = await captureError(readResponseText(large, 8));
    expect(tooLarge.code).toBe('too_large');
  });

  it('bounds envelope details and messages', () => {
    const error = providerError('llm_unavailable', 'm'.repeat(5000), {
      details: Object.fromEntries(
        Array.from({ length: 32 }, (_, index) => [`k${index}`, 'v'.repeat(400)]),
      ),
    });
    expect(error.envelope.message.length).toBeLessThanOrEqual(1024);
    expect(Object.keys(error.envelope.details ?? {}).length).toBeLessThanOrEqual(16);
    for (const value of Object.values(error.envelope.details ?? {})) {
      if (typeof value === 'string') expect(value.length).toBeLessThanOrEqual(256);
    }
  });
});

describe('provider reasoning stream contract', () => {
  it('keeps reasoning capability optional and honors the boolean setting override', () => {
    const base = {
      toolCalling: true,
      structuredOutput: true,
      vision: false,
      streaming: true,
      usageReporting: true,
      costReporting: false,
      modelDiscovery: true,
    };
    expect(buildModelApiCapabilities(base)).not.toHaveProperty('reasoningStream');
    expect(buildModelApiCapabilities({ ...base, reasoningStream: false })).not.toHaveProperty(
      'reasoningStream',
    );
    expect(buildModelApiCapabilities({ ...base, reasoningStream: true }).reasoningStream).toBe(
      true,
    );
    expect(
      buildModelApiCapabilities({ ...base, streaming: false, reasoningStream: true }),
    ).not.toHaveProperty('reasoningStream');

    const config: ProviderConfig = {
      id: 'reasoning-provider',
      type: 'test-provider',
      label: 'Reasoning Provider',
      enabled: true,
      settings: {},
      tools: { enabled: false, disabledTools: [] },
    };
    expect(readReasoningStreamSetting(config)).toBe(false);
    expect(
      readReasoningStreamSetting({
        ...config,
        settings: { supportsReasoningStream: true },
      }),
    ).toBe(true);
    expect(
      readReasoningStreamSetting({ ...config, settings: { supportsReasoningStream: false } }, true),
    ).toBe(false);

    const event: ProviderEvent = { type: 'reasoning_delta', text: 'thinking' };
    expect(event).toEqual({ type: 'reasoning_delta', text: 'thinking' });
  });
});
