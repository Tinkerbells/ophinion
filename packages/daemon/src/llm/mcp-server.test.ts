import { describe, expect, test } from 'vitest';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import type {
  JsonSchema,
  JsonValue,
  ToolGroupsSettings,
  ToolPolicy,
  ToolResult,
} from '@ophinion/protocol/llm';
import {
  TaskMcpEndpoint,
  createTaskMcpEndpoint,
  type McpHttpResponse,
  type McpJsonRpcResponse,
  type TaskMcpPermissionContext,
  type TaskMcpPermissionRequest,
  type ToolPermissionDecision,
} from './mcp-server.js';
import {
  narrowTutorToolNames,
  TUTOR_DISCOVERY_TOOL_NAMES,
  TUTOR_TOOL_NAMES,
  tutorToolWireAlias,
} from './grants.js';
import { TaskMcpTokenRegistry } from './token-registry.js';
import {
  TaskToolkit,
  ToolRegistry,
  ToolRegistryError,
  createTaskToolkit,
  type ToolRegistration,
} from './tools.js';

const allGroups: ToolGroupsSettings = {
  enabled: true,
  groups: { web: true, core: true, plugin: true, mcp: true },
};

const querySchema: JsonSchema = {
  type: 'object',
  properties: { query: { type: 'string' } },
  required: ['query'],
  additionalProperties: false,
};

const noArgsSchema: JsonSchema = {
  type: 'object',
  properties: {},
  additionalProperties: false,
};

function coreTool(
  name: string,
  execute: ToolRegistration['execute'],
  inputSchema: JsonSchema = querySchema,
): ToolRegistration {
  return {
    owner: { kind: 'core' },
    name,
    description: `Core tool ${name}`,
    group: 'core',
    scope: 'task',
    category: 'other',
    requiredGrant: 'core',
    inputSchema,
    execute,
  };
}

function buildToolkit(
  registry: ToolRegistry,
  overrides: Partial<ConstructorParameters<typeof TaskToolkit>[0]> = {},
): TaskToolkit {
  return createTaskToolkit({
    registry,
    taskId: 'task-1',
    callerId: 'caller-1',
    workspaceId: 'ws-1',
    signal: new AbortController().signal,
    callerGrants: ['llm.generate', 'llm.tools'],
    grants: { coreTools: true },
    toolGroups: allGroups,
    ...overrides,
  });
}

function firstText(result: CallToolResult): string {
  const entry = result.content[0];
  if (!entry || entry.type !== 'text') throw new Error('expected text content');
  return entry.text;
}

function successResult(body: McpJsonRpcResponse): unknown {
  if ('error' in body) throw new Error(`unexpected rpc error: ${body.error.message}`);
  return body.result;
}

function rpcErrorCode(body: McpJsonRpcResponse): number {
  if (!('error' in body)) throw new Error('expected rpc error');
  return body.error.code;
}

async function rpc(
  endpoint: TaskMcpEndpoint,
  token: string | undefined,
  method: string,
  params?: Record<string, unknown>,
  id: string | number = 'rpc-1',
  options?: { expectedTaskId?: string },
): Promise<McpHttpResponse> {
  return endpoint.handleRequest(
    {
      ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
      body: {
        jsonrpc: '2.0',
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      },
    },
    options,
  );
}

async function callToolHttp(
  endpoint: TaskMcpEndpoint,
  token: string,
  name: string,
  args: JsonValue,
  id: string | number = 'call-1',
): Promise<CallToolResult> {
  const response = await rpc(endpoint, token, 'tools/call', { name, arguments: args }, id);
  expect(response.status).toBe(200);
  return successResult(response.body) as CallToolResult;
}

