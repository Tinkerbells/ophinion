import { describe, expect, test } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool as SdkTool,
} from '@modelcontextprotocol/sdk/types.js';
import {
  createStdioTaskMcpBridge,
  TaskMcpBridge,
  type TaskMcpBridgeTransportFactory,
  type TaskMcpBridgeTransportRequest,
} from './mcp-bridge.js';

interface FakeToolSpec {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

interface EndpointTask {
  taskId: string;
  tools: FakeToolSpec[];
  calls: Array<{ name: string; arguments: unknown }>;
  listCalls: number;
}

interface EndpointPeer {
  clientTransport: Transport;
  closed: boolean;
}

function fakeTool(spec: FakeToolSpec): SdkTool {
  const inputSchema = {
    type: 'object',
    ...(spec.inputSchema ?? { properties: {} }),
  } as unknown as SdkTool['inputSchema'];
  return {
    name: spec.name,
    description: spec.description ?? `Fake endpoint tool ${spec.name}`,
    inputSchema,
  };
}

async function createEndpointPeer(task: EndpointTask): Promise<EndpointPeer> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  let closed = false;
  let listCalls = 0;
  serverTransport.onclose = () => {
    closed = true;
  };
  const server = new Server(
    { name: 'fake-daemon-endpoint', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    listCalls += 1;
    task.listCalls = listCalls;
    return { tools: task.tools.map((tool) => fakeTool(tool)) };
  });
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const args = request.params.arguments ?? {};
    const tool = task.tools.find((candidate) => candidate.name === name);
    if (tool === undefined) {
      return {
        isError: true,
        content: [{ type: 'text', text: `tool not granted: ${name}` }],
      };
    }
    task.calls.push({ name, arguments: args });
    return {
      content: [
        {
          type: 'text',
          text: `endpoint ${task.taskId} called ${name} with ${JSON.stringify(args)}`,
        },
      ],
    };
  });
  await server.connect(serverTransport);
  return {
    clientTransport,
    get closed() {
      return closed;
    },
  };
}

function createEndpoint(tasks: EndpointTask[], tokenToTask: Record<string, string>) {
  const tokens = new Map(Object.entries(tokenToTask));
  const peers: EndpointPeer[] = [];
  const transportRequests: TaskMcpBridgeTransportRequest[] = [];
  const factory: TaskMcpBridgeTransportFactory = async (request) => {
    transportRequests.push(request);
    const taskId = tokens.get(request.token);
    if (taskId === undefined) throw new Error('invalid bridge token');
    const task = tasks.find((candidate) => candidate.taskId === taskId);
    if (task === undefined) throw new Error('unknown bridge task');
    const peer = await createEndpointPeer(task);
    peers.push(peer);
    return peer.clientTransport;
  };
  return {
    tokens,
    peers,
    transportRequests,
    factory,
    revoke: (token: string): boolean => tokens.delete(token),
  };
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
    pendingCount(): number {
      return pending.size;
    },
  };
}

function makeTask(taskId: string, tools: FakeToolSpec[]): EndpointTask {
  return { taskId, tools, calls: [], listCalls: 0 };
}

