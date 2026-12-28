import { describe, expect, test, vi } from 'vitest';
import type { JsonValue, ToolGroupsSettings, ToolPolicy } from '@ophinion/protocol/llm';
import {
  PROGRAM_TOOL_NAMES,
  PROGRAM_TOOL_WIRE_NAMES,
  hasProgramAuthoringGrant,
  registerProgramAuthoringTools,
  type ProgramAuthoringLearning,
} from './program-tools.js';
import {
  TaskMcpEndpoint,
  type McpHttpResponse,
  type TaskMcpPermissionRequest,
} from './mcp-server.js';
import { TaskMcpTokenRegistry } from './token-registry.js';
import { ToolRegistry, createTaskToolkit } from './tools.js';

const enabledCoreGroups: ToolGroupsSettings = {
  enabled: true,
  groups: { web: false, core: true, plugin: false, mcp: false },
};

const validDocument = {
  schemaVersion: 1,
  program: 'frontend-interview',
  concepts: [
    {
      id: 'javascript-scope',
      title: 'Lexical scope',
      description: 'Explain how closures capture bindings.',
      topic: 'javascript',
      prerequisites: [],
    },
  ],
};

function createLearning(
  concepts: Array<{
    id: string;
    title: string;
    description?: string;
    topic: string;
    prerequisites: readonly string[];
  }> = [],
) {
  const commit = vi.fn(async () => ({ status: 'accepted' as const, syncId: 17 }));
  const learning: ProgramAuthoringLearning = {
    conceptViews: () => concepts,
    commitProgramIntent: commit,
  };
  return { learning, commit, concepts };
}

function registryWith(learning: ProgramAuthoringLearning): ToolRegistry {
  const registry = new ToolRegistry();
  registerProgramAuthoringTools(registry, { learning });
  return registry;
}

function textOf(result: { content: string }): Record<string, unknown> {
  return JSON.parse(result.content) as Record<string, unknown>;
}

function toolkitFor(
  registry: ToolRegistry,
  options: {
    grants?: { coreTools?: boolean | string[] };
    toolGroups?: ToolGroupsSettings;
    toolPolicy?: ToolPolicy;
  } = {},
) {
  return createTaskToolkit({
    registry,
    taskId: 'task-1',
    callerId: 'caller-1',
    workspaceId: 'ephemeral/abc',
    signal: new AbortController().signal,
    callerGrants: ['llm.generate', 'llm.tools'],
    grants: options.grants ?? { coreTools: true },
    toolGroups: options.toolGroups ?? enabledCoreGroups,
    ...(options.toolPolicy !== undefined ? { toolPolicy: options.toolPolicy } : {}),
  });
}

async function rpc(
  endpoint: TaskMcpEndpoint,
  token: string,
  method: string,
  params?: Record<string, unknown>,
): Promise<McpHttpResponse> {
  return endpoint.handleRequest({
    authorization: `Bearer ${token}`,
    body: { jsonrpc: '2.0', id: '1', method, ...(params !== undefined ? { params } : {}) },
  });
}

