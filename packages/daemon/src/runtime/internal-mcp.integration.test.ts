import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { createDaemonRuntime, type DaemonRuntime } from './composition.js';
import { createTaskToolkit } from '../llm/tools.js';
import { PROGRAM_TOOL_WIRE_NAMES } from '../llm/program-tools.js';

const dirs: string[] = [];
const runtimes: DaemonRuntime[] = [];

afterEach(async () => {
  await Promise.all(
    runtimes.splice(0).map(async (runtime) => {
      await runtime.stop().catch(() => undefined);
      await runtime.whenStopped().catch(() => undefined);
    }),
  );
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function startRuntime(): Promise<{
  runtime: DaemonRuntime;
  dataDir: string;
  httpBase: string;
}> {
  const dataDir = await mkdtemp(join(tmpdir(), 'ophinion-mcp-http-'));
  dirs.push(dataDir);
  const runtime = await createDaemonRuntime({
    dataDir,
    token: 'owner-runtime-token-sentinel',
    endpoint: join(dataDir, 'daemon.sock'),
    tcp: true,
    host: '127.0.0.1',
    port: 0,
  });
  runtimes.push(runtime);
  const address = await runtime.start();
  const url = new URL(address.url);
  if (url.protocol !== 'ws:') throw new Error('expected loopback ws address');
  return { runtime, dataDir, httpBase: `http://${url.host}` };
}

function jsonRpc(id: string, method: string, params?: Record<string, unknown>): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id,
    method,
    ...(params !== undefined ? { params } : {}),
  });
}