describe('TaskMcpEndpoint in-process MCP round trip', () => {
  test('lists task tools with metadata and executes calls, validation errors, truncation and images', async () => {
    const registry = new ToolRegistry();
    registry.register(
      coreTool('echo', (input) => ({ content: `echo:${(input as { query: string }).query}` })),
    );
    registry.register(coreTool('big', () => ({ content: 'x'.repeat(500) }), noArgsSchema));
    registry.register(
      coreTool(
        'image',
        () => ({
          content: 'picture',
          image: { dataBase64: 'AAAA', mimeType: 'image/png' },
        }),
        noArgsSchema,
      ),
    );
    const controller = new AbortController();
    const toolkit = buildToolkit(registry, {
      signal: controller.signal,
      resultCapBytes: 64,
      toolTimeoutMs: 1_000,
    });
    const tokens = new TaskMcpTokenRegistry();
    const endpoint = new TaskMcpEndpoint({ tokenRegistry: tokens });
    const registered = endpoint.registerTask({
      taskId: 'task-1',
      toolkit,
      signal: controller.signal,
    });
    expect(registered.taskId).toBe('task-1');
    expect(tokens.resolve(registered.token)).toBe('task-1');

    const connection = await endpoint.connectInProcessClient('task-1');
    try {
      const listed = await connection.client.listTools();
      expect(listed.tools.map((tool) => tool.name)).toEqual(
        toolkit.definitions().map((definition) => definition.name),
      );
      const echo = listed.tools.find((tool) => tool.name === 'core_echo') as Tool | undefined;
      expect(echo).toBeDefined();
      expect(echo?.inputSchema.type).toBe('object');
      expect(echo?._meta).toEqual({
        ophinion: {
          source: { kind: 'core' },
          group: 'core',
          category: 'other',
          requiredGrant: 'core',
        },
      });

      const called = await connection.client.callTool({
        name: 'core_echo',
        arguments: { query: 'hello' },
      });
      expect(called.isError).toBe(false);
      expect(firstText(called as CallToolResult)).toBe('echo:hello');

      const invalid = await connection.client.callTool({
        name: 'core_echo',
        arguments: { query: 7 },
      });
      expect(invalid.isError).toBe(true);
      expect(firstText(invalid as CallToolResult)).toContain('[invalid_request]');

      const unknown = await connection.client.callTool({ name: 'missing', arguments: {} });
      expect(unknown.isError).toBe(true);
      expect(firstText(unknown as CallToolResult)).toContain('[not_found]');

      const big = await connection.client.callTool({ name: 'core_big', arguments: {} });
      expect(big.isError).toBe(false);
      expect(firstText(big as CallToolResult)).toContain('[truncated: output exceeded 64 bytes]');
      expect((big as CallToolResult)._meta).toEqual({ ophinion: { truncated: true } });

      const image = await connection.client.callTool({ name: 'core_image', arguments: {} });
      expect(image.isError).toBe(false);
      const imageEntry = (image as CallToolResult).content.find((entry) => entry.type === 'image');
      expect(imageEntry).toBeDefined();
      if (imageEntry && imageEntry.type === 'image') {
        expect(imageEntry.data).toBe('AAAA');
        expect(imageEntry.mimeType).toBe('image/png');
      }
    } finally {
      await connection.close();
    }
    expect(endpoint.endTask('task-1')).toBe(true);
    expect(endpoint.hasTask('task-1')).toBe(false);
    expect(toolkit.isCleared).toBe(true);
    expect(tokens.resolve(registered.token)).toBeNull();
  });
});

