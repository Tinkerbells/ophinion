import { describe, expect, test } from 'vitest';
import type {
  JsonSchema,
  JsonValue,
  ProviderToolPolicy,
  TaskToolRequirements,
  ToolGroupsSettings,
  ToolPolicy,
} from '@ophinion/protocol/llm';
import {
  DEFAULT_TOOL_RESULT_CAP_BYTES,
  TaskToolkit,
  ToolRegistry,
  ToolRegistryError,
  createToolErrorResult,
  createTaskToolkit,
  matchesToolRef,
  policyPreapprovesTool,
  truncateToolText,
  type RegisteredTool,
  type ToolExecutionContext,
  type ToolRegistration,
} from './tools.js';

const textSchema: JsonSchema = {
  type: 'object',
  properties: { text: { type: 'string' } },
  required: ['text'],
  additionalProperties: false,
};

const allGroups: ToolGroupsSettings = {
  enabled: true,
  groups: { web: true, core: true, plugin: true, mcp: true },
};

const openPolicy: ToolPolicy = { preapproved: [], unmatched: 'deny' };

function coreTool(
  name: string,
  execute: ToolRegistration['execute'],
  overrides: Partial<ToolRegistration> = {},
): ToolRegistration {
  return {
    owner: { kind: 'core' },
    name,
    description: `Tool ${name}`,
    group: 'core',
    scope: 'task',
    category: 'other',
    requiredGrant: 'core',
    inputSchema: textSchema,
    execute,
    ...overrides,
  };
}

function pluginTool(
  pluginId: string,
  name: string,
  overrides: Partial<ToolRegistration> = {},
): ToolRegistration {
  return {
    owner: { kind: 'plugin', pluginId },
    name,
    description: `Plugin tool ${pluginId}/${name}`,
    group: 'plugin',
    scope: 'task',
    category: 'other',
    requiredGrant: 'plugin',
    inputSchema: textSchema,
    execute: (input) => ({ content: `${pluginId}:${(input as { text: string }).text}` }),
    ...overrides,
  };
}

function webTool(name: string, requiredGrant: 'web' | 'network'): ToolRegistration {
  return {
    owner: { kind: 'builtin-web' },
    name,
    description: `Web tool ${name}`,
    group: 'web',
    scope: 'task',
    category: 'web',
    requiredGrant,
    inputSchema: textSchema,
    execute: () => ({ content: 'web result' }),
  };
}

function buildRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register(
    coreTool('echo', (input, context) => {
      context.progress({ message: 'echoing', completed: 1, total: 2 });
      return { content: `echo:${(input as { text: string }).text}` };
    }),
  );
  registry.register(coreTool('sum', () => ({ content: '3' })));
  registry.register(pluginTool('notes', 'search'));
  registry.register(pluginTool('notes', 'add'));
  registry.register(webTool('web_search', 'web'));
  registry.register(webTool('web_read', 'network'));
  return registry;
}

function toolkitBase(
  registry: ToolRegistry,
  overrides: Partial<ConstructorParameters<typeof TaskToolkit>[0]> = {},
): TaskToolkit {
  const controller = new AbortController();
  return createTaskToolkit({
    registry,
    taskId: 'task-1',
    callerId: 'caller-1',
    workspaceId: 'ws-1',
    signal: controller.signal,
    callerGrants: ['llm.generate', 'llm.tools'],
    grants: {
      coreTools: true,
      pluginTools: { notes: { enabled: true } },
      web: true,
      network: true,
    },
    toolGroups: allGroups,
    toolPolicy: openPolicy,
    ...overrides,
  });
}

