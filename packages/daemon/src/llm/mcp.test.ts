import { describe, expect, test } from 'vitest';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool as SdkTool,
} from '@modelcontextprotocol/sdk/types.js';
import type { McpServerConfig } from '@ophinion/protocol/llm';
import {
  buildMcpHttpHeaders,
  buildMcpStdioEnv,
  makeMcpWireName,
  mapMcpCallResult,
  McpManager,
  type McpManagerOptions,
  type McpTransportRequest,
} from './mcp.js';

interface FakeToolSpec {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

interface FakePeer {
  readonly clientTransport: Transport;
  readonly serverTransport: InMemoryTransport;
  readonly server: Server;
  readonly closed: boolean;
  readonly listCalls: number;
  readonly callCalls: Array<{ name: string; arguments: unknown }>;
  crash(): Promise<void>;
}

interface FakePeerBehavior {
  tools?: FakeToolSpec[];
  listTools?: (
    peer: FakePeer,
    params: { cursor?: string },
  ) =>
    Promise<{ tools: SdkTool[]; nextCursor?: string }> | { tools: SdkTool[]; nextCursor?: string };
  callTool?: (
    peer: FakePeer,
    name: string,
    args: unknown,
  ) => Promise<CallToolResult> | CallToolResult;
}

function fakeTool(spec: FakeToolSpec): SdkTool {
  const inputSchema = {
    type: 'object',
    ...(spec.inputSchema ?? { properties: {} }),
  } as unknown as SdkTool['inputSchema'];
  return {
    name: spec.name,
    ...(spec.title !== undefined ? { title: spec.title } : {}),
    description: spec.description ?? `Fake tool ${spec.name}`,
    inputSchema,
  };
}

async function createFakePeer(behavior: FakePeerBehavior): Promise<FakePeer> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  let closed = false;
  let listCalls = 0;
  const callCalls: Array<{ name: string; arguments: unknown }> = [];
  serverTransport.onclose = () => {
    closed = true;
  };
  const server = new Server(
    { name: 'fake-mcp', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  const peer: FakePeer = {
    clientTransport,
    serverTransport,
    server,
    get closed() {
      return closed;
    },
    get listCalls() {
      return listCalls;
    },
    callCalls,
    crash: async () => {
      await server.close();
    },
  };
  server.setRequestHandler(ListToolsRequestSchema, async (request) => {
    listCalls += 1;
    const params = request.params ?? {};
    if (behavior.listTools !== undefined) return behavior.listTools(peer, params);
    return { tools: (behavior.tools ?? []).map((tool) => fakeTool(tool)) };
  });
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const args = request.params.arguments ?? {};
    callCalls.push({ name, arguments: args });
    if (behavior.callTool !== undefined) return behavior.callTool(peer, name, args);
    return {
      content: [{ type: 'text', text: `called ${name}: ${JSON.stringify(args)}` }],
    };
  });
  await server.connect(serverTransport);
  return peer;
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
    pendingCount(): number {
      return pending.size;
    },
  };
}

function stdioConfig(overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    id: 'docs',
    label: 'Docs',
    enabled: true,
    transport: 'stdio',
    command: 'fake-mcp-server',
    args: ['--stdio'],
    envKeys: [],
    ...overrides,
  } as McpServerConfig;
}

function httpConfig(overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    id: 'remote',
    label: 'Remote',
    enabled: true,
    transport: 'http',
    url: 'https://mcp.example/rpc',
    headerNames: [],
    ...overrides,
  } as McpServerConfig;
}

const SEARCH_SCHEMA = {
  type: 'object',
  properties: { query: { type: 'string' } },
  required: ['query'],
  additionalProperties: false,
};

const SEARCH_TOOL: FakeToolSpec = {
  name: 'search docs',
  title: 'Search docs',
  description: 'Search the docs',
  inputSchema: SEARCH_SCHEMA,
};

function createManagerWithPeers(
  behavior: FakePeerBehavior | (() => FakePeerBehavior),
  options: Omit<McpManagerOptions, 'transportFactory'> = {},
) {
  const transportRequests: McpTransportRequest[] = [];
  const peers: FakePeer[] = [];
  const manager = new McpManager({
    ...options,
    transportFactory: async (request) => {
      transportRequests.push(request);
      const config = typeof behavior === 'function' ? behavior() : behavior;
      const peer = await createFakePeer(config);
      peers.push(peer);
      return peer.clientTransport;
    },
  });
  return { manager, transportRequests, peers };
}

