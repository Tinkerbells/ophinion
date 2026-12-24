/* eslint-disable sonarjs/no-hardcoded-ip, sonarjs/no-clear-text-protocols -- tests intentionally exercise internal addresses and http guards */
import { describe, expect, test } from 'vitest';
import type { WebConfigSnapshot } from '@ophinion/protocol/llm';
import {
  BuiltinWebTools,
  classifyBlockedAddress,
  type DnsAddress,
  type DnsResolver,
  type WebFetch,
} from './web-tools.js';

function webConfig(overrides: Partial<WebConfigSnapshot> = {}): WebConfigSnapshot {
  return {
    allowPrivateNetwork: false,
    search: null,
    secretPresent: false,
    ...overrides,
  };
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...init,
  });
}

function htmlResponse(html: string, init: ResponseInit = {}): Response {
  return new Response(html, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
    ...init,
  });
}

function publicResolver(address = '93.184.216.34'): DnsResolver {
  return async () => [{ address, family: 4 }];
}

function readJson(result: { content: string }): Record<string, unknown> {
  return JSON.parse(result.content) as Record<string, unknown>;
}

function manualTimers() {
  let nextId = 1;
  const pending = new Map<number, () => void>();
  return {
    timers: {
      setTimeout(handler: () => void): unknown {
        const id = nextId;
        nextId += 1;
        pending.set(id, handler);
        return id;
      },
      clearTimeout(handle: unknown): void {
        pending.delete(handle as number);
      },
    },
    fire(): void {
      const entries = [...pending.entries()];
      pending.clear();
      for (const [, handler] of entries) handler();
    },
  };
}

const PUBLIC_DNS: DnsAddress[] = [{ address: '93.184.216.34', family: 4 }];

describe('BuiltinWebTools tool catalogue', () => {
  test('web_read is always offered and web_search appears only with a backend', () => {
    const withoutSearch = new BuiltinWebTools({
      config: webConfig(),
      deps: { fetch: async () => htmlResponse('<p>ok</p>') },
    });
    expect(withoutSearch.listTools().map((tool) => tool.name)).toEqual(['web_read']);

    const withSearch = new BuiltinWebTools({
      config: webConfig({
        search: { endpoint: 'https://search.example/api' },
        secretPresent: true,
      }),
      deps: { fetch: async () => jsonResponse({ results: [] }) },
    });
    const definitions = withSearch.listTools();
    expect(definitions.map((tool) => tool.name)).toEqual(['web_search', 'web_read']);
    for (const definition of definitions) {
      expect(definition.source).toEqual({ kind: 'builtin-web' });
      expect(definition.group).toBe('web');
      expect(definition.category).toBe('web');
      expect(definition.requiredGrant).toBe('web');
    }
  });

  test('web_search without a configured backend returns a structured error', async () => {
    const tools = new BuiltinWebTools({
      config: webConfig(),
      deps: { fetch: async () => jsonResponse({ results: [] }) },
    });
    const result = await tools.execute({
      id: 'call-1',
      name: 'web_search',
      arguments: { query: 'test' },
    });
    expect(result.isError).toBe(true);
    expect(result.errorCode).toBe('tool_unavailable');
  });
});