describe('TaskMcpEndpoint extended tutor discovery', () => {
  test('isolated task MCP lists exact extended tutor tools and revokes after discovery', async () => {
    const extended = [...TUTOR_TOOL_NAMES, ...TUTOR_DISCOVERY_TOOL_NAMES];
    const allowed = narrowTutorToolNames([true, extended]);
    expect(allowed).toEqual(extended);
    const registry = new ToolRegistry();
    for (const name of allowed) {
      registry.register(coreTool(name, () => ({ content: `ran:${name}` }), noArgsSchema));
    }
    let authorized = true;
    const controller = new AbortController();
    const toolkit = buildToolkit(registry, {
      taskId: 'tutor-task',
      signal: controller.signal,
      grants: { coreTools: allowed },
      toolPolicy: {
        coreTools: allowed,
        preapproved: allowed.map((name) => ({ kind: 'tool' as const, name })),
        unmatched: 'deny',
      },
      providerCapabilities: { toolCategories: ['other'] },
      authorizationCheck: () => authorized,
    });
    const tokens = new TaskMcpTokenRegistry();
    const endpoint = new TaskMcpEndpoint({ tokenRegistry: tokens });
    const { token } = endpoint.registerTask({
      taskId: 'tutor-task',
      toolkit,
      signal: controller.signal,
    });
    const listed = await rpc(endpoint, token, 'tools/list');
    expect(listed.status).toBe(200);
    const tools = successResult(listed.body) as { tools: Tool[] };
    expect(tools.tools.map((tool) => tool.name)).toEqual(allowed.map(tutorToolWireAlias));

    const called = await callToolHttp(endpoint, token, 'core_ui_search', {});
    expect(called.isError).toBe(false);
    expect(firstText(called)).toBe('ran:ui.search');

    authorized = false;
    const afterRevocation = await rpc(endpoint, token, 'tools/list');
    expect(afterRevocation.status).toBe(200);
    expect((successResult(afterRevocation.body) as { tools: Tool[] }).tools).toEqual([]);
    const denied = await callToolHttp(endpoint, token, 'core_ui_describe', {});
    expect(denied.isError).toBe(true);
    expect(firstText(denied)).toContain('[unauthorized]');
  });
});