describe('McpManager discovery and calls', () => {
  test('discovers tools, maps safe names, caches the catalog and calls with validated arguments', async () => {
    const nowRef = { value: 100_000 };
    const { manager, peers, transportRequests } = createManagerWithPeers(
      { tools: [SEARCH_TOOL] },
      { now: () => nowRef.value, catalogTtlMs: 1000 },
    );
    await manager.upsertServer({
      config: stdioConfig({ envKeys: ['API_KEY'] }),
      secrets: { API_KEY: 'server-secret', UNUSED_SECRET: 'must-not-leak' },
    });
    expect(peers).toHaveLength(0); // lazy start

    const catalog = await manager.getCatalog('docs');
    expect(catalog.stale).toBe(false);
    expect(catalog.tools).toHaveLength(1);
    expect(peers).toHaveLength(1);
    expect(peers[0]?.closed).toBe(false);
    expect(manager.getStatus('docs')).toMatchObject({
      status: 'ready',
      connected: true,
      toolCount: 1,
    });
    const wireName = makeMcpWireName('docs', 'search docs');
    expect(wireName).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(wireName.length).toBeLessThanOrEqual(128);
    const binding = manager.resolveWireName(wireName);
    expect(binding).toMatchObject({
      serverId: 'docs',
      toolName: 'search docs',
      wireName,
    });
    expect(binding?.definition.source).toEqual({ kind: 'mcp', serverId: 'docs' });
    expect(binding?.definition.group).toBe('mcp');
    expect(binding?.definition.category).toBe('mcp');
    expect(binding?.definition.requiredGrant).toBe('mcp');

    const request = transportRequests[0];
    expect(request?.transport).toBe('stdio');
    if (request?.transport === 'stdio') {
      expect(request.env['API_KEY']).toBe('server-secret');
      expect(request.env['UNUSED_SECRET']).toBeUndefined();
      expect(request.command).toBe('fake-mcp-server');
      expect(request.args).toEqual(['--stdio']);
    }

    const cached = await manager.getCatalog('docs');
    expect(cached.tools).toHaveLength(1);
    expect(peers[0]?.listCalls).toBe(1);
    expect(peers).toHaveLength(1);

    nowRef.value += 2000;
    await manager.getCatalog('docs');
    expect(peers[0]?.listCalls).toBe(2);

    const call = await manager.callTool(
      'docs',
      'search docs',
      { query: 'algebra' },
      { callId: 'c-1' },
    );
    expect(call.isError).toBe(false);
    expect(call.callId).toBe('c-1');
    expect(call.content).toContain('called search docs');
    expect(peers[0]?.callCalls).toEqual([{ name: 'search docs', arguments: { query: 'algebra' } }]);
    await manager.shutdown();
  });

  test('rejects invalid tool arguments without executing the MCP call', async () => {
    const { manager, peers } = createManagerWithPeers({ tools: [SEARCH_TOOL] });
    await manager.upsertServer({ config: stdioConfig() });
    await manager.getCatalog('docs');

    const missing = await manager.callTool('docs', 'search docs', {});
    expect(missing.isError).toBe(true);
    expect(missing.errorCode).toBe('invalid_request');
    const wrongType = await manager.callTool('docs', 'search docs', { query: 42 });
    expect(wrongType.isError).toBe(true);
    expect(wrongType.errorCode).toBe('invalid_request');
    const unknown = await manager.callTool('docs', 'missing tool', {});
    expect(unknown.isError).toBe(true);
    expect(unknown.errorCode).toBe('not_found');
    expect(peers[0]?.callCalls).toEqual([]);
    await manager.shutdown();
  });

  test('filters tools, caps the catalog at 256 and truncates oversized results', async () => {
    const tools: FakeToolSpec[] = [];
    for (let index = 0; index < 300; index += 1) {
      tools.push({
        name: `tool_${index}`,
        description: `Tool ${index}`,
        inputSchema: { type: 'object', properties: {} },
      });
    }
    const { manager } = createManagerWithPeers(
      {
        tools,
        callTool: async () => ({
          content: [{ type: 'text', text: 'x'.repeat(500) }],
        }),
      },
      { maxResultBytes: 64 },
    );
    await manager.upsertServer({
      config: stdioConfig({ filter: { allow: tools.map((tool) => tool.name), deny: ['tool_1'] } }),
    });
    const catalog = await manager.getCatalog('docs');
    expect(catalog.tools).toHaveLength(256);
    expect(catalog.tools.some((tool) => tool.name === 'tool_1')).toBe(false);
    expect(manager.getStatus('docs')?.diagnostic).toContain('truncated');
    const wireNames = new Set(
      catalog.tools
        .filter((tool) => tool.name !== 'tool_1')
        .map((tool) => makeMcpWireName('docs', tool.name)),
    );
    expect(wireNames.size).toBeGreaterThan(200);
    const binding = manager.resolveWireName(makeMcpWireName('docs', 'tool_0'));
    expect(binding?.toolName).toBe('tool_0');

    const result = await manager.callTool('docs', 'tool_0', {}, { callId: 'big' });
    expect(result.isError).toBe(false);
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.content, 'utf8')).toBeLessThanOrEqual(64);
    await manager.shutdown();
  });

  test('preserves the last known catalog with a stale marker when refresh fails', async () => {
    let fail = false;
    const { manager, peers } = createManagerWithPeers({
      tools: [SEARCH_TOOL],
      listTools: async () => {
        if (fail) throw new Error('refresh failed');
        return { tools: [fakeTool(SEARCH_TOOL)] };
      },
    });
    await manager.upsertServer({ config: stdioConfig() });
    const initial = await manager.getCatalog('docs');
    expect(initial.tools).toHaveLength(1);
    expect(initial.stale).toBe(false);
    fail = true;
    const refreshed = await manager.refreshCatalog('docs');
    expect(refreshed.stale).toBe(true);
    expect(refreshed.tools.map((tool) => tool.name)).toEqual(['search docs']);
    expect(manager.getStatus('docs')).toMatchObject({
      status: 'failed',
      catalogStale: true,
      toolCount: 1,
    });
    expect(manager.resolveWireName(makeMcpWireName('docs', 'search docs'))).toBeDefined();
    expect(peers).toHaveLength(1);
    fail = false;
    const recovered = await manager.refreshCatalog('docs');
    expect(recovered.stale).toBe(false);
    expect(recovered.tools).toHaveLength(1);
    expect(peers).toHaveLength(2);
    expect(manager.getStatus('docs')?.status).toBe('ready');
    await manager.shutdown();
  });

  test('redacts configured secrets from diagnostics', async () => {
    const transportRequests: McpTransportRequest[] = [];
    const failingTransport: Transport = {
      start: async () => {
        throw new Error('spawn failed');
      },
      send: async () => {},
      close: async () => {},
    };
    const manager = new McpManager({
      transportFactory: async (request) => {
        transportRequests.push(request);
        return {
          transport: failingTransport,
          getStderrDiagnostic: () => 'server stderr super-secret-value',
        };
      },
    });
    await manager.upsertServer({
      config: stdioConfig({ envKeys: ['API_KEY'] }),
      secrets: { API_KEY: 'super-secret-value' },
    });
    const catalog = await manager.getCatalog('docs');
    expect(catalog.stale).toBe(true);
    expect(transportRequests).toHaveLength(1);
    const status = manager.getStatus('docs');
    expect(status?.status).toBe('failed');
    expect(status?.diagnostic).not.toContain('super-secret-value');
    expect(status?.diagnostic).toContain('[redacted]');
    await manager.shutdown();
  });

  test('isolates stdio environment and HTTP headers per server', () => {
    const env = buildMcpStdioEnv(
      ['API_KEY'],
      { API_KEY: 'only-this-server', OTHER_SERVER_SECRET: 'nope' },
      {
        PATH: '/usr/bin',
        HOME: '/home/user',
        OPHINION_DAEMON_SECRET: 'daemon-secret',
        OTHER_SERVER_SECRET: 'host-other-secret',
      },
    );
    expect(env['API_KEY']).toBe('only-this-server');
    expect(env['PATH']).toBe('/usr/bin');
    expect(env['HOME']).toBe('/home/user');
    expect(env['OPHINION_DAEMON_SECRET']).toBeUndefined();
    expect(env['OTHER_SERVER_SECRET']).toBeUndefined();
    expect(() => buildMcpStdioEnv(['MISSING'], { API_KEY: 'x' }, { PATH: '/usr/bin' })).toThrow(
      /secret is missing/,
    );

    expect(
      buildMcpHttpHeaders(['Authorization'], {
        Authorization: 'Bearer token',
        Other: 'must-not-leak',
      }),
    ).toEqual({ Authorization: 'Bearer token' });
    expect(() => buildMcpHttpHeaders(['X-Api-Key'], { Other: 'x' })).toThrow(/secret is missing/);
  });

  test('passes only configured HTTP headers and the injected fetch to the transport', async () => {
    const behavior: FakePeerBehavior = { tools: [SEARCH_TOOL] };
    const { manager, transportRequests } = createManagerWithPeers(behavior, {
      fetch: async () => new Response('unused'),
    });
    await manager.upsertServer({
      config: httpConfig({ headerNames: ['X-Api-Key'] }),
      secrets: { 'X-Api-Key': 'http-secret', 'X-Other': 'must-not-leak' },
    });
    const catalog = await manager.getCatalog('remote');
    expect(catalog.tools).toHaveLength(1);
    const request = transportRequests[0];
    expect(request?.transport).toBe('http');
    if (request?.transport === 'http') {
      expect(request.url.href).toBe('https://mcp.example/rpc');
      expect(request.headers).toEqual({ 'X-Api-Key': 'http-secret' });
      expect(request.fetch).toBeDefined();
    }
    await manager.shutdown();
  });

  test('enforces the server and connection pool bounds with idle eviction', async () => {
    const { manager, peers } = createManagerWithPeers(
      { tools: [SEARCH_TOOL] },
      { maxProcesses: 1 },
    );
    await expect(
      manager.upsertServer({ config: stdioConfig({ id: 'one' }) }),
    ).resolves.toBeUndefined();
    await manager.upsertServer({ config: stdioConfig({ id: 'two' }) });
    await manager.getCatalog('one');
    expect(peers).toHaveLength(1);
    const firstPeer = peers[0];
    expect(firstPeer?.closed).toBe(false);
    await manager.getCatalog('two');
    expect(peers).toHaveLength(2);
    expect(firstPeer?.closed).toBe(true);
    expect(manager.getStatus('one')?.connected).toBe(false);
    expect(manager.getStatus('two')?.connected).toBe(true);
    await manager.refreshCatalog('one');
    expect(peers).toHaveLength(3);
    expect(peers[1]?.closed).toBe(true);
    await manager.shutdown();

    const bounded = new McpManager({ maxServers: 1 });
    await bounded.upsertServer({ config: stdioConfig({ id: 'a' }) });
    await expect(bounded.upsertServer({ config: stdioConfig({ id: 'b' }) })).rejects.toMatchObject({
      code: 'too_large',
    });
    await bounded.shutdown();
  });
});