describe('ToolRegistry registration seam', () => {
  test('registers core and plugin tools with metadata and exposes definitions through a task toolkit', () => {
    const registry = buildRegistry();
    expect(registry.size).toBe(6);
    const toolkit = toolkitBase(registry);
    const definitions = toolkit.definitions();
    expect(definitions.map((definition) => definition.source)).toEqual([
      { kind: 'core' },
      { kind: 'core' },
      { kind: 'plugin', pluginId: 'notes' },
      { kind: 'plugin', pluginId: 'notes' },
      { kind: 'builtin-web' },
      { kind: 'builtin-web' },
    ]);
    expect(definitions[0]).toMatchObject({
      description: 'Tool echo',
      group: 'core',
      category: 'other',
      requiredGrant: 'core',
    });
    expect(toolkit.size).toBe(6);
  });

  test('duplicate name in a group conflicts while the original tool stays usable', () => {
    const registry = new ToolRegistry();
    const first = registry.register(coreTool('dup', () => ({ content: 'first' })));
    expect(() => registry.register(coreTool('dup', () => ({ content: 'second' })))).toThrow(
      ToolRegistryError,
    );
    try {
      registry.register(coreTool('dup', () => ({ content: 'second' })));
      throw new Error('expected conflict');
    } catch (error) {
      expect(error).toBeInstanceOf(ToolRegistryError);
      expect((error as ToolRegistryError).code).toBe('conflict');
    }
    expect(registry.get('core', 'dup')).toBe(first);
    expect(registry.size).toBe(1);
  });

  test('same source name in a different group is allowed and aliases remain unique', () => {
    const registry = new ToolRegistry();
    registry.register(coreTool('shared', () => ({ content: 'core' })));
    registry.register(pluginTool('notes', 'shared'));
    const toolkit = toolkitBase(registry);
    const wireNames = toolkit.definitions().map((definition) => definition.name);
    expect(new Set(wireNames).size).toBe(2);
    expect(wireNames).toEqual(['core_shared', 'plugin_notes_shared']);
  });

  test('wire-safe aliases disambiguate collisions and reverse-map to the right handler', async () => {
    const registry = new ToolRegistry();
    registry.register(coreTool('a.b', () => ({ content: 'dot' })));
    registry.register(coreTool('a_b', () => ({ content: 'underscore' })));
    const toolkit = toolkitBase(registry, {
      grants: { coreTools: true },
      toolPolicy: openPolicy,
    });
    const definitions = toolkit.definitions();
    expect(definitions).toHaveLength(2);
    const names = definitions.map((definition) => definition.name);
    expect(new Set(names).size).toBe(2);
    for (const name of names) {
      expect(name).toMatch(/^[A-Za-z0-9_-]+$/);
    }
    const first = toolkit.resolve(names[0] ?? '');
    const second = toolkit.resolve(names[1] ?? '');
    expect(first?.name).toBe('a.b');
    expect(second?.name).toBe('a_b');
    const firstResult = await toolkit.execute({
      id: 'call-1',
      name: names[0] ?? '',
      arguments: { text: 'x' },
    });
    const secondResult = await toolkit.execute({
      id: 'call-2',
      name: names[1] ?? '',
      arguments: { text: 'x' },
    });
    expect(firstResult).toMatchObject({ content: 'dot', isError: false });
    expect(secondResult).toMatchObject({ content: 'underscore', isError: false });
  });

  test('bounds registrations, schema size and schema shape', () => {
    const bounded = new ToolRegistry({ maxTools: 1 });
    bounded.register(coreTool('one', () => ({ content: '1' })));
    expect(() => bounded.register(coreTool('two', () => ({ content: '2' })))).toThrow(/capacity/i);

    const shallow = new ToolRegistry({ schemaBounds: { maxDepth: 2 } });
    expect(() =>
      shallow.register(
        coreTool('deep', () => ({ content: 'x' }), {
          inputSchema: {
            type: 'object',
            properties: {
              a: { type: 'object', properties: { b: { type: 'object' } } },
            },
          },
        }),
      ),
    ).toThrow(/depth/i);

    const small = new ToolRegistry({ schemaBounds: { maxBytes: 32 } });
    expect(() =>
      small.register(
        coreTool('wide', () => ({ content: 'x' }), {
          inputSchema: {
            type: 'object',
            properties: { longPropertyName: { type: 'string', description: 'x'.repeat(64) } },
          },
        }),
      ),
    ).toThrow(/byte/i);

    const invalid = new ToolRegistry();
    expect(() =>
      invalid.register(
        coreTool('array-schema', () => ({ content: 'x' }), {
          inputSchema: { type: 'array' } as JsonSchema,
        }),
      ),
    ).toThrow(/object/i);
    expect(() =>
      invalid.register(
        coreTool('bad-schema', () => ({ content: 'x' }), {
          inputSchema: { type: 'object', required: 'text' } as unknown as JsonSchema,
        }),
      ),
    ).toThrow(/JSON Schema/i);
    expect(() =>
      registryRegistrant(
        coreTool('bad-owner', () => ({ content: 'x' }), {
          owner: { kind: 'plugin', pluginId: 'p' },
          group: 'core',
        }),
      ),
    ).toThrow(/group/i);
  });

  test('unregister and clear remove registrations only for the matching owner', () => {
    const registry = new ToolRegistry();
    const core = registry.register(coreTool('echo', () => ({ content: 'x' })));
    registry.register(pluginTool('notes', 'search'));
    expect(registry.unregister({ kind: 'plugin', pluginId: 'other' }, 'core', 'echo')).toBe(false);
    expect(registry.unregister({ kind: 'core' }, 'core', 'echo')).toBe(true);
    expect(registry.get('core', 'echo')).toBeUndefined();
    expect(registry.size).toBe(1);
    expect(core.name).toBe('echo');
    registry.clear();
    expect(registry.size).toBe(0);
  });
});