describe('web_search', () => {
  test('GET search resolves the configured backend, sends the API-key header and returns bounded results', async () => {
    const requests: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetch: WebFetch = async (input, init) => {
      requests.push({ url: String(input), init });
      return jsonResponse({
        data: {
          web: {
            results: [
              {
                title: '  Result One  ',
                url: 'https://one.example/page',
                snippet: 'First snippet',
              },
              {
                name: 'Result Two',
                link: 'https://two.example/page',
                content: 'Second snippet',
              },
            ],
          },
        },
      });
    };
    const tools = new BuiltinWebTools({
      config: webConfig({
        search: {
          endpoint: 'https://search.example/query?format=json',
          method: 'GET',
          resultsPath: 'data.web.results',
          apiKeyHeader: 'X-Api-Key',
        },
        secretPresent: true,
      }),
      deps: {
        fetch,
        resolveDns: publicResolver(),
        secret: 'search-secret-value',
      },
    });
    const result = await tools.execute({
      id: 'search-1',
      name: 'web_search',
      arguments: { query: 'typescript', maxResults: 2 },
    });
    expect(result.isError).toBe(false);
    expect(result.callId).toBe('search-1');
    expect(result.truncated).toBeUndefined();
    expect(requests).toHaveLength(1);
    const request = requests[0];
    expect(request).toBeDefined();
    if (request === undefined) return;
    const url = new URL(request.url);
    expect(url.origin).toBe('https://search.example');
    expect(url.searchParams.get('q')).toBe('typescript');
    expect(url.searchParams.get('format')).toBe('json');
    expect(request.init?.method).toBe('GET');
    expect(request.init?.redirect).toBe('manual');
    expect(request.init?.credentials).toBe('omit');
    const headers = new Headers(request.init?.headers);
    expect(headers.get('x-api-key')).toBe('search-secret-value');
    expect(headers.get('authorization')).toBeNull();
    expect(headers.get('cookie')).toBeNull();
    const payload = readJson(result);
    expect(payload.query).toBe('typescript');
    expect(payload.results).toEqual([
      { title: 'Result One', url: 'https://one.example/page', snippet: 'First snippet' },
      { title: 'Result Two', url: 'https://two.example/page', snippet: 'Second snippet' },
    ]);
  });

  test('POST search sends JSON and omits the API key header when none is configured', async () => {
    const requests: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetch: WebFetch = async (input, init) => {
      requests.push({ url: String(input), init });
      return jsonResponse([
        { title: 'Root Array', url: 'https://array.example/', snippet: 'Snippet' },
      ]);
    };
    const tools = new BuiltinWebTools({
      config: webConfig({
        search: { endpoint: 'https://search.example/search', method: 'POST' },
      }),
      deps: {
        fetch,
        resolveDns: publicResolver(),
        secret: 'secret-that-must-not-be-forwarded',
      },
    });
    const result = await tools.execute({
      id: 'search-post',
      name: 'web_search',
      arguments: { query: 'post query' },
    });
    expect(result.isError).toBe(false);
    const request = requests[0];
    expect(request).toBeDefined();
    if (request === undefined) return;
    expect(request.init?.method).toBe('POST');
    expect(JSON.parse(String(request.init?.body))).toEqual({ query: 'post query' });
    const headers = new Headers(request.init?.headers);
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('authorization')).toBeNull();
    expect(headers.get('cookie')).toBeNull();
    expect(Array.from(headers.keys()).sort()).toEqual(['accept', 'content-type']);
    const payload = readJson(result);
    expect(payload.results).toEqual([
      { title: 'Root Array', url: 'https://array.example/', snippet: 'Snippet' },
    ]);
  });

  test('search rejects missing search secrets and oversized responses', async () => {
    let calls = 0;
    const missingSecretTools = new BuiltinWebTools({
      config: webConfig({
        search: { endpoint: 'https://search.example/api', apiKeyHeader: 'X-Api-Key' },
      }),
      deps: {
        fetch: async () => {
          calls += 1;
          return jsonResponse({ results: [] });
        },
        resolveDns: publicResolver(),
      },
    });
    const missing = await missingSecretTools.execute({
      id: 'missing-secret',
      name: 'web_search',
      arguments: { query: 'x' },
    });
    expect(missing.isError).toBe(true);
    expect(missing.errorCode).toBe('tool_unavailable');
    expect(calls).toBe(0);

    const oversizedTools = new BuiltinWebTools({
      config: webConfig({
        search: { endpoint: 'https://search.example/api' },
      }),
      deps: {
        fetch: async () =>
          jsonResponse({
            results: [{ title: 'Big', url: 'https://big.example/', snippet: 'x'.repeat(2048) }],
          }),
        resolveDns: publicResolver(),
      },
      limits: { maxResponseBytes: 64, maxResultBytes: 64 },
    });
    const oversized = await oversizedTools.execute({
      id: 'oversized-search',
      name: 'web_search',
      arguments: { query: 'x' },
    });
    expect(oversized.isError).toBe(true);
    expect(oversized.errorCode).toBe('too_large');
  });

  test('search against a local endpoint requires explicit allowPrivateNetwork consent', async () => {
    let calls = 0;
    const blockedFetch: WebFetch = async () => {
      calls += 1;
      return jsonResponse({ results: [] });
    };
    const blocked = new BuiltinWebTools({
      config: webConfig({ search: { endpoint: 'http://127.0.0.1:8888/search' } }),
      deps: { fetch: blockedFetch },
    });
    const rejected = await blocked.execute({
      id: 'local-search',
      name: 'web_search',
      arguments: { query: 'x' },
    });
    expect(rejected.isError).toBe(true);
    expect(rejected.errorCode).toBe('permission_denied');
    expect(calls).toBe(0);

    const allowed = new BuiltinWebTools({
      config: webConfig({
        allowPrivateNetwork: true,
        search: { endpoint: 'http://127.0.0.1:8888/search' },
      }),
      deps: { fetch: blockedFetch },
    });
    const accepted = await allowed.execute({
      id: 'local-search-allowed',
      name: 'web_search',
      arguments: { query: 'x' },
    });
    expect(accepted.isError).toBe(false);
    expect(calls).toBe(1);
  });
});