describe('McpManager timeouts, crashes and cleanup', () => {
  test('bounds startup with the injected timer and reports failed status', async () => {
    const clock = manualTimers();
    let startedResolve: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    let transportClosed = false;
    let abortStart: ((error: Error) => void) | undefined;
    const hangingTransport: Transport = {
      start: () => {
        startedResolve?.();
        return new Promise<void>((_resolve, reject) => {
          abortStart = reject;
        });
      },
      send: async () => {},
      close: async () => {
        transportClosed = true;
        abortStart?.(new Error('closed'));
      },
    };
    const manager = new McpManager({
      timers: clock.timers,
      startupTimeoutMs: 60_000,
      transportFactory: () => hangingTransport,
    });
    await manager.upsertServer({ config: stdioConfig() });
    const catalogPromise = manager.getCatalog('docs');
    await started;
    clock.fire();
    const catalog = await catalogPromise;
    expect(catalog.stale).toBe(true);
    expect(catalog.tools).toEqual([]);
    const status = manager.getStatus('docs');
    expect(status?.status).toBe('failed');
    expect(status?.diagnostic).toContain('startup timed out');
    expect(transportClosed).toBe(true);
    await manager.shutdown();
  });

  test('times out hung tool calls and closes the connection', async () => {
    const clock = manualTimers();
    let callStartedResolve: (() => void) | undefined;
    const callStarted = new Promise<void>((resolve) => {
      callStartedResolve = resolve;
    });
    const { manager, peers } = createManagerWithPeers(
      {
        tools: [SEARCH_TOOL],
        callTool: async () => {
          callStartedResolve?.();
          return new Promise<CallToolResult>(() => {});
        },
      },
      { timers: clock.timers, callTimeoutMs: 60_000 },
    );
    await manager.upsertServer({ config: stdioConfig() });
    await manager.getCatalog('docs');
    const callPromise = manager.callTool(
      'docs',
      'search docs',
      { query: 'slow' },
      { callId: 'slow-call' },
    );
    await callStarted;
    clock.fire();
    const result = await callPromise;
    expect(result.isError).toBe(true);
    expect(result.errorCode).toBe('tool_timeout');
    expect(manager.getStatus('docs')?.status).toBe('failed');
    expect(peers[0]?.closed).toBe(true);
    await manager.shutdown();
  });

  test('restarts crashed servers within the bounded attempt count', async () => {
    const { manager, peers } = createManagerWithPeers(
      { tools: [SEARCH_TOOL] },
      { maxRestartAttempts: 1 },
    );
    await manager.upsertServer({ config: stdioConfig() });
    await manager.getCatalog('docs');
    expect(peers).toHaveLength(1);
    await peers[0]?.crash();
    expect(manager.getStatus('docs')?.status).toBe('failed');

    const afterRestart = await manager.callTool('docs', 'search docs', { query: 'first' });
    expect(afterRestart.isError).toBe(false);
    expect(peers).toHaveLength(2);
    expect(manager.getStatus('docs')?.status).toBe('ready');

    await peers[1]?.crash();
    const exhausted = await manager.callTool('docs', 'search docs', { query: 'second' });
    expect(exhausted.isError).toBe(true);
    expect(exhausted.errorCode).toBe('tool_unavailable');
    expect(peers).toHaveLength(2);
    expect(manager.getStatus('docs')?.diagnostic).toContain('restart attempts exhausted');
    await manager.shutdown();
  });

  test('shutdown closes every spawned MCP connection and is idempotent', async () => {
    const { manager, peers } = createManagerWithPeers({ tools: [SEARCH_TOOL] });
    await manager.upsertServer({ config: stdioConfig() });
    await manager.getCatalog('docs');
    expect(peers[0]?.closed).toBe(false);
    await manager.shutdown();
    expect(peers[0]?.closed).toBe(true);
    expect(manager.getStatus('docs')).toBeUndefined();
    await manager.shutdown();
    await expect(manager.getCatalog('docs')).rejects.toMatchObject({ code: 'tool_unavailable' });
  });
});