describe('runtime internal MCP HTTP endpoint', () => {
  test('serves internal MCP on a dedicated loopback listener when TCP is disabled', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ophinion-mcp-ipc-'));
    dirs.push(dataDir);
    const runtime = await createDaemonRuntime({
      dataDir,
      token: 'owner-runtime-token-sentinel',
      endpoint: join(dataDir, 'daemon.sock'),
      tcp: false,
    });
    runtimes.push(runtime);
    const address = await runtime.start();
    expect(address.url).toMatch(/^ws\+unix:\/\//);
    expect(address.port).toBe(0);
    expect(address.mcpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/internal\/mcp$/);
    if (!address.mcpUrl) throw new Error('missing dedicated MCP URL');
    const instance = JSON.parse(
      await readFile(join(dataDir, 'runtime', 'instance.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(instance).not.toHaveProperty('mcpUrl');
    expect(instance.endpoint).toMatchObject({ kind: 'unix' });
    expect(JSON.stringify(instance)).not.toContain('owner-runtime-token-sentinel');

    const controller = new AbortController();
    const toolkit = createTaskToolkit({
      registry: runtime.llm.toolRegistry,
      taskId: 'task-mcp-ipc',
      callerId: 'caller-mcp-ipc',
      workspaceId: null,
      signal: controller.signal,
      callerGrants: ['llm.generate', 'llm.tools'],
      grants: { coreTools: true },
      toolGroups: { enabled: true, groups: { web: false, core: true, plugin: false, mcp: false } },
    });
    const session = runtime.llm.taskMcpEndpoint.registerTask({
      taskId: 'task-mcp-ipc',
      toolkit,
      signal: controller.signal,
    });
    const headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${session.token}`,
    };
    const listed = await fetch(address.mcpUrl, {
      method: 'POST',
      headers,
      body: jsonRpc('1', 'tools/list'),
    });
    expect(listed.status).toBe(200);
    const listBody = (await listed.json()) as { result: { tools: Array<{ name: string }> } };
    expect(listBody.result.tools.map((tool) => tool.name)).toContain(PROGRAM_TOOL_WIRE_NAMES.graph);

    const unauthorized = await fetch(address.mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer wrong-token' },
      body: jsonRpc('2', 'tools/list'),
    });
    expect(unauthorized.status).toBe(401);
    const base = new URL(address.mcpUrl);
    const otherPath = await fetch(`${base.origin}/internal/other`, {
      method: 'POST',
      headers,
      body: jsonRpc('3', 'tools/list'),
    });
    expect(otherPath.status).toBe(404);
    const wrongMethod = await fetch(address.mcpUrl, { method: 'GET' });
    expect(wrongMethod.status).toBe(404);
    const oversized = await fetch(address.mcpUrl, {
      method: 'POST',
      headers,
      body: 'x'.repeat(1024 * 1024 + 1),
    });
    expect(oversized.status).toBe(413);

    runtime.llm.taskMcpEndpoint.endTask('task-mcp-ipc');
    const revoked = await fetch(address.mcpUrl, {
      method: 'POST',
      headers,
      body: jsonRpc('4', 'tools/list'),
    });
    expect(revoked.status).toBe(401);
    const log = await readFile(join(dataDir, 'runtime', 'daemon.log'), 'utf8').catch(() => '');
    expect(log).not.toContain(session.token);
    await runtime.stop();
    const afterStop = await fetch(address.mcpUrl, {
      method: 'POST',
      headers,
      body: jsonRpc('5', 'tools/list'),
    }).catch(() => null);
    expect(afterStop).toBeNull();
  });

  test('serves authenticated core program tools, rejects auth/path/size failures and keeps tokens out of logs', async () => {
    const { runtime, dataDir, httpBase } = await startRuntime();
    expect(runtime.address()?.mcpUrl).toBe(`${httpBase}/internal/mcp`);
    const controller = new AbortController();
    const toolkit = createTaskToolkit({
      registry: runtime.llm.toolRegistry,
      taskId: 'task-http-1',
      callerId: 'caller-http',
      workspaceId: null,
      signal: controller.signal,
      callerGrants: ['llm.generate', 'llm.tools'],
      grants: { coreTools: true },
      toolGroups: { enabled: true, groups: { web: false, core: true, plugin: false, mcp: false } },
    });
    expect(toolkit.entries().map((entry) => entry.wireName)).toEqual([
      PROGRAM_TOOL_WIRE_NAMES.check,
      PROGRAM_TOOL_WIRE_NAMES.apply,
      PROGRAM_TOOL_WIRE_NAMES.export,
      PROGRAM_TOOL_WIRE_NAMES.graph,
    ]);
    const session = runtime.llm.taskMcpEndpoint.registerTask({
      taskId: 'task-http-1',
      toolkit,
      signal: controller.signal,
    });
    const token = session.token;
    const endpoint = `${httpBase}/internal/mcp`;
    const headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    };

    const listed = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: jsonRpc('1', 'tools/list'),
    });
    expect(listed.status).toBe(200);
    expect(listed.headers.get('content-type')).toContain('application/json');
    const listBody = (await listed.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(listBody.result.tools.map((tool) => tool.name)).toContain(PROGRAM_TOOL_WIRE_NAMES.check);

    const called = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: jsonRpc('2', 'tools/call', {
        name: PROGRAM_TOOL_WIRE_NAMES.graph,
        arguments: {},
      }),
    });
    expect(called.status).toBe(200);
    const callBody = (await called.json()) as {
      result: { content: Array<{ type: string; text: string }>; isError: boolean };
    };
    expect(callBody.result.isError).toBe(false);
    expect(JSON.parse(callBody.result.content[0]?.text ?? '{}')).toMatchObject({
      ok: true,
      concepts: [],
      count: 0,
    });

    const unauthorized = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer wrong-token' },
      body: jsonRpc('3', 'tools/list'),
    });
    expect(unauthorized.status).toBe(401);
    const missing = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: jsonRpc('4', 'tools/list'),
    });
    expect(missing.status).toBe(401);

    const otherPath = await fetch(`${httpBase}/internal/other`, {
      method: 'POST',
      headers,
      body: jsonRpc('5', 'tools/list'),
    });
    expect(otherPath.status).toBe(404);
    const wrongMethod = await fetch(endpoint, {
      method: 'GET',
      headers,
    });
    expect(wrongMethod.status).toBe(404);

    const oversized = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: 'x'.repeat(1024 * 1024 + 1),
    });
    expect(oversized.status).toBe(413);

    runtime.llm.taskMcpEndpoint.endTask('task-http-1');
    const revoked = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: jsonRpc('6', 'tools/list'),
    });
    expect(revoked.status).toBe(401);

    const log = await readFile(join(dataDir, 'runtime', 'daemon.log'), 'utf8').catch(() => '');
    expect(log).not.toContain(token);
    expect(log).not.toContain('owner-runtime-token-sentinel');
    await runtime.stop();
    const afterStop = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: jsonRpc('7', 'tools/list'),
    }).catch(() => null);
    expect(afterStop === null || afterStop.status === 404).toBe(true);
  });
});