describe('TaskMcpEndpoint HTTP handler seam', () => {
  test('rejects missing, malformed, unknown, foreign and revoked tokens with unauthorized', async () => {
    const registryOne = new ToolRegistry();
    registryOne.register(coreTool('one', () => ({ content: 'one' })));
    const registryTwo = new ToolRegistry();
    registryTwo.register(coreTool('two', () => ({ content: 'two' })));
    const tokens = new TaskMcpTokenRegistry();
    const endpoint = createTaskMcpEndpoint({ tokenRegistry: tokens });
    const signalOne = new AbortController().signal;
    const signalTwo = new AbortController().signal;
    const toolkitOne = buildToolkit(registryOne, { taskId: 'task-1', signal: signalOne });
    const toolkitTwo = buildToolkit(registryTwo, { taskId: 'task-2', signal: signalTwo });
    const one = endpoint.registerTask({ taskId: 'task-1', toolkit: toolkitOne, signal: signalOne });
    const two = endpoint.registerTask({ taskId: 'task-2', toolkit: toolkitTwo, signal: signalTwo });

    const missing = await rpc(endpoint, undefined, 'tools/list');
    expect(missing.status).toBe(401);
    expect(rpcErrorCode(missing.body)).toBe(-32000);
    expect(await rpc(endpoint, 'unknown-token', 'tools/list')).toMatchObject({ status: 401 });
    const basic = await endpoint.handleRequest({
      authorization: 'Basic abc',
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    expect(basic.status).toBe(401);

    const foreign = await rpc(endpoint, one.token, 'tools/list', undefined, 'rpc-1', {
      expectedTaskId: 'task-2',
    });
    expect(foreign.status).toBe(401);
    const foreignTwo = await rpc(endpoint, two.token, 'tools/list', undefined, 'rpc-2', {
      expectedTaskId: 'task-1',
    });
    expect(foreignTwo.status).toBe(401);

    const listOne = await rpc(endpoint, one.token, 'tools/list', undefined, 'rpc-3');
    expect(listOne.status).toBe(200);
    const resultOne = successResult(listOne.body) as { tools: Tool[] };
    expect(resultOne.tools.map((tool) => tool.name)).toEqual(['core_one']);
    const listTwo = await rpc(endpoint, two.token, 'tools/list', undefined, 'rpc-4');
    const resultTwo = successResult(listTwo.body) as { tools: Tool[] };
    expect(resultTwo.tools.map((tool) => tool.name)).toEqual(['core_two']);

    expect(endpoint.endTask('task-1')).toBe(true);
    expect(endpoint.endTask('task-1')).toBe(false);
    expect(toolkitOne.isCleared).toBe(true);
    expect(tokens.resolve(one.token)).toBeNull();
    expect((await rpc(endpoint, one.token, 'tools/list')).status).toBe(401);
    const stillTwo = await rpc(endpoint, two.token, 'tools/list');
    expect(stillTwo.status).toBe(200);
    endpoint.endAll();
    expect(endpoint.activeCount).toBe(0);
    expect((await rpc(endpoint, two.token, 'tools/list')).status).toBe(401);
  });

  test('handshakes initialize and notifications over authenticated HTTP with standard tools capabilities', async () => {
    const registry = new ToolRegistry();
    registry.register(coreTool('echo', () => ({ content: 'ok' })));
    const controller = new AbortController();
    const toolkit = buildToolkit(registry, { signal: controller.signal });
    const tokens = new TaskMcpTokenRegistry();
    const endpoint = new TaskMcpEndpoint({ tokenRegistry: tokens });
    const { token } = endpoint.registerTask({
      taskId: 'task-1',
      toolkit,
      signal: controller.signal,
    });

    const initialize = await rpc(
      endpoint,
      token,
      'initialize',
      {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'omp-coding-agent', version: '1.0.0' },
      },
      'init-1',
    );
    expect(initialize.status).toBe(200);
    expect(successResult(initialize.body)).toEqual({
      protocolVersion: '2025-11-25',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'ophinion-task-tools', version: '1.0.0' },
    });
    const discover = await rpc(endpoint, token, 'server/discover', { _meta: {} }, 'discover-1');
    expect(discover.status).toBe(200);
    expect(rpcErrorCode(discover.body)).toBe(-32601);

    const initialized = await endpoint.handleRequest({
      authorization: `Bearer ${token}`,
      body: { jsonrpc: '2.0', method: 'notifications/initialized' },
    });
    expect(initialized.status).toBe(202);
    expect(successResult(initialized.body)).toEqual({});

    const unauthorized = await endpoint.handleRequest({
      body: { jsonrpc: '2.0', id: 'init-unauth', method: 'initialize', params: {} },
    });
    expect(unauthorized.status).toBe(401);
    const badVersion = await rpc(endpoint, token, 'initialize', { protocolVersion: 5 }, 'init-2');
    expect(badVersion.status).toBe(200);
    expect(rpcErrorCode(badVersion.body)).toBe(-32602);

    const listed = await rpc(endpoint, token, 'tools/list', undefined, 'list-after-init');
    expect(listed.status).toBe(200);
    const result = successResult(listed.body) as { tools: Tool[] };
    expect(result.tools.map((tool) => tool.name)).toEqual(['core_echo']);
  });

  test('rejects malformed requests with bounded JSON-RPC errors and keeps the session usable', async () => {
    const registry = new ToolRegistry();
    registry.register(coreTool('echo', () => ({ content: 'ok' })));
    const controller = new AbortController();
    const toolkit = buildToolkit(registry, { signal: controller.signal });
    const tokens = new TaskMcpTokenRegistry();
    const endpoint = new TaskMcpEndpoint({ tokenRegistry: tokens });
    const { token } = endpoint.registerTask({
      taskId: 'task-1',
      toolkit,
      signal: controller.signal,
    });
    const auth = `Bearer ${token}`;

    const parseError = await endpoint.handleRequest({ authorization: auth, body: 'not json' });
    expect(parseError.status).toBe(400);
    expect(rpcErrorCode(parseError.body)).toBe(-32700);

    const notObject = await endpoint.handleRequest({ authorization: auth, body: [] });
    expect(notObject.status).toBe(400);
    expect(rpcErrorCode(notObject.body)).toBe(-32600);

    const missingId = await endpoint.handleRequest({
      authorization: auth,
      body: { jsonrpc: '2.0', method: 'tools/list' },
    });
    expect(missingId.status).toBe(400);
    expect(rpcErrorCode(missingId.body)).toBe(-32600);

    const badJsonrpc = await endpoint.handleRequest({
      authorization: auth,
      body: { jsonrpc: '1.0', id: 1, method: 'tools/list' },
    });
    expect(badJsonrpc.status).toBe(400);
    expect(rpcErrorCode(badJsonrpc.body)).toBe(-32600);

    const unsupported = await rpc(endpoint, token, 'resources/list');
    expect(unsupported.status).toBe(200);
    expect(rpcErrorCode(unsupported.body)).toBe(-32601);

    const badCursor = await rpc(endpoint, token, 'tools/list', { cursor: 5 });
    expect(badCursor.status).toBe(200);
    expect(rpcErrorCode(badCursor.body)).toBe(-32602);

    const missingName = await rpc(endpoint, token, 'tools/call', { arguments: {} });
    expect(missingName.status).toBe(200);
    expect(rpcErrorCode(missingName.body)).toBe(-32602);

    const badArguments = await rpc(endpoint, token, 'tools/call', {
      name: 'core_echo',
      arguments: [],
    });
    expect(badArguments.status).toBe(200);
    expect(rpcErrorCode(badArguments.body)).toBe(-32602);

    let deep: Record<string, unknown> = { value: 'x' };
    for (let depth = 0; depth < 20; depth += 1) deep = { nested: deep };
    const tooDeep = await rpc(endpoint, token, 'tools/call', {
      name: 'core_echo',
      arguments: deep,
    });
    expect(tooDeep.status).toBe(200);
    expect(rpcErrorCode(tooDeep.body)).toBe(-32602);

    const stillWorks = await callToolHttp(endpoint, token, 'core_echo', { query: 'x' });
    expect(stillWorks.isError).toBe(false);
    expect(firstText(stillWorks)).toBe('ok');
  });

  test('maps tool execution failures to bounded results without leaking internals', async () => {
    const registry = new ToolRegistry();
    registry.register(
      coreTool('fail', () => {
        throw new Error('/etc/shadow: secret failure');
      }),
    );
    const controller = new AbortController();
    const toolkit = buildToolkit(registry, { signal: controller.signal });
    const tokens = new TaskMcpTokenRegistry();
    const endpoint = new TaskMcpEndpoint({ tokenRegistry: tokens });
    const { token } = endpoint.registerTask({
      taskId: 'task-1',
      toolkit,
      signal: controller.signal,
    });
    const result = await callToolHttp(endpoint, token, 'core_fail', { query: 'x' });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toBe('[internal] Tool execution failed');
    expect(firstText(result)).not.toContain('/etc/shadow');
  });

  test('bounds session registration and validates ownership and signal state', () => {
    const registry = new ToolRegistry();
    registry.register(coreTool('echo', () => ({ content: 'ok' })));
    const tokens = new TaskMcpTokenRegistry();
    const endpoint = new TaskMcpEndpoint({ tokenRegistry: tokens, maxSessions: 1 });
    const controllerOne = new AbortController();
    const toolkitOne = buildToolkit(registry, { taskId: 'task-1', signal: controllerOne.signal });
    endpoint.registerTask({
      taskId: 'task-1',
      toolkit: toolkitOne,
      signal: controllerOne.signal,
    });
    const controllerTwo = new AbortController();
    const toolkitTwo = buildToolkit(registry, { taskId: 'task-2', signal: controllerTwo.signal });
    expect(() =>
      endpoint.registerTask({
        taskId: 'task-2',
        toolkit: toolkitTwo,
        signal: controllerTwo.signal,
      }),
    ).toThrow(ToolRegistryError);
    expect(() =>
      endpoint.registerTask({
        taskId: 'task-1',
        toolkit: toolkitOne,
        signal: controllerOne.signal,
      }),
    ).toThrow(/already registered/i);
    const toolkitWrong = buildToolkit(registry, { taskId: 'other', signal: controllerTwo.signal });
    expect(() =>
      endpoint.registerTask({
        taskId: 'task-2',
        toolkit: toolkitWrong,
        signal: controllerTwo.signal,
      }),
    ).toThrow(/belong/i);
    const aborted = new AbortController();
    aborted.abort();
    const toolkitAborted = buildToolkit(registry, {
      taskId: 'task-3',
      signal: aborted.signal,
    });
    expect(() =>
      endpoint.registerTask({
        taskId: 'task-3',
        toolkit: toolkitAborted,
        signal: aborted.signal,
      }),
    ).toThrow(/aborted/i);
    endpoint.endTask('task-1');
    const registered = endpoint.registerTask({
      taskId: 'task-2',
      toolkit: toolkitTwo,
      signal: controllerTwo.signal,
    });
    expect(registered.taskId).toBe('task-2');
  });
});