describe('MCP result mapping', () => {
  test('maps content types, bounded text and images', () => {
    const summarized = mapMcpCallResult(
      {
        content: [
          { type: 'text', text: 'hello' },
          { type: 'image', data: 'abcd', mimeType: 'image/png' },
          { type: 'audio', data: 'audio-data', mimeType: 'audio/wav' },
          { type: 'resource', resource: { uri: 'file:///a', mimeType: 'text/plain', text: 'res' } },
          {
            type: 'resource',
            resource: { uri: 'file:///b', mimeType: 'application/pdf', blob: 'blob' },
          },
          { type: 'resource_link', name: 'Link', uri: 'https://example.com/' },
          { type: 'unknown-type', data: 'x' },
        ],
      },
      { callId: 'map-1', maxResultBytes: 4096 },
    );
    expect(summarized.isError).toBe(false);
    expect(summarized.image).toBeUndefined();
    expect(summarized.content).toContain('hello');
    expect(summarized.content).toContain('[image: image/png, 4 base64 chars]');
    expect(summarized.content).toContain('[audio: audio/wav, 10 base64 chars]');
    expect(summarized.content).toContain('[resource file:///a text/plain]');
    expect(summarized.content).toContain('[resource file:///b: application/pdf, 4 base64 chars]');
    expect(summarized.content).toContain('[resource link: Link https://example.com/]');
    expect(summarized.content).toContain('[unsupported content: unknown-type]');

    const withImage = mapMcpCallResult(
      {
        content: [
          { type: 'image', data: 'abcd', mimeType: 'image/png' },
          { type: 'image', data: 'too-large-image', mimeType: 'image/jpeg' },
        ],
      },
      { callId: 'map-2', maxResultBytes: 4096, vision: true, maxImageBytes: 4 },
    );
    expect(withImage.image).toEqual({ dataBase64: 'abcd', mimeType: 'image/png' });
    expect(withImage.content).toContain('[image: image/jpeg');

    const bounded = mapMcpCallResult(
      { content: [{ type: 'text', text: 'x'.repeat(1000) }] },
      { callId: 'map-3', maxResultBytes: 50 },
    );
    expect(bounded.truncated).toBe(true);
    expect(Buffer.byteLength(bounded.content, 'utf8')).toBeLessThanOrEqual(50);
    expect(bounded.content).toContain('[truncated]');

    const serverError = mapMcpCallResult(
      { isError: true, content: [{ type: 'text', text: 'failed' }] },
      { callId: 'map-4', maxResultBytes: 100 },
    );
    expect(serverError.isError).toBe(true);
    expect(serverError.content).toBe('failed');

    const malformed = mapMcpCallResult({}, { callId: 'map-5', maxResultBytes: 100 });
    expect(malformed.isError).toBe(true);
    expect(malformed.errorCode).toBe('internal');
  });

  test('maps structured content when no text content exists', () => {
    const result = mapMcpCallResult(
      { content: [], structuredContent: { answer: 42 } },
      { callId: 'structured', maxResultBytes: 100 },
    );
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content)).toEqual({ answer: 42 });
  });
});