describe('program authoring core tools', () => {
  test('registers metadata, group, scope and schemas for all four tools', () => {
    const { learning } = createLearning();
    const registry = registryWith(learning);
    expect(registry.list().map((tool) => tool.name)).toEqual([
      PROGRAM_TOOL_NAMES.check,
      PROGRAM_TOOL_NAMES.apply,
      PROGRAM_TOOL_NAMES.export,
      PROGRAM_TOOL_NAMES.graph,
    ]);
    for (const tool of registry.list()) {
      expect(tool.owner).toEqual({ kind: 'core' });
      expect(tool.source).toEqual({ kind: 'core' });
      expect(tool.group).toBe('core');
      expect(tool.scope).toBe('program.authoring');
      expect(tool.category).toBe('other');
      expect(tool.requiredGrant).toBe('core');
      expect(tool.inputSchema.type).toBe('object');
    }
    const toolkit = toolkitFor(registry);
    expect(toolkit.entries().map((entry) => entry.wireName)).toEqual([
      PROGRAM_TOOL_WIRE_NAMES.check,
      PROGRAM_TOOL_WIRE_NAMES.apply,
      PROGRAM_TOOL_WIRE_NAMES.export,
      PROGRAM_TOOL_WIRE_NAMES.graph,
    ]);
  });

  test('check validates, diffs without mutation and reports diagnostics for invalid documents', async () => {
    const { learning, commit } = createLearning();
    const registry = registryWith(learning);
    const check = registry.get('core', PROGRAM_TOOL_NAMES.check);
    if (!check) throw new Error('missing check tool');

    const context = {
      taskId: 'task-1',
      callerId: 'caller-1',
      workspaceId: null,
      signal: new AbortController().signal,
      progress: () => undefined,
    };
    const ok = await check.execute({ document: validDocument }, context);
    expect(ok.isError).toBeUndefined();
    const okPayload = textOf(ok);
    expect(okPayload.ok).toBe(true);
    expect(okPayload.document).toMatchObject({ program: 'frontend-interview' });
    expect(okPayload.diff).toMatchObject({
      summary: { created: 1, updated: 0, unchanged: 0, prerequisitesChanged: 0 },
      created: ['javascript-scope'],
    });
    expect(commit).not.toHaveBeenCalled();

    const invalid = await check.execute(
      {
        document: {
          ...validDocument,
          concepts: [{ ...validDocument.concepts[0], prerequisites: ['missing'] }],
        },
      },
      context,
    );
    expect(invalid.isError).toBeUndefined();
    const invalidPayload = textOf(invalid);
    expect(invalidPayload.ok).toBe(false);
    expect(invalidPayload.diagnostics).toEqual([
      expect.objectContaining({ code: 'program.unresolved_prerequisite' }),
    ]);
    expect(commit).not.toHaveBeenCalled();

    const malformed = await check.execute({}, context);
    expect(malformed.isError).toBe(true);
  });

  test('apply returns summary and transaction, and refuses rejected applies', async () => {
    const { learning, commit } = createLearning();
    const registry = registryWith(learning);
    const apply = registry.get('core', PROGRAM_TOOL_NAMES.apply);
    if (!apply) throw new Error('missing apply tool');
    const context = {
      taskId: 'task-1',
      callerId: 'caller-1',
      workspaceId: null,
      signal: new AbortController().signal,
      progress: () => undefined,
    };

    const accepted = await apply.execute({ document: validDocument }, context);
    expect(accepted.isError).toBeUndefined();
    const acceptedPayload = textOf(accepted);
    expect(acceptedPayload).toMatchObject({
      ok: true,
      summary: { created: 1, updated: 0, unchanged: 0, prerequisitesChanged: 0 },
      transaction: { status: 'accepted', syncId: 17 },
    });
    expect(commit).toHaveBeenCalledWith({
      kind: 'applyProgram',
      document: expect.objectContaining({ program: 'frontend-interview' }),
    });

    const rejectedLearning: ProgramAuthoringLearning = {
      conceptViews: () => [],
      commitProgramIntent: async () => ({
        status: 'rejected',
        error: {
          code: 'rejected',
          message: 'Concept limit reached',
          domainCode: 'learning.concepts_limit',
        },
      }),
    };
    const rejectedRegistry = registryWith(rejectedLearning);
    const rejectedApply = rejectedRegistry.get('core', PROGRAM_TOOL_NAMES.apply);
    if (!rejectedApply) throw new Error('missing rejected apply tool');
    const rejected = await rejectedApply.execute({ document: validDocument }, context);
    expect(rejected.isError).toBeUndefined();
    expect(textOf(rejected)).toMatchObject({
      ok: false,
      error: { code: 'rejected', message: 'Concept limit reached' },
    });

    const invalid = await rejectedApply.execute(
      { document: { ...validDocument, program: 'Bad Id' } },
      context,
    );
    expect(invalid.isError).toBeUndefined();
    expect(textOf(invalid).ok).toBe(false);
  });

  test('export builds a deterministic document and graph returns concept views', async () => {
    const { learning, concepts } = createLearning([
      { id: 'b', title: 'B', topic: 'general', prerequisites: ['a'] },
      { id: 'a', title: 'A', topic: 'general', prerequisites: [] },
    ]);
    const registry = registryWith(learning);
    const context = {
      taskId: 'task-1',
      callerId: 'caller-1',
      workspaceId: null,
      signal: new AbortController().signal,
      progress: () => undefined,
    };
    const exportTool = registry.get('core', PROGRAM_TOOL_NAMES.export);
    const graphTool = registry.get('core', PROGRAM_TOOL_NAMES.graph);
    if (!exportTool || !graphTool) throw new Error('missing export or graph tool');

    const exported = await exportTool.execute({ program: 'my-program' }, context);
    expect(exported.isError).toBeUndefined();
    expect(textOf(exported)).toMatchObject({
      ok: true,
      document: {
        schemaVersion: 1,
        program: 'my-program',
        concepts: [
          { id: 'a', prerequisites: [] },
          { id: 'b', prerequisites: ['a'] },
        ],
      },
    });
    const defaultExport = await exportTool.execute({}, context);
    expect(textOf(defaultExport).document).toMatchObject({ program: 'exported-graph' });
    const invalidExport = await exportTool.execute({ program: 'Bad Id' }, context);
    expect(invalidExport.isError).toBe(true);

    const graph = await graphTool.execute({}, context);
    expect(graph.isError).toBeUndefined();
    expect(textOf(graph)).toMatchObject({ ok: true, concepts, count: 2 });
    const graphWithArgs = await graphTool.execute({ extra: true } as JsonValue, context);
    expect(graphWithArgs.isError).toBe(true);
  });

  test('enforces tool groups, core grants, preapproval and ask/deny permission policy', async () => {
    const { learning, commit } = createLearning();
    const registry = registryWith(learning);
    const tokens = new TaskMcpTokenRegistry();
    const endpoint = new TaskMcpEndpoint({ tokenRegistry: tokens });

    const disabledGroups = toolkitFor(registry, {
      toolGroups: { enabled: true, groups: { web: false, core: false, plugin: false, mcp: false } },
    });
    expect(disabledGroups.size).toBe(0);

    const noGrant = toolkitFor(registry, { grants: { coreTools: false } });
    expect(noGrant.size).toBe(0);

    const partial = toolkitFor(registry, { grants: { coreTools: ['program.check'] } });
    expect(partial.entries().map((entry) => entry.wireName)).toEqual(['core_program_check']);

    const controller = new AbortController();
    const askToolkit = toolkitFor(registry, {
      toolPolicy: { preapproved: [], unmatched: 'ask' },
    });
    let permissionCalls = 0;
    const requestPermission = vi.fn(async (request: TaskMcpPermissionRequest) => {
      permissionCalls += 1;
      return request.wireName === 'core_program_apply' && permissionCalls === 1
        ? { allow: true as const }
        : {
            allow: false as const,
            message: 'Denied by test',
            errorCode: 'permission_denied' as const,
          };
    });
    const session = endpoint.registerTask({
      taskId: 'task-1',
      toolkit: askToolkit,
      signal: controller.signal,
      requestPermission,
    });
    const allowed = await rpc(endpoint, session.token, 'tools/call', {
      name: 'core_program_apply',
      arguments: { document: validDocument },
    });
    expect(allowed.status).toBe(200);
    expect(requestPermission).toHaveBeenCalledWith(
      expect.objectContaining({ wireName: 'core_program_apply', group: 'core' }),
      expect.anything(),
    );
    expect(commit).toHaveBeenCalledTimes(1);

    const denied = await rpc(endpoint, session.token, 'tools/call', {
      name: 'core_program_apply',
      arguments: { document: validDocument },
    });
    expect(JSON.stringify(denied.body)).toContain('permission_denied');
    expect(commit).toHaveBeenCalledTimes(1);
    endpoint.endTask('task-1');

    const deniedController = new AbortController();
    const denyToolkit = toolkitFor(registry, {
      toolPolicy: { preapproved: [], unmatched: 'deny', denyMessage: 'Policy denies this tool' },
    });
    const denySession = endpoint.registerTask({
      taskId: 'task-1',
      toolkit: denyToolkit,
      signal: deniedController.signal,
    });
    const denyResult = await rpc(endpoint, denySession.token, 'tools/call', {
      name: 'core_program_apply',
      arguments: { document: validDocument },
    });
    expect(JSON.stringify(denyResult.body)).toContain('permission_denied');
    const listDeny = await rpc(endpoint, denySession.token, 'tools/list');
    expect(JSON.stringify(listDeny.body)).toContain('core_program_check');
    endpoint.endTask('task-1');

    const preapprovedController = new AbortController();
    const preapprovedToolkit = toolkitFor(registry, {
      toolPolicy: {
        preapproved: [{ kind: 'tool', name: 'core_program_apply' }],
        unmatched: 'deny',
      },
    });
    const preapprovedSession = endpoint.registerTask({
      taskId: 'task-1',
      toolkit: preapprovedToolkit,
      signal: preapprovedController.signal,
    });
    const preapproved = await rpc(endpoint, preapprovedSession.token, 'tools/call', {
      name: 'core_program_apply',
      arguments: { document: validDocument },
    });
    const preapprovedBody = preapproved.body as {
      result: { content: Array<{ type: string; text: string }>; isError: boolean };
    };
    expect(preapprovedBody.result.isError).toBe(false);
    expect(JSON.parse(preapprovedBody.result.content[0]?.text ?? '{}')).toMatchObject({
      ok: true,
    });
    expect(commit).toHaveBeenCalledTimes(2);
    endpoint.endTask('task-1');

    expect(hasProgramAuthoringGrant(true, enabledCoreGroups)).toBe(true);
    expect(hasProgramAuthoringGrant(['core_program_graph'], enabledCoreGroups)).toBe(true);
    expect(hasProgramAuthoringGrant(['echo'], enabledCoreGroups)).toBe(false);
    expect(
      hasProgramAuthoringGrant(true, {
        ...enabledCoreGroups,
        groups: { ...enabledCoreGroups.groups, core: false },
      }),
    ).toBe(false);
  });
});
