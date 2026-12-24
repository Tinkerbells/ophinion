import { describe, expect, test } from 'vitest';
import type { JsonSchema, ToolGroupsSettings } from '@ophinion/protocol/llm';
import {
  PluginToolRegistrar,
  createPluginToolRegistrar,
  type PluginToolSpec,
} from './plugin-tools.js';
import {
  TaskToolkit,
  ToolRegistry,
  ToolRegistryError,
  createTaskToolkit,
  type ToolRegistration,
} from './tools.js';

const inputSchema: JsonSchema = {
  type: 'object',
  properties: { query: { type: 'string' } },
  required: ['query'],
  additionalProperties: false,
};

const allGroups: ToolGroupsSettings = {
  enabled: true,
  groups: { web: true, core: true, plugin: true, mcp: true },
};

function pluginToolSpec(
  name: string,
  execute: ToolRegistration['execute'],
  overrides: Partial<PluginToolSpec> = {},
): PluginToolSpec {
  return {
    name,
    description: `Plugin tool ${name}`,
    scope: 'task',
    category: 'other',
    inputSchema,
    execute,
    ...overrides,
  };
}

function toolkitFor(
  registry: ToolRegistry,
  overrides: Partial<ConstructorParameters<typeof TaskToolkit>[0]> = {},
): TaskToolkit {
  return createTaskToolkit({
    registry,
    taskId: 'task-1',
    callerId: 'caller-1',
    workspaceId: 'ws-1',
    signal: new AbortController().signal,
    callerGrants: ['llm.tools'],
    grants: { pluginTools: { notes: { enabled: true } } },
    toolGroups: allGroups,
    ...overrides,
  });
}