function registryRegistrant(registration: ToolRegistration): void {
  new ToolRegistry().register(registration);
}

describe('TaskToolkit filtering and execution', () => {
  test('requires caller llm.tools grant, matching caller id and enabled tool groups', () => {
    const registry = buildRegistry();
    expect(toolkitBase(registry, { callerGrants: undefined }).size).toBe(0);
    expect(toolkitBase(registry, { callerGrants: ['llm.generate'] }).size).toBe(0);
    expect(
      toolkitBase(registry, {
        callerGrants: { callerId: 'someone-else', grants: ['llm.generate', 'llm.tools'] },
      }).size,
    ).toBe(0);
    expect(
      toolkitBase(registry, {
        toolGroups: { enabled: false, groups: allGroups.groups },
      }).size,
    ).toBe(0);
    const coreDisabled = toolkitBase(registry, {
      toolGroups: { enabled: true, groups: { ...allGroups.groups, core: false } },
    });
    expect(coreDisabled.definitions().some((definition) => definition.group === 'core')).toBe(
      false,
    );
    expect(coreDisabled.definitions().some((definition) => definition.group === 'plugin')).toBe(
      true,
    );
  });

  test('applies provider policy and grant narrowing without widening', () => {
    const registry = buildRegistry();
    const disabledProvider: ProviderToolPolicy = { enabled: false, disabledTools: [] };
    expect(toolkitBase(registry, { providerToolPolicy: disabledProvider }).size).toBe(0);

    const narrowedProvider = toolkitBase(registry, {
      providerToolPolicy: { enabled: true, disabledTools: ['echo', 'plugin:notes:search'] },
    });
    expect(narrowedProvider.has('core_echo')).toBe(false);
    expect(narrowedProvider.has('plugin_notes_search')).toBe(false);
    expect(narrowedProvider.has('core_sum')).toBe(true);

    const coreOnly = toolkitBase(registry, {
      grants: { coreTools: ['sum'], pluginTools: { notes: { enabled: true } }, web: false },
    });
    expect(coreOnly.definitions().map((definition) => definition.name)).toEqual([
      'core_sum',
      'plugin_notes_search',
      'plugin_notes_add',
    ]);

    const deniedPlugin = toolkitBase(registry, {
      grants: {
        coreTools: true,
        pluginTools: {
          notes: { enabled: true, allowedTools: ['search', 'add'], deniedTools: ['add'] },
        },
      },
    });
    expect(deniedPlugin.has('plugin_notes_search')).toBe(true);
    expect(deniedPlugin.has('plugin_notes_add')).toBe(false);

    const disabledPlugin = toolkitBase(registry, {
      grants: { pluginTools: { notes: { enabled: false } } },
    });
    expect(disabledPlugin.has('plugin_notes_search')).toBe(false);

    const webGrants = toolkitBase(registry, {
      grants: { web: true, network: false },
    });
    expect(webGrants.has('web_web_search')).toBe(true);
    expect(webGrants.has('web_web_read')).toBe(false);
  });

  test('applies tool policy, task requirements and provider capability filters', () => {
    const registry = buildRegistry();
    expect(
      toolkitBase(registry, {
        toolPolicy: { preapproved: [], unmatched: 'deny', coreTools: false },
      }).has('core_echo'),
    ).toBe(false);
    expect(
      toolkitBase(registry, {
        toolPolicy: { preapproved: [], unmatched: 'deny', coreTools: ['echo'] },
      })
        .definitions()
        .map((definition) => definition.name),
    ).toContain('core_echo');
    expect(
      toolkitBase(registry, {
        toolPolicy: { preapproved: [], unmatched: 'deny', coreTools: ['echo'] },
      }).has('core_sum'),
    ).toBe(false);
    expect(
      toolkitBase(registry, {
        toolPolicy: { preapproved: [], unmatched: 'deny', pluginTools: ['notes'] },
      }).has('plugin_notes_search'),
    ).toBe(true);
    expect(
      toolkitBase(registry, {
        toolPolicy: { preapproved: [], unmatched: 'deny', web: false },
      }).has('web_web_search'),
    ).toBe(false);
    expect(
      toolkitBase(registry, {
        toolPolicy: { preapproved: [], unmatched: 'deny', harnessTier: 'no_tools' },
      }).size,
    ).toBe(0);

    const requirements: TaskToolRequirements = {
      coreTools: ['echo'],
      categories: ['other'],
    };
    const required = toolkitBase(registry, { taskRequirements: requirements });
    expect(required.definitions().map((definition) => definition.name)).toEqual([
      'core_echo',
      'plugin_notes_search',
      'plugin_notes_add',
    ]);

    const categories = toolkitBase(registry, {
      providerCapabilities: { toolCategories: ['web'] },
    });
    expect(categories.definitions().every((definition) => definition.category === 'web')).toBe(
      true,
    );
    const noWebCapability = toolkitBase(registry, {
      providerCapabilities: { toolCategories: ['web', 'other'], webTools: false },
    });
    expect(noWebCapability.has('web_web_search')).toBe(false);
    expect(noWebCapability.has('core_echo')).toBe(true);
  });

  test('fails explicitly when the filtered catalog exceeds the toolkit cap', () => {
    const registry = buildRegistry();
    expect(() => toolkitBase(registry, { maxTools: 2 })).toThrow(ToolRegistryError);
  });

  test('validates arguments and refuses unknown tools without invoking handlers', async () => {
    const registry = new ToolRegistry();
    let calls = 0;
    registry.register(
      coreTool('echo', () => {
        calls += 1;
        return { content: 'echoed' };
      }),
    );
    const toolkit = toolkitBase(registry, { grants: { coreTools: true } });
    const invalid = await toolkit.execute({
      id: 'call-1',
      name: 'core_echo',
      arguments: { text: 42 },
    });
    expect(invalid).toMatchObject({ isError: true, errorCode: 'invalid_request' });
    expect(calls).toBe(0);
    const missing = await toolkit.execute({
      id: 'call-2',
      name: 'nope',
      arguments: {},
    });
    expect(missing).toMatchObject({ isError: true, errorCode: 'not_found' });
  });

  test('caps and truncates results with an explicit marker, including UTF-8 boundaries', async () => {
    const registry = new ToolRegistry();
    registry.register(
      coreTool('huge', () => ({ content: 'x'.repeat(DEFAULT_TOOL_RESULT_CAP_BYTES + 500) })),
    );
    registry.register(coreTool('unicode', () => ({ content: 'é'.repeat(100) })));
    const toolkit = toolkitBase(registry, { grants: { coreTools: true } });
    const huge = await toolkit.execute({
      id: 'call-1',
      name: 'core_huge',
      arguments: { text: 'x' },
    });
    expect(huge.isError).toBe(false);
    expect(huge.truncated).toBe(true);
    expect(Buffer.byteLength(huge.content, 'utf8')).toBeLessThanOrEqual(
      DEFAULT_TOOL_RESULT_CAP_BYTES,
    );
    expect(huge.content).toContain('[truncated: output exceeded');

    const small = toolkitBase(registry, {
      grants: { coreTools: true },
      resultCapBytes: 41,
    });
    const unicode = await small.execute({
      id: 'call-2',
      name: 'core_unicode',
      arguments: { text: 'x' },
    });
    expect(unicode.truncated).toBe(true);
    expect(Buffer.byteLength(unicode.content, 'utf8')).toBeLessThanOrEqual(41);
    expect(unicode.content).not.toContain('\ufffd');
    expect(Buffer.isBuffer(Buffer.from(unicode.content, 'utf8'))).toBe(true);
  });

  test('passes task context and bounded progress, and maps abort, timeout and handler failures', async () => {
    const registry = new ToolRegistry();
    let seenContext: ToolExecutionContext | undefined;
    const progress: Array<{ message?: string; completed?: number; total?: number }> = [];
    registry.register(
      coreTool('inspect', (_input, context) => {
        seenContext = context;
        context.progress({ message: 'working', completed: 1, total: 3 });
        context.progress({ message: 'z'.repeat(2000), completed: -5 });
        return { content: 'done' };
      }),
    );
    const controller = new AbortController();
    const toolkit = toolkitBase(registry, {
      signal: controller.signal,
      workspaceId: 'workspace-a',
      progress: (update) => progress.push(update),
      grants: { coreTools: true },
    });
    const result = await toolkit.execute({
      id: 'call-1',
      name: 'core_inspect',
      arguments: { text: 'x' },
    });
    expect(result).toMatchObject({ content: 'done', isError: false });
    expect(seenContext?.taskId).toBe('task-1');
    expect(seenContext?.callId).toBe(result.callId);
    expect(seenContext?.callerId).toBe('caller-1');
    expect(seenContext?.workspaceId).toBe('workspace-a');
    expect(seenContext?.signal.aborted).toBe(false);
    expect(progress[0]).toEqual({ message: 'working', completed: 1, total: 3 });
    expect(progress[1]?.message?.length).toBeLessThanOrEqual(512);

    const abortController = new AbortController();
    const abortedRegistry = new ToolRegistry();
    let abortedHandlerCalls = 0;
    abortedRegistry.register(
      coreTool('wait', () => {
        abortedHandlerCalls += 1;
        return { content: 'no' };
      }),
    );
    const abortedToolkit = toolkitBase(abortedRegistry, {
      signal: abortController.signal,
      grants: { coreTools: true },
    });
    abortController.abort();
    const aborted = await abortedToolkit.execute({
      id: 'call-2',
      name: 'core_wait',
      arguments: { text: 'x' },
    });
    expect(aborted).toMatchObject({ isError: true, errorCode: 'tool_timeout' });
    expect(abortedHandlerCalls).toBe(0);

    const slowRegistry = new ToolRegistry();
    slowRegistry.register(
      coreTool('slow', async (_input, context) => {
        await new Promise<void>((_resolve, reject) => {
          context.signal.addEventListener('abort', () => reject(new Error('aborted')));
        });
        return { content: 'late' };
      }),
    );
    const slowToolkit = toolkitBase(slowRegistry, {
      grants: { coreTools: true },
      toolTimeoutMs: 15,
    });
    const timedOut = await slowToolkit.execute({
      id: 'call-3',
      name: 'core_slow',
      arguments: { text: 'x' },
    });
    expect(timedOut).toMatchObject({ isError: true, errorCode: 'tool_timeout' });

    const failingRegistry = new ToolRegistry();
    const reports: unknown[] = [];
    failingRegistry.register(
      coreTool('fail', () => {
        throw new Error('/home/secret/path exploded');
      }),
    );
    const failingToolkit = toolkitBase(failingRegistry, {
      grants: { coreTools: true },
      onError: (report) => reports.push(report),
    });
    const failed = await failingToolkit.execute({
      id: 'call-4',
      name: 'core_fail',
      arguments: { text: 'x' },
    });
    expect(failed).toMatchObject({ isError: true, errorCode: 'internal' });
    expect(failed.content).toBe('Tool execution failed');
    expect(failed.content).not.toContain('/home/secret');
    expect(reports).toHaveLength(1);
  });

  test('task-scoped clearing stops execution and definitions; registration tools remain', async () => {
    const registry = buildRegistry();
    const toolkit = toolkitBase(registry);
    expect(toolkit.size).toBe(6);
    toolkit.clear();
    expect(toolkit.isCleared).toBe(true);
    expect(toolkit.definitions()).toEqual([]);
    expect(toolkit.entries()).toEqual([]);
    expect(toolkit.has('core_echo')).toBe(false);
    const result = await toolkit.execute({
      id: 'call-1',
      name: 'core_echo',
      arguments: { text: 'x' },
    });
    expect(result).toMatchObject({ isError: true, errorCode: 'tool_unavailable' });
    expect(registry.size).toBe(6);
    expect(toolkitBase(registry).size).toBe(6);
  });

  test('tool reference matching and helper bounds behave deterministically', () => {
    const registry = new ToolRegistry();
    const tool = registry.register(coreTool('echo', () => ({ content: 'x' })));
    const definitionTool: RegisteredTool = tool;
    expect(matchesToolRef({ kind: 'tool', name: 'echo' }, definitionTool, 'core_echo')).toBe(true);
    expect(matchesToolRef({ kind: 'tool', name: 'core_echo' }, definitionTool, 'core_echo')).toBe(
      true,
    );
    expect(
      policyPreapprovesTool(
        { preapproved: [{ kind: 'tool', name: 'core_echo' }], unmatched: 'deny' },
        definitionTool,
        'core_echo',
      ),
    ).toBe(true);
    expect(truncateToolText('short', 100)).toEqual({ content: 'short', truncated: false });
    const tiny = truncateToolText('abcdef', 5);
    expect(tiny.truncated).toBe(true);
    expect(Buffer.byteLength(tiny.content, 'utf8')).toBeLessThanOrEqual(5);
    expect(createToolErrorResult('call-1', 'not_found', 'missing')).toMatchObject({
      callId: 'call-1',
      isError: true,
      errorCode: 'not_found',
    });
  });

  test('plugin caller allowlist is enforced by the task toolkit', async () => {
    const registry = new ToolRegistry();
    let calls = 0;
    registry.register(
      pluginTool('notes', 'search', {
        allowedCallers: ['caller-2'],
        execute: () => {
          calls += 1;
          return { content: 'secret' };
        },
      }),
    );
    const grants = { pluginTools: { notes: { enabled: true } } };
    const first = toolkitBase(registry, { grants });
    expect(first.has('plugin_notes_search')).toBe(false);
    const second = toolkitBase(registry, {
      callerId: 'caller-2',
      callerGrants: ['llm.tools'],
      grants,
    });
    expect(second.has('plugin_notes_search')).toBe(true);
    const result = await second.execute({
      id: 'call-1',
      name: 'plugin_notes_search',
      arguments: { text: 'x' },
    });
    expect(result).toMatchObject({ content: 'secret', isError: false });
    expect(calls).toBe(1);
  });
});

describe('toolkit capability filtering edge', () => {
  test('provider policy and grants cannot widen missing daemon groups', () => {
    const registry = buildRegistry();
    const entries: Array<[string, JsonValue]> = [
      ['core_echo', { text: 'x' }],
      ['plugin_notes_search', { text: 'x' }],
      ['web_web_search', { text: 'x' }],
    ];
    expect(entries).toHaveLength(3);
    const toolkit = toolkitBase(registry, {
      toolGroups: { enabled: true, groups: { web: false, core: false, plugin: false, mcp: false } },
    });
    expect(toolkit.size).toBe(0);
  });
});