describe('web_read', () => {
  test('extracts bounded text and metadata without forwarding auth or cookies', async () => {
    const requests: Array<{ url: string; init: RequestInit | undefined }> = [];
    const html = `<!doctype html>
      <html>
        <head>
          <title>Hello &amp; World</title>
          <style>.hidden-style { color: red; }</style>
          <script>window.secret = "do not return";</script>
        </head>
        <body>
          <h1>Heading</h1>
          <p>Readable body text.</p>
        </body>
      </html>`;
    const fetch: WebFetch = async (input, init) => {
      requests.push({ url: String(input), init });
      return htmlResponse(html);
    };
    const dnsCalls: string[] = [];
    const resolver: DnsResolver = async (hostname) => {
      dnsCalls.push(hostname);
      return PUBLIC_DNS;
    };
    const tools = new BuiltinWebTools({
      config: webConfig(),
      deps: {
        fetch,
        resolveDns: resolver,
        secret: 'never-send-this-secret',
      },
    });
    const result = await tools.execute({
      id: 'read-1',
      name: 'web_read',
      arguments: { url: 'https://example.com/article' },
    });
    expect(result.isError).toBe(false);
    expect(result.callId).toBe('read-1');
    expect(requests).toHaveLength(1);
    expect(dnsCalls).toEqual(['example.com']);
    const request = requests[0];
    expect(request).toBeDefined();
    if (request === undefined) return;
    expect(request.init?.redirect).toBe('manual');
    expect(request.init?.credentials).toBe('omit');
    const headers = new Headers(request.init?.headers);
    expect(headers.get('authorization')).toBeNull();
    expect(headers.get('cookie')).toBeNull();
    expect(headers.get('accept')).toContain('text/html');
    const payload = readJson(result);
    expect(payload.url).toBe('https://example.com/article');
    expect(payload.title).toBe('Hello & World');
    expect(String(payload.text)).toContain('Readable body text.');
    expect(String(payload.text)).not.toContain('window.secret');
    expect(String(payload.text)).not.toContain('hidden-style');
    expect(payload.truncated).toBeUndefined();
  });

  test('follows public redirects and reports the final URL', async () => {
    const requests: string[] = [];
    const fetch: WebFetch = async (input) => {
      const url = String(input);
      requests.push(url);
      if (url === 'https://start.example/a') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://final.example/b' },
        });
      }
      return htmlResponse('<html><head><title>Final</title></head><body>Arrived.</body></html>');
    };
    const tools = new BuiltinWebTools({
      config: webConfig(),
      deps: {
        fetch,
        resolveDns: async () => PUBLIC_DNS,
      },
    });
    const result = await tools.execute({
      id: 'redirect-ok',
      name: 'web_read',
      arguments: { url: 'https://start.example/a' },
    });
    expect(result.isError).toBe(false);
    expect(requests).toEqual(['https://start.example/a', 'https://final.example/b']);
    const payload = readJson(result);
    expect(payload.url).toBe('https://final.example/b');
    expect(payload.title).toBe('Final');
    expect(String(payload.text)).toContain('Arrived.');
  });

  test('revalidates redirects and blocks a redirect to an internal destination', async () => {
    const requests: string[] = [];
    const fetch: WebFetch = async (input) => {
      requests.push(String(input));
      return new Response(null, {
        status: 302,
        headers: { location: 'http://127.0.0.1/internal' },
      });
    };
    const tools = new BuiltinWebTools({
      config: webConfig(),
      deps: { fetch, resolveDns: async () => PUBLIC_DNS },
    });
    const result = await tools.execute({
      id: 'redirect-blocked',
      name: 'web_read',
      arguments: { url: 'https://public.example/start' },
    });
    expect(result.isError).toBe(true);
    expect(result.errorCode).toBe('permission_denied');
    expect(requests).toEqual(['https://public.example/start']);
  });

  test('rejects redirect loops beyond the configured redirect cap', async () => {
    let calls = 0;
    const fetch: WebFetch = async (input) => {
      calls += 1;
      const url = new URL(String(input));
      const next =
        url.searchParams.get('n') === '9'
          ? '10'
          : String(Number(url.searchParams.get('n') ?? '0') + 1);
      return new Response(null, {
        status: 302,
        headers: { location: `https://loop.example/?n=${next}` },
      });
    };
    const tools = new BuiltinWebTools({
      config: webConfig(),
      deps: { fetch, resolveDns: async () => PUBLIC_DNS },
      limits: { maxRedirects: 2 },
    });
    const result = await tools.execute({
      id: 'redirect-loop',
      name: 'web_read',
      arguments: { url: 'https://loop.example/?n=0' },
    });
    expect(result.isError).toBe(true);
    expect(result.errorCode).toBe('too_large');
    expect(calls).toBe(3);
  });

  test('rejects URL credentials and non-http schemes', async () => {
    let calls = 0;
    const fetch: WebFetch = async () => {
      calls += 1;
      return htmlResponse('<p>never</p>');
    };
    const tools = new BuiltinWebTools({
      config: webConfig(),
      deps: { fetch, resolveDns: async () => PUBLIC_DNS },
    });
    for (const url of [
      'https://user:pass@example.com/',
      'file:///etc/passwd',
      'ftp://example.com/',
    ]) {
      const result = await tools.execute({
        id: 'bad-url',
        name: 'web_read',
        arguments: { url },
      });
      expect(result.isError).toBe(true);
      expect(result.errorCode).toBe('invalid_request');
    }
    expect(calls).toBe(0);
  });

  test('blocks every private, loopback, link-local, unique-local, multicast and metadata class', async () => {
    const cases: Array<{ url: string; address?: DnsAddress[] }> = [
      { url: 'http://127.0.0.1/' },
      { url: 'http://10.1.2.3/' },
      { url: 'http://172.16.5.5/' },
      { url: 'http://192.168.1.1/' },
      { url: 'http://169.254.10.20/' },
      { url: 'http://169.254.169.254/latest/meta-data' },
      { url: 'http://100.100.100.200/' },
      { url: 'http://0.0.0.0/' },
      { url: 'http://224.0.0.1/' },
      { url: 'http://[::1]/' },
      { url: 'http://[fc00::1]/' },
      { url: 'http://[fd00:ec2::254]/' },
      { url: 'http://[fe80::1]/' },
      { url: 'http://[ff02::1]/' },
      { url: 'http://[::ffff:127.0.0.1]/' },
      { url: 'http://rebind.example/', address: [{ address: '10.0.0.5', family: 4 }] },
      {
        url: 'http://metadata.google.internal/',
        address: [{ address: '93.184.216.34', family: 4 }],
      },
    ];
    for (const entry of cases) {
      let calls = 0;
      const tools = new BuiltinWebTools({
        config: webConfig(),
        deps: {
          fetch: async () => {
            calls += 1;
            return htmlResponse('<p>internal</p>');
          },
          resolveDns: async () => entry.address ?? PUBLIC_DNS,
        },
      });
      const result = await tools.execute({
        id: 'blocked',
        name: 'web_read',
        arguments: { url: entry.url },
      });
      expect(result.isError, entry.url).toBe(true);
      expect(result.errorCode, entry.url).toBe('permission_denied');
      expect(calls, entry.url).toBe(0);
    }
    expect(classifyBlockedAddress('10.0.0.1')).toBe('private');
    expect(classifyBlockedAddress('::ffff:127.0.0.1')).toBe('loopback');
    expect(classifyBlockedAddress('93.184.216.34')).toBeNull();
    expect(classifyBlockedAddress('2606:4700:4700::1111')).toBeNull();
  });

  test('allowPrivateNetwork permits local pages only with explicit consent', async () => {
    let calls = 0;
    const tools = new BuiltinWebTools({
      config: webConfig({ allowPrivateNetwork: true }),
      deps: {
        fetch: async () => {
          calls += 1;
          return htmlResponse(
            '<html><head><title>Local</title></head><body>Local body</body></html>',
          );
        },
        resolveDns: async () => {
          throw new Error('dns must not be needed for allowPrivateNetwork');
        },
      },
    });
    const result = await tools.execute({
      id: 'local-read',
      name: 'web_read',
      arguments: { url: 'http://127.0.0.1:9000/page' },
    });
    expect(result.isError).toBe(false);
    expect(calls).toBe(1);
    expect(readJson(result).title).toBe('Local');
  });

  test('bounds oversized responses and result text with an explicit truncation marker', async () => {
    const bigHtml = `<html><head><title>Big</title></head><body><p>${'word '.repeat(4000)}</p></body></html>`;
    const tools = new BuiltinWebTools({
      config: webConfig(),
      deps: {
        fetch: async () => htmlResponse(bigHtml),
        resolveDns: async () => PUBLIC_DNS,
      },
      limits: { maxResultBytes: 300, maxResponseBytes: 300, maxTextBytes: 300 },
    });
    const result = await tools.execute({
      id: 'big-page',
      name: 'web_read',
      arguments: { url: 'https://example.com/big' },
    });
    expect(result.isError).toBe(false);
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.content, 'utf8')).toBeLessThanOrEqual(300);

    const small = await tools.execute({
      id: 'small-page',
      name: 'web_read',
      arguments: { url: 'https://example.com/big', maxBytes: 80 },
    });
    expect(small.isError).toBe(false);
    expect(small.truncated).toBe(true);
    expect(Buffer.byteLength(small.content, 'utf8')).toBeLessThanOrEqual(80);
  });

  test('times out hung requests with tool_timeout', async () => {
    const clock = manualTimers();
    let fetchStartedResolve: (() => void) | undefined;
    const fetchStarted = new Promise<void>((resolve) => {
      fetchStartedResolve = resolve;
    });
    const tools = new BuiltinWebTools({
      config: webConfig(),
      deps: {
        timers: clock.timers,
        fetch: async (_input, init) => {
          fetchStartedResolve?.();
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              const error = new Error('aborted');
              error.name = 'AbortError';
              reject(error);
            });
          });
        },
        resolveDns: async () => PUBLIC_DNS,
      },
      limits: { timeoutMs: 25 },
    });
    const resultPromise = tools.execute({
      id: 'timeout',
      name: 'web_read',
      arguments: { url: 'https://example.com/slow' },
    });
    await fetchStarted;
    clock.fire();
    const result = await resultPromise;
    expect(result.isError).toBe(true);
    expect(result.errorCode).toBe('tool_timeout');
  });

  test('caps concurrent fetches and rejects beyond the bounded queue', async () => {
    const gates: Array<() => void> = [];
    let active = 0;
    let maxActive = 0;
    let fetchCount = 0;
    let firstFetchResolve: (() => void) | undefined;
    const firstFetchStarted = new Promise<void>((resolve) => {
      firstFetchResolve = resolve;
    });
    let secondFetchResolve: (() => void) | undefined;
    const secondFetchStarted = new Promise<void>((resolve) => {
      secondFetchResolve = resolve;
    });
    const clock = manualTimers();
    const tools = new BuiltinWebTools({
      config: webConfig(),
      deps: {
        timers: clock.timers,
        fetch: async () => {
          fetchCount += 1;
          if (fetchCount === 1) firstFetchResolve?.();
          if (fetchCount === 2) secondFetchResolve?.();
          active += 1;
          maxActive = Math.max(maxActive, active);
          return new Promise<Response>((resolve) => {
            gates.push(() => {
              active -= 1;
              resolve(
                htmlResponse('<html><head><title>Gate</title></head><body>Done</body></html>'),
              );
            });
          });
        },
        resolveDns: async () => PUBLIC_DNS,
      },
      limits: { timeoutMs: 2000, maxConcurrency: 1, maxQueue: 1 },
    });
    const first = tools.execute({
      id: 'one',
      name: 'web_read',
      arguments: { url: 'https://example.com/1' },
    });
    await firstFetchStarted;
    expect(fetchCount).toBe(1);
    const second = tools.execute({
      id: 'two',
      name: 'web_read',
      arguments: { url: 'https://example.com/2' },
    });
    await Promise.resolve();
    const third = await tools.execute({
      id: 'three',
      name: 'web_read',
      arguments: { url: 'https://example.com/3' },
    });
    expect(third.isError).toBe(true);
    expect(third.errorCode).toBe('tool_unavailable');
    const releaseFirst = gates.shift();
    expect(releaseFirst).toBeDefined();
    releaseFirst?.();
    await first;
    await secondFetchStarted;
    expect(gates).toHaveLength(1);
    const releaseSecond = gates.shift();
    releaseSecond?.();
    const secondResult = await second;
    expect(secondResult.isError).toBe(false);
    expect(maxActive).toBe(1);
  });

  test('rejects invalid arguments without fetching', async () => {
    let calls = 0;
    const tools = new BuiltinWebTools({
      config: webConfig(),
      deps: {
        fetch: async () => {
          calls += 1;
          return htmlResponse('<p>ok</p>');
        },
        resolveDns: async () => PUBLIC_DNS,
      },
    });
    const result = await tools.execute({
      id: 'invalid',
      name: 'web_read',
      arguments: { url: 'https://example.com/', extra: true },
    });
    expect(result.isError).toBe(true);
    expect(result.errorCode).toBe('invalid_request');
    expect(calls).toBe(0);
  });
});