describe('PluginToolRegistrar in-process seam', () => {
  test('registers plugin tools into the canonical registry and executes them through a task toolkit', async () => {
    const registry = new ToolRegistry();
    const registrar = createPluginToolRegistrar(registry);
    const contexts: string[] = [];
    const handle = registrar.register('notes', [
      pluginToolSpec('search', (input, context) => {
        contexts.push(`${context.taskId}:${context.callerId}:${String(context.workspaceId)}`);
        const query = (input as { query: string }).query;
        return { content: `found:${query}` };
      }),
      pluginToolSpec('add', () => ({ content: 'added' })),
    ]);
    expect(handle.pluginId).toBe('notes');
    expect(handle.toolNames).toEqual(['search', 'add']);
    expect(registrar.pluginIds()).toEqual(['notes']);
    expect(registrar.toolNames('notes')).toEqual(['search', 'add']);
    expect(registry.size).toBe(2);
    const tool = registry.get('plugin', 'search');
    expect(tool?.source).toEqual({ kind: 'plugin', pluginId: 'notes' });
    expect(tool?.owner).toEqual({ kind: 'plugin', pluginId: 'notes' });

    const toolkit = toolkitFor(registry);
    expect(toolkit.definitions().map((definition) => definition.name)).toEqual([
      'plugin_notes_search',
      'plugin_notes_add',
    ]);
    const result = await toolkit.execute({
      id: 'call-1',
      name: 'plugin_notes_search',
      arguments: { query: 'spacing' },
    });
    expect(result).toMatchObject({ content: 'found:spacing', isError: false });
    expect(contexts).toEqual(['task-1:caller-1:ws-1']);
  });

  test('rejects duplicate tool names in the plugin group and rolls back partial registration', async () => {
    const registry = new ToolRegistry();
    const registrar = new PluginToolRegistrar(registry);
    registrar.register('notes', [pluginToolSpec('search', () => ({ content: 'original' }))]);
    expect(() =>
      registrar.register('other', [
        pluginToolSpec('fresh', () => ({ content: 'fresh' })),
        pluginToolSpec('search', () => ({ content: 'conflicting' })),
      ]),
    ).toThrow(ToolRegistryError);
    expect(registry.get('plugin', 'fresh')).toBeUndefined();
    expect(registrar.pluginIds()).toEqual(['notes']);
    expect(registry.get('plugin', 'search')?.source).toEqual({
      kind: 'plugin',
      pluginId: 'notes',
    });
    expect(() =>
      registrar.register('notes', [pluginToolSpec('more', () => ({ content: 'x' }))]),
    ).toThrow(/already registered/i);
    expect(() =>
      registrar.register('batch', [
        pluginToolSpec('same', () => ({ content: 'x' })),
        pluginToolSpec('same', () => ({ content: 'x' })),
      ]),
    ).toThrow(/more than once/i);
    const toolkit = toolkitFor(registry);
    const result = await toolkit.execute({
      id: 'call-1',
      name: 'plugin_notes_search',
      arguments: { query: 'x' },
    });
    expect(result.content).toBe('original');
  });

  test('defaults to deny for missing, disabled, denied and non-allowed plugin grants', async () => {
    const registry = new ToolRegistry();
    const registrar = new PluginToolRegistrar(registry);
    registrar.register('notes', [
      pluginToolSpec('search', () => ({ content: 'ok' })),
      pluginToolSpec('add', () => ({ content: 'ok' })),
    ]);
    const owner = { taskId: 'task-1', callerId: 'caller-1' };
    const context = { taskId: 'task-1', callerId: 'caller-1' };

    expect(
      registrar.authorize({ pluginId: 'notes', toolName: 'search', grants: {}, owner, context }),
    ).toEqual({ allowed: false, reason: 'not_granted' });
    expect(
      registrar.authorize({
        pluginId: 'missing',
        toolName: 'search',
        grants: {},
        owner,
        context,
      }),
    ).toEqual({ allowed: false, reason: 'unknown_plugin' });
    expect(
      registrar.authorize({
        pluginId: 'notes',
        toolName: 'missing',
        grants: { pluginTools: { notes: { enabled: true } } },
        owner,
        context,
      }),
    ).toEqual({ allowed: false, reason: 'unknown_tool' });
    expect(
      registrar.authorize({
        pluginId: 'notes',
        toolName: 'search',
        grants: { pluginTools: { notes: { enabled: false } } },
        owner,
        context,
      }),
    ).toEqual({ allowed: false, reason: 'disabled' });
    expect(
      registrar.authorize({
        pluginId: 'notes',
        toolName: 'add',
        grants: {
          pluginTools: {
            notes: { enabled: true, allowedTools: ['search', 'add'], deniedTools: ['add'] },
          },
        },
        owner,
        context,
      }),
    ).toEqual({ allowed: false, reason: 'denied' });
    expect(
      registrar.authorize({
        pluginId: 'notes',
        toolName: 'add',
        grants: { pluginTools: { notes: { enabled: true, allowedTools: ['search'] } } },
        owner,
        context,
      }),
    ).toEqual({ allowed: false, reason: 'not_allowed' });
    expect(
      registrar.authorize({
        pluginId: 'notes',
        toolName: 'search',
        grants: { pluginTools: { notes: { enabled: true } } },
        owner,
        context,
      }),
    ).toEqual({ allowed: true });
    expect(() =>
      registrar.assertAuthorized({
        pluginId: 'notes',
        toolName: 'search',
        grants: {},
        owner,
        context,
      }),
    ).toThrow(/not authorized/i);
    try {
      registrar.assertAuthorized({
        pluginId: 'notes',
        toolName: 'search',
        grants: {},
        owner,
        context,
      });
      throw new Error('expected unauthorized');
    } catch (error) {
      expect(error).toBeInstanceOf(ToolRegistryError);
      expect((error as ToolRegistryError).code).toBe('unauthorized');
    }

    expect(toolkitFor(registry, { grants: {} }).size).toBe(0);
    const ungrantedToolkit = toolkitFor(registry, { grants: {} });
    const ungranted = await ungrantedToolkit.execute({
      id: 'call-ungranted',
      name: 'plugin_notes_search',
      arguments: { query: 'x' },
    });
    expect(ungranted).toMatchObject({ isError: true, errorCode: 'unauthorized' });
    expect(
      toolkitFor(registry, { grants: { pluginTools: { notes: { enabled: false } } } }).size,
    ).toBe(0);
    expect(
      toolkitFor(registry, {
        grants: { pluginTools: { notes: { enabled: true, allowedTools: ['search'] } } },
      })
        .definitions()
        .map((definition) => definition.name),
    ).toEqual(['plugin_notes_search']);
  });

  test('enforces caller/task ownership and optional plugin caller allowlists', async () => {
    const registry = new ToolRegistry();
    const registrar = new PluginToolRegistrar(registry);
    let calls = 0;
    const handle = registrar.register(
      'notes',
      [
        pluginToolSpec('search', () => {
          calls += 1;
          return { content: 'ok' };
        }),
      ],
      { allowedCallers: ['caller-1'] },
    );
    const grants = { pluginTools: { notes: { enabled: true } } };
    expect(
      registrar.authorize({
        pluginId: 'notes',
        toolName: 'search',
        grants,
        owner: { taskId: 'task-1', callerId: 'caller-1' },
        context: { taskId: 'task-2', callerId: 'caller-1' },
      }),
    ).toEqual({ allowed: false, reason: 'ownership_mismatch' });
    expect(
      registrar.authorize({
        pluginId: 'notes',
        toolName: 'search',
        grants,
        owner: { taskId: 'task-1', callerId: 'caller-1' },
        context: { taskId: 'task-1', callerId: 'caller-2' },
      }),
    ).toEqual({ allowed: false, reason: 'ownership_mismatch' });
    expect(
      registrar.authorize({
        pluginId: 'notes',
        toolName: 'search',
        grants,
        owner: { taskId: 'task-1', callerId: 'caller-2' },
        context: { taskId: 'task-1', callerId: 'caller-2' },
      }),
    ).toEqual({ allowed: false, reason: 'caller_not_allowed' });
    expect(
      registrar.authorize({
        pluginId: 'notes',
        toolName: 'search',
        grants,
        owner: { taskId: 'task-1', callerId: 'caller-1' },
        context: { taskId: 'task-1', callerId: 'caller-1' },
      }),
    ).toEqual({ allowed: true });

    const disallowedToolkit = toolkitFor(registry, {
      grants,
      callerId: 'caller-2',
      callerGrants: ['llm.tools'],
    });
    expect(disallowedToolkit.has('plugin_notes_search')).toBe(false);
    const allowedToolkit = toolkitFor(registry, { grants, callerId: 'caller-1' });
    expect(allowedToolkit.has('plugin_notes_search')).toBe(true);
    const result = await allowedToolkit.execute({
      id: 'call-1',
      name: 'plugin_notes_search',
      arguments: { query: 'x' },
    });
    expect(result.content).toBe('ok');
    expect(calls).toBe(1);
    expect(handle.allowedCallers).toEqual(['caller-1']);
  });

  test('unregisters plugin tools and prevents stale handles from removing re-registrations', () => {
    const registry = new ToolRegistry();
    const registrar = new PluginToolRegistrar(registry);
    const first = registrar.register('notes', [
      pluginToolSpec('search', () => ({ content: 'one' })),
    ]);
    expect(registrar.unregister('notes')).toBe(true);
    expect(registry.get('plugin', 'search')).toBeUndefined();
    expect(registrar.pluginIds()).toEqual([]);
    const second = registrar.register('notes', [
      pluginToolSpec('search', () => ({ content: 'two' })),
    ]);
    expect(first.unregister()).toBe(false);
    expect(registry.get('plugin', 'search')).toBeDefined();
    expect(second.unregister()).toBe(true);
    expect(registry.get('plugin', 'search')).toBeUndefined();
    expect(registrar.unregister('missing')).toBe(false);
  });

  test('bounds plugin count, tools per plugin and validates metadata ownership', () => {
    const registry = new ToolRegistry();
    const boundedPlugins = new PluginToolRegistrar(registry, { maxPlugins: 1 });
    boundedPlugins.register('one', [pluginToolSpec('tool', () => ({ content: 'x' }))]);
    expect(() =>
      boundedPlugins.register('two', [pluginToolSpec('other', () => ({ content: 'x' }))]),
    ).toThrow(/capacity/i);

    const boundedTools = new PluginToolRegistrar(new ToolRegistry(), { maxToolsPerPlugin: 1 });
    expect(() =>
      boundedTools.register('big', [
        pluginToolSpec('a', () => ({ content: 'x' })),
        pluginToolSpec('b', () => ({ content: 'x' })),
      ]),
    ).toThrow(/bound/i);

    const registrar = new PluginToolRegistrar(new ToolRegistry());
    expect(() => registrar.register('', [])).toThrow(/plugin id/i);
    expect(() =>
      registrar.register('bad', [
        pluginToolSpec('x', () => ({ content: 'x' }), {
          requiredGrant: 'core' as unknown as 'plugin',
        }),
      ]),
    ).toThrow(/plugin grant/i);
    expect(() =>
      registrar.register('bad', [
        pluginToolSpec('x', () => ({ content: 'x' }), {
          inputSchema: { type: 'array' },
        }),
      ]),
    ).toThrow(/object/i);
  });
});