describe('TaskMcpBridge scoped tools and cross-task rejection', () => {
  test('lists and calls only the task granted subset through its endpoint token', async () => {
    const taskA = makeTask('task-a', [{ name: 'alpha' }, { name: 'beta' }, { name: 'gamma' }]);
    const taskB = makeTask('task-b', [{ name: 'secret-b' }]);
    const endpoint = createEndpoint([taskA, taskB], { 'token-a': 'task-a', 'token-b': 'task-b' });
    const bridge = new TaskMcpBridge({
      taskId: 'task-a',
      token: 'token-a',
      transportFactory: endpoint.factory,
      grantedTools: ['alpha'],
      timers: manualTimers().timers,
    });
    const tools = await bridge.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(['alpha']);
    expect(bridge.state).toMatchObject({ taskId: 'task-a', ended: false, connected: true });

    const allowed = await bridge.callTool('alpha', { query: 'ok' }, { callId: 'a-1' });
    expect(allowed.isError).toBe(false);
    expect(allowed.callId).toBe('a-1');
    expect(allowed.content).toContain('endpoint task-a called alpha');
    expect(taskA.calls).toEqual([{ name: 'alpha', arguments: { query: 'ok' } }]);

    const ungranted = await bridge.callTool('beta', {}, { callId: 'a-2' });
    expect(ungranted.isError).toBe(true);
    expect(ungranted.errorCode).toBe('permission_denied');
    expect(taskA.calls).toHaveLength(1);

    const crossTask = await bridge.callTool('alpha', {}, { taskId: 'task-b' });
    expect(crossTask.isError).toBe(true);
    expect(crossTask.errorCode).toBe('unauthorized');
    await expect(bridge.listTools({ taskId: 'task-b' })).rejects.toMatchObject({
      code: 'unauthorized',
    });
    expect(taskB.calls).toEqual([]);
    expect(endpoint.transportRequests).toHaveLength(1);
    expect(endpoint.transportRequests[0]).toMatchObject({
      taskId: 'task-a',
      token: 'token-a',
    });
    expect(JSON.stringify(bridge.state)).not.toContain('token-a');
    await bridge.end();
  });

  test('does not execute another task tool when it is absent from the task endpoint catalog', async () => {
    const taskA = makeTask('task-a', [{ name: 'alpha' }]);
    const taskB = makeTask('task-b', [{ name: 'beta' }]);
    const endpoint = createEndpoint([taskA, taskB], { 'token-a': 'task-a', 'token-b': 'task-b' });
    const bridge = new TaskMcpBridge({
      taskId: 'task-a',
      token: 'token-a',
      transportFactory: endpoint.factory,
      timers: manualTimers().timers,
    });
    await bridge.listTools();
    const result = await bridge.callTool('beta', {});
    expect(result.isError).toBe(true);
    expect(result.content).toContain('tool not granted');
    expect(taskA.calls).toEqual([]);
    expect(taskB.calls).toEqual([]);
    await bridge.end();
  });

  test('cross-task calls are rejected at the stdio bridge boundary', async () => {
    const taskA = makeTask('task-a', [{ name: 'alpha' }]);
    const taskB = makeTask('task-b', [{ name: 'beta' }]);
    const endpoint = createEndpoint([taskA, taskB], { 'token-a': 'task-a', 'token-b': 'task-b' });
    const [harnessTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const bridge = createStdioTaskMcpBridge({
      taskId: 'task-a',
      token: 'token-a',
      transportFactory: endpoint.factory,
      grantedTools: ['alpha'],
      timers: manualTimers().timers,
      serverTransport,
    });
    await bridge.start();
    const harness = new Client({ name: 'fake-harness', version: '1.0.0' }, { capabilities: {} });
    await harness.connect(harnessTransport);
    const listed = await harness.listTools();
    expect(listed.tools.map((tool) => tool.name)).toEqual(['alpha']);
    const normal = await harness.callTool({ name: 'alpha', arguments: { q: 'one' } });
    expect(normal.isError).toBeUndefined();
    expect(taskA.calls).toHaveLength(1);

    await expect(
      harness.callTool({
        name: 'alpha',
        arguments: {},
        _meta: { taskId: 'task-b' },
      }),
    ).rejects.toThrow(/cross-task|unauthorized/i);
    await expect(harness.listTools({ _meta: { taskId: 'task-b' } })).rejects.toThrow(
      /cross-task|unauthorized/i,
    );
    expect(taskA.calls).toHaveLength(1);
    expect(taskB.calls).toEqual([]);
    await bridge.end();
    await harness.close();
  });

  test('uses the default HTTP endpoint transport with the bearer token in a header, not the URL', async () => {
    const clock = manualTimers();
    const fetchCalls: Array<{ url: string; headers: Headers }> = [];
    const bridge = new TaskMcpBridge({
      taskId: 'task-a',
      token: 'bridge-token-value',
      endpointUrl: 'https://daemon.internal/internal/mcp',
      fetch: async (input, init) => {
        fetchCalls.push({
          url: String(input),
          headers: new Headers(init?.headers),
        });
        return new Response('unauthorized', {
          status: 401,
          headers: { 'content-type': 'text/plain' },
        });
      },
      callTimeoutMs: 60_000,
      timers: clock.timers,
    });
    await expect(bridge.listTools()).rejects.toMatchObject({ code: 'tool_unavailable' });
    expect(fetchCalls.length).toBeGreaterThan(0);
    expect(fetchCalls[0]?.url).toBe('https://daemon.internal/internal/mcp');
    expect(fetchCalls[0]?.headers.get('authorization')).toBe('Bearer bridge-token-value');
    expect(fetchCalls[0]?.url).not.toContain('bridge-token-value');
    await bridge.end();
    expect(clock.pendingCount()).toBe(0);
  });
});

describe('TaskMcpBridge revocation and cleanup', () => {
  test('end revokes the per-task token once, closes the connection and rejects later calls', async () => {
    const taskA = makeTask('task-a', [{ name: 'alpha' }]);
    const endpoint = createEndpoint([taskA], { 'token-a': 'task-a' });
    const revoked: Array<{ taskId: string; token: string }> = [];
    const bridge = new TaskMcpBridge({
      taskId: 'task-a',
      token: 'token-a',
      transportFactory: endpoint.factory,
      timers: manualTimers().timers,
      onRevoke: (taskId, token) => {
        revoked.push({ taskId, token });
        endpoint.revoke(token);
      },
    });
    await bridge.listTools();
    expect(revoked).toEqual([]);
    expect(endpoint.peers).toHaveLength(1);
    expect(endpoint.peers[0]?.closed).toBe(false);
    expect(endpoint.tokens.has('token-a')).toBe(true);

    await bridge.end();
    expect(revoked).toEqual([{ taskId: 'task-a', token: 'token-a' }]);
    expect(endpoint.tokens.has('token-a')).toBe(false);
    expect(endpoint.peers[0]?.closed).toBe(true);
    expect(bridge.state).toMatchObject({
      taskId: 'task-a',
      ended: true,
      connected: false,
      cachedToolCount: 0,
    });
    expect(bridge.isEnded).toBe(true);

    const afterEnd = await bridge.callTool('alpha', {});
    expect(afterEnd.isError).toBe(true);
    expect(afterEnd.errorCode).toBe('unauthorized');
    await expect(bridge.listTools()).rejects.toMatchObject({ code: 'unauthorized' });

    await bridge.end();
    expect(revoked).toHaveLength(1);
  });

  test('end cleans up both the stdio bridge server and the endpoint connection', async () => {
    const taskA = makeTask('task-a', [{ name: 'alpha' }]);
    const endpoint = createEndpoint([taskA], { 'token-a': 'task-a' });
    const [harnessTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const revoked: string[] = [];
    const bridge = createStdioTaskMcpBridge({
      taskId: 'task-a',
      token: 'token-a',
      transportFactory: endpoint.factory,
      timers: manualTimers().timers,
      serverTransport,
      onRevoke: (_taskId, token) => {
        revoked.push(token);
        endpoint.revoke(token);
      },
    });
    await bridge.start();
    const harness = new Client({ name: 'fake-harness', version: '1.0.0' }, { capabilities: {} });
    await harness.connect(harnessTransport);
    await harness.listTools();
    const call = await harness.callTool({ name: 'alpha', arguments: {} });
    expect(call.isError).toBeUndefined();
    expect(endpoint.peers[0]?.closed).toBe(false);

    await bridge.end();
    expect(revoked).toEqual(['token-a']);
    expect(endpoint.tokens.has('token-a')).toBe(false);
    expect(endpoint.peers[0]?.closed).toBe(true);
    expect(bridge.bridge.state.ended).toBe(true);
    await expect(harness.listTools()).rejects.toThrow();
    await harness.close();
  });

  test('reports revocation and cleanup failures instead of swallowing them', async () => {
    const taskA = makeTask('task-a', [{ name: 'alpha' }]);
    const endpoint = createEndpoint([taskA], { 'token-a': 'task-a' });
    const errors: Array<{ error: unknown; context: string }> = [];
    const bridge = new TaskMcpBridge({
      taskId: 'task-a',
      token: 'token-a',
      transportFactory: endpoint.factory,
      timers: manualTimers().timers,
      reportError: (error, context) => {
        errors.push({ error, context });
      },
      onRevoke: () => {
        throw new Error('revoke failed');
      },
    });
    await bridge.listTools();
    await bridge.end();
    expect(errors.some((entry) => entry.context.startsWith('mcp-bridge:revoke:'))).toBe(true);
    expect(bridge.state.ended).toBe(true);
  });

  test('rejects missing endpoint configuration and invalid arguments without implicit fallbacks', async () => {
    const bridge = new TaskMcpBridge({
      taskId: 'task-a',
      token: 'token-a',
      timers: manualTimers().timers,
    });
    await expect(bridge.listTools()).rejects.toMatchObject({ code: 'invalid_request' });
    const badArgs = await bridge.callTool('alpha', 'not-an-object' as unknown as never);
    expect(badArgs.isError).toBe(true);
    expect(badArgs.errorCode).toBe('invalid_request');
    await bridge.end();
  });
});