describe('TaskMcpEndpoint permission policy, deadlines and cleanup', () => {
  test('allows preapproved tools and denies unmatched tools under deny policy with non-blank messages', async () => {
    const registry = new ToolRegistry();
    let slowCalls = 0;
    let blankPolicyCalls = 0;
    registry.register(coreTool('echo', () => ({ content: 'echoed' })));
    registry.register(
      coreTool('slow', () => {
        slowCalls += 1;
        return { content: 'slow' };
      }),
    );
    registry.register(
      coreTool('blank', () => {
        blankPolicyCalls += 1;
        return { content: 'blank' };
      }),
    );
    const policy: ToolPolicy = {
      preapproved: [{ kind: 'tool', name: 'core_echo' }],
      unmatched: 'deny',
      denyMessage: 'Not allowed by policy.',
    };
    const controller = new AbortController();
    const toolkit = buildToolkit(registry, { signal: controller.signal, toolPolicy: policy });
    const tokens = new TaskMcpTokenRegistry();
    const endpoint = new TaskMcpEndpoint({ tokenRegistry: tokens });
    const { token } = endpoint.registerTask({
      taskId: 'task-1',
      toolkit,
      signal: controller.signal,
    });
    const allowed = await callToolHttp(endpoint, token, 'core_echo', { query: 'a' });
    expect(allowed.isError).toBe(false);
    const denied = await callToolHttp(endpoint, token, 'core_slow', { query: 'a' });
    expect(denied.isError).toBe(true);
    expect(firstText(denied)).toBe('[permission_denied] Not allowed by policy.');
    expect(slowCalls).toBe(0);

    const blankPolicy: ToolPolicy = {
      preapproved: [],
      unmatched: 'deny',
      denyMessage: '   ',
    };
    const blankController = new AbortController();
    const blankToolkit = buildToolkit(registry, {
      taskId: 'task-2',
      signal: blankController.signal,
      toolPolicy: blankPolicy,
    });
    const blank = endpoint.registerTask({
      taskId: 'task-2',
      toolkit: blankToolkit,
      signal: blankController.signal,
    });
    const blankDenied = await callToolHttp(endpoint, blank.token, 'core_blank', { query: 'a' });
    expect(blankDenied.isError).toBe(true);
    expect(firstText(blankDenied).trim().length).toBeGreaterThan(0);
    expect(blankPolicyCalls).toBe(0);
  });

  test('pauses on ask policy and uses the permission callback for allow, deny and failures', async () => {
    const registry = new ToolRegistry();
    let executions = 0;
    registry.register(
      coreTool('echo', (input) => {
        executions += 1;
        return { content: `echo:${(input as { query: string }).query}` };
      }),
    );
    const policy: ToolPolicy = {
      preapproved: [],
      unmatched: 'ask',
      denyMessage: 'Ignored for ask.',
    };
    const tokens = new TaskMcpTokenRegistry();
    const endpoint = new TaskMcpEndpoint({ tokenRegistry: tokens });
    let mode: 'allow' | 'deny' | 'blank' | 'throw' = 'allow';
    let captured: TaskMcpPermissionRequest | undefined;
    let capturedContext: TaskMcpPermissionContext | undefined;
    const controller = new AbortController();
    const toolkit = buildToolkit(registry, { signal: controller.signal, toolPolicy: policy });
    const deadlineAt = Date.now() + 5_000;
    const { token } = endpoint.registerTask({
      taskId: 'task-1',
      toolkit,
      signal: controller.signal,
      deadlineAt,
      requestPermission: async (request, context) => {
        captured = request;
        capturedContext = context;
        if (mode === 'throw') throw new Error('permission engine offline');
        if (mode === 'allow') return { allow: true } satisfies ToolPermissionDecision;
        if (mode === 'blank')
          return { allow: false, message: '  ' } satisfies ToolPermissionDecision;
        return { allow: false, message: 'User denied this call.' } satisfies ToolPermissionDecision;
      },
    });

    const allowed = await callToolHttp(endpoint, token, 'core_echo', { query: 'yes' });
    expect(allowed.isError).toBe(false);
    expect(firstText(allowed)).toBe('echo:yes');
    expect(executions).toBe(1);
    expect(captured).toMatchObject({
      taskId: 'task-1',
      callerId: 'caller-1',
      wireName: 'core_echo',
      source: { kind: 'core' },
      group: 'core',
      category: 'other',
      requiredGrant: 'core',
      arguments: { query: 'yes' },
    });
    expect(captured?.tool.name).toBe('core_echo');
    expect(capturedContext?.deadlineAt).toBe(deadlineAt);
    expect(capturedContext?.signal.aborted).toBe(false);

    mode = 'deny';
    const denied = await callToolHttp(endpoint, token, 'core_echo', { query: 'no' });
    expect(denied.isError).toBe(true);
    expect(firstText(denied)).toBe('[permission_denied] User denied this call.');
    expect(executions).toBe(1);

    mode = 'blank';
    const blank = await callToolHttp(endpoint, token, 'core_echo', { query: 'no' });
    expect(blank.isError).toBe(true);
    expect(firstText(blank)).toBe('[permission_denied] Tool call denied');

    mode = 'throw';
    const failed = await callToolHttp(endpoint, token, 'core_echo', { query: 'no' });
    expect(failed.isError).toBe(true);
    expect(firstText(failed)).toBe('[internal] Permission check failed');
    expect(executions).toBe(1);
  });

  test('denies ask policy when no permission callback exists', async () => {
    const registry = new ToolRegistry();
    let calls = 0;
    registry.register(
      coreTool('echo', () => {
        calls += 1;
        return { content: 'x' };
      }),
    );
    const controller = new AbortController();
    const toolkit = buildToolkit(registry, {
      signal: controller.signal,
      toolPolicy: { preapproved: [], unmatched: 'ask' },
    });
    const tokens = new TaskMcpTokenRegistry();
    const endpoint = new TaskMcpEndpoint({ tokenRegistry: tokens });
    const { token } = endpoint.registerTask({
      taskId: 'task-1',
      toolkit,
      signal: controller.signal,
    });
    const result = await callToolHttp(endpoint, token, 'core_echo', { query: 'a' });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain('[permission_denied]');
    expect(firstText(result).trim().length).toBeGreaterThan(0);
    expect(calls).toBe(0);
  });

  test('enforces task deadlines before, during permission waits and during tool execution', async () => {
    const registry = new ToolRegistry();
    let executions = 0;
    let observedAbort: AbortSignal | undefined;
    registry.register(coreTool('echo', () => ({ content: 'ok' })));
    registry.register(
      coreTool('slow', async (_input, context) => {
        executions += 1;
        observedAbort = context.signal;
        await new Promise<void>((_resolve, reject) => {
          context.signal.addEventListener('abort', () => reject(new Error('aborted')));
        });
        return { content: 'late' };
      }),
    );

    const expiredController = new AbortController();
    const expiredToolkit = buildToolkit(registry, {
      taskId: 'task-expired',
      signal: expiredController.signal,
    });
    const tokens = new TaskMcpTokenRegistry();
    const endpoint = new TaskMcpEndpoint({ tokenRegistry: tokens });
    const expired = endpoint.registerTask({
      taskId: 'task-expired',
      toolkit: expiredToolkit,
      signal: expiredController.signal,
      deadlineAt: Date.now() - 1,
    });
    const expiredResult = await callToolHttp(endpoint, expired.token, 'core_echo', { query: 'a' });
    expect(expiredResult.isError).toBe(true);
    expect(firstText(expiredResult)).toContain('[tool_timeout]');

    const waitController = new AbortController();
    const waitToolkit = buildToolkit(registry, {
      taskId: 'task-wait',
      signal: waitController.signal,
      toolPolicy: { preapproved: [], unmatched: 'ask' },
    });
    const wait = endpoint.registerTask({
      taskId: 'task-wait',
      toolkit: waitToolkit,
      signal: waitController.signal,
      deadlineAt: Date.now() + 25,
      requestPermission: async () => {
        await new Promise<void>(() => {});
        return { allow: true };
      },
    });
    const waitResult = await callToolHttp(endpoint, wait.token, 'core_echo', { query: 'a' });
    expect(waitResult.isError).toBe(true);
    expect(firstText(waitResult)).toContain('[tool_timeout]');

    const activeController = new AbortController();
    const activeToolkit = buildToolkit(registry, {
      taskId: 'task-active',
      signal: activeController.signal,
      toolTimeoutMs: 5_000,
    });
    const active = endpoint.registerTask({
      taskId: 'task-active',
      toolkit: activeToolkit,
      signal: activeController.signal,
      deadlineAt: Date.now() + 25,
    });
    const activeResult = await callToolHttp(endpoint, active.token, 'core_slow', { query: 'a' });
    expect(activeResult.isError).toBe(true);
    expect(firstText(activeResult)).toContain('[tool_timeout]');
    expect(executions).toBe(1);
    expect(observedAbort?.aborted).toBe(true);
  });

  test('task abort automatically revokes the token, clears the toolkit and rejects later calls', async () => {
    const registry = new ToolRegistry();
    registry.register(coreTool('echo', () => ({ content: 'ok' })));
    const controller = new AbortController();
    const toolkit = buildToolkit(registry, { signal: controller.signal });
    const tokens = new TaskMcpTokenRegistry();
    const endpoint = new TaskMcpEndpoint({ tokenRegistry: tokens });
    const { token } = endpoint.registerTask({
      taskId: 'task-1',
      toolkit,
      signal: controller.signal,
    });
    expect(toolkit.isCleared).toBe(false);
    controller.abort();
    expect(endpoint.hasTask('task-1')).toBe(false);
    expect(endpoint.activeCount).toBe(0);
    expect(toolkit.isCleared).toBe(true);
    expect(tokens.resolve(token)).toBeNull();
    const rejected = await rpc(endpoint, token, 'tools/list');
    expect(rejected.status).toBe(401);
    const direct: ToolResult = await toolkit.execute({
      id: 'call-1',
      name: 'core_echo',
      arguments: { query: 'x' },
    });
    expect(direct).toMatchObject({ isError: true, errorCode: 'tool_unavailable' });
  });
});
