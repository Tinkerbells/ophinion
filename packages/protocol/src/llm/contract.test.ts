import { readFileSync } from 'node:fs';
import { describe, expect, expectTypeOf, test } from 'vitest';
import * as descriptor from './descriptor.js';
import * as errors from './errors.js';
import * as llmIndex from './index.js';
import * as resources from './resources.js';
import * as schemas from './schemas.js';
import type { SyncArgsOf, SyncDeltaOf, SyncLiveOf, SyncSnapshotOf } from '../sync/descriptor.js';
import type {
  LlmSyncArgs,
  McpServerConfig,
  McpServerSnapshot,
  PermissionRequest,
  ProviderConfig,
  ProviderConfigSnapshot,
  ProviderStatus,
  RoutingConfig,
  TaskContentDelta,
  TaskContentSnapshot,
  TaskContentSyncArgs,
  TaskRecord,
  TaskStatus,
  TaskSubmitRequest,
  ToolDefinition,
  ToolPolicy,
} from './descriptor.js';

const now = '2026-12-24T00:00:00.000Z';
const later = '2026-12-25T00:00:00.000Z';

const providerConfig: ProviderConfig = {
  id: 'ollama-local',
  type: 'ollama',
  label: 'Local Ollama',
  enabled: true,
  settings: { baseUrl: 'http://127.0.0.1:11434', timeoutMs: 30_000 },
  tools: { enabled: true, disabledTools: [] },
};

const providerSnapshot: ProviderConfigSnapshot = {
  ...providerConfig,
  status: { state: 'ready', diagnostic: 'reachable' },
  capabilities: {
    structuredOutput: true,
    streaming: true,
    vision: false,
    toolCalling: true,
    harnessTools: false,
    coreMcpTools: false,
    webTools: true,
    toolCategories: ['web', 'other'],
    permissionTiers: ['no_tools', 'workspace'],
    usageReporting: true,
    costReporting: true,
    modelDiscovery: true,
  },
  catalog: {
    models: [
      {
        id: 'llama3',
        label: 'Llama 3',
        supportsTools: true,
        pricing: { inputPerMillion: 0, outputPerMillion: 0 },
      },
    ],
    fetchedAt: now,
    stale: false,
  },
  consents: { hostTools: false, network: false },
  secretPresence: { apiKey: true },
};

const toolPolicy: ToolPolicy = {
  web: true,
  mcpServers: ['docs'],
  preapproved: [{ kind: 'mcp', server: 'docs', tool: 'search' }],
  unmatched: 'ask',
  denyMessage: 'Permission required.',
};

const taskSubmit: TaskSubmitRequest = {
  purpose: 'chat',
  idempotencyKey: 'task-1',
  messages: [{ role: 'user', content: 'Explain probabilities.' }],
  requiredCapabilities: { structuredOutput: true, toolCalling: true },
  tools: { web: true, mcpServers: ['docs'] },
  toolPolicy,
  workspace: { kind: 'ephemeral' },
  budget: { maxWallMs: 10_000, maxOutputTokens: 400, maxCostUsd: 0.05 },
  deadlineAt: later,
};

const toolDefinition: ToolDefinition = {
  name: 'web_search',
  description: 'Search the web',
  inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  source: { kind: 'builtin-web' },
  group: 'web',
  category: 'web',
  requiredGrant: 'web',
};

const permissionRequest: PermissionRequest = {
  id: 'perm-1',
  taskId: 'task-1',
  callerId: 'plugin:notes',
  source: 'mcp',
  tool: { kind: 'mcp', server: 'docs', tool: 'search' },
  category: 'mcp',
  argumentsPreview: '{"q":"x"}',
  actions: ['allow', 'deny'],
  createdAt: now,
  expiresAt: later,
};

const mcpStdioConfig: McpServerConfig = {
  id: 'docs',
  label: 'Docs',
  enabled: true,
  transport: 'stdio',
  command: 'node',
  args: ['server.js'],
  envKeys: ['DOCS_TOKEN'],
};

const mcpSnapshot: McpServerSnapshot = {
  ...mcpStdioConfig,
  status: 'ready',
  catalogStale: false,
  tools: [{ name: 'search', description: 'Search docs', inputSchema: { type: 'object' } }],
  secretPresence: { DOCS_TOKEN: true },
};

const routingConfig: RoutingConfig = {
  defaultRoute: {
    configId: 'ollama-local',
    model: 'llama3',
    toolPolicy: { preapproved: [], unmatched: 'deny' },
    fallback: [{ configId: 'openai-main', model: 'gpt-4o-mini' }],
  },
  purposes: {
    grading: { configId: 'openai-main', model: 'gpt-4o-mini' },
  },
  spendingCap: { period: 'daily', capUsd: 5 },
};

const taskContentSnapshot: TaskContentSnapshot = {
  attempt: 1,
  segment: 2,
  seq: 7,
  text: 'Hello',
  reasoning: 'Let me think.',
  status: 'running',
  truncated: false,
};

const taskContentDelta: TaskContentDelta = {
  attempt: 1,
  segment: 2,
  seq: 8,
  kind: 'reasoning',
  delta: ' More.',
};

const taskContentArgs: TaskContentSyncArgs = { taskId: 'task-1' };

const taskRecord: TaskRecord = {
  id: 'task-1',
  callerId: 'plugin:notes',
  idempotencyKey: 'task-1',
  payloadHash: 'abc',
  purpose: 'chat',
  request: { messages: taskSubmit.messages, toolPolicy },
  routeSnapshot: {
    configId: 'ollama-local',
    providerType: 'ollama',
    model: 'llama3',
    toolPolicy: { preapproved: [], unmatched: 'deny' },
    workspaceId: null,
    fallbacks: [],
  },
  budget: { maxWallMs: 10_000 },
  deadlineAt: later,
  status: 'awaiting_permission',
  attempts: 1,
  createdAt: now,
  startedAt: null,
  finishedAt: null,
  result: null,
  error: null,
  usage: null,
  toolCalls: { total: 0, events: [] },
  permissionSummary: { requested: 1, allowed: 0, denied: 0, timedOut: 0 },
  workspaceId: null,
  schemaVersion: 1,
};

describe('LLM derived types and descriptor boundaries', () => {
  test('derived types line up with descriptor unions', () => {
    expectTypeOf<ProviderStatus>().toEqualTypeOf<
      'ready' | 'unauthenticated' | 'not_installed' | 'unreachable' | 'disabled'
    >();
    expectTypeOf<ProviderConfigSnapshot['status']['state']>().toEqualTypeOf<ProviderStatus>();
    expectTypeOf<TaskStatus>().toEqualTypeOf<
      'queued' | 'running' | 'awaiting_permission' | 'succeeded' | 'failed' | 'cancelled'
    >();
    expectTypeOf<PermissionRequest['actions']>().toEqualTypeOf<('allow' | 'deny')[]>();
    expectTypeOf<LlmSyncArgs['callerId']>().toEqualTypeOf<string | undefined>();
    expect(providerSnapshot.status.state).toBe('ready');
    expect(taskRecord.status).toBe('awaiting_permission');
  });

  test('descriptor and errors have no runtime zod or other runtime imports', () => {
    for (const file of ['descriptor.ts', 'errors.ts']) {
      const source = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');
      expect(source, file).not.toMatch(/from ['"]zod['"]/);
      expect(source, file).not.toMatch(/require\(['"]zod['"]\)/);
      expect(source, file).not.toMatch(/^import\s+(?!type\b)/m);
      expect(source, file).not.toMatch(/^import\s*['"]/m);
    }
  });

  test('error helper defaults and sync mapping keep stable codes', () => {
    expect(errors.isLlmErrorCode('llm_permission_timeout')).toBe(true);
    expect(errors.isLlmErrorCode(42)).toBe(false);
    expect(errors.isToolErrorCode('permission_denied')).toBe(true);
    expect(errors.isToolErrorCode('llm_cancelled')).toBe(false);
    expect(errors.isRetryableLlmErrorCode('llm_timeout')).toBe(true);
    expect(errors.isRetryableLlmErrorCode('llm_auth_failed')).toBe(false);
    expect(errors.isRetryableLlmErrorCode('llm_interrupted')).toBe(true);
    expect(errors.createLlmErrorEnvelope({ code: 'llm_timeout', message: 'Late' })).toEqual({
      code: 'llm_timeout',
      message: 'Late',
      retryable: true,
    });
    expect(
      errors.createLlmErrorEnvelope({
        code: 'conflict',
        message: 'Taken',
        details: { taskId: 'task-1' },
      }),
    ).toEqual({
      code: 'conflict',
      message: 'Taken',
      retryable: false,
      details: { taskId: 'task-1' },
    });
    expect(
      errors.toSyncErrorEnvelope(
        errors.createLlmErrorEnvelope({
          code: 'not_found',
          message: 'Missing',
        }),
      ),
    ).toEqual({ code: 'not_found', message: 'Missing', retryable: false });
  });

  test('index re-exports descriptor, errors, resources and schemas', () => {
    expect(llmIndex.ProviderConfigSchema).toBe(schemas.ProviderConfigSchema);
    expect(llmIndex.createLlmErrorEnvelope).toBe(errors.createLlmErrorEnvelope);
    expect(llmIndex.llmSyncResources).toBe(resources.llmSyncResources);
    expect(llmIndex.LLM_ROUTE_FALLBACK_MAX_DEPTH).toBe(descriptor.LLM_ROUTE_FALLBACK_MAX_DEPTH);
  });
});

describe('LLM structural schemas', () => {
  test('valid wires round-trip through structural schemas', () => {
    expect(schemas.ProviderConfigSchema.parse(providerConfig)).toMatchObject({
      id: 'ollama-local',
      enabled: true,
    });
    expect(schemas.ProviderConfigSnapshotSchema.parse(providerSnapshot)).toMatchObject({
      status: { state: 'ready' },
      secretPresence: { apiKey: true },
    });
    expect(
      schemas.ProviderConfigMutationSchema.parse({
        action: 'upsert',
        config: providerConfig,
      }).action,
    ).toBe('upsert');
    expect(
      schemas.ProviderConfigMutationSchema.parse({
        action: 'set-secret',
        configId: 'ollama-local',
        field: 'apiKey',
        value: 'sk-secret',
      }).action,
    ).toBe('set-secret');
    expect(schemas.ToolPolicySchema.parse(toolPolicy).preapproved).toHaveLength(1);
    expect(schemas.ToolDefinitionSchema.parse(toolDefinition).name).toBe('web_search');
    expect(
      schemas.ToolCallSchema.parse({
        id: 'call-1',
        name: 'web_search',
        arguments: { query: 'x' },
      }).name,
    ).toBe('web_search');
    expect(
      schemas.ToolResultSchema.parse({
        callId: 'call-1',
        content: 'result',
        isError: false,
        truncated: true,
      }).truncated,
    ).toBe(true);
    expect(schemas.TaskSubmitRequestSchema.parse(taskSubmit).purpose).toBe('chat');
    expect(schemas.TaskRecordSchema.parse(taskRecord).status).toBe('awaiting_permission');
    expect(schemas.TaskQueryRequestSchema.parse({ taskId: 'task-1' }).taskId).toBe('task-1');
    expect(schemas.TaskCancelRequestSchema.parse({ taskId: 'task-1' }).taskId).toBe('task-1');
    expect(schemas.RoutingConfigSchema.parse(routingConfig).purposes.grading?.configId).toBe(
      'openai-main',
    );
    expect(schemas.PermissionRequestSchema.parse(permissionRequest).tool).toEqual({
      kind: 'mcp',
      server: 'docs',
      tool: 'search',
    });
    expect(
      schemas.PermissionResponseSchema.parse({
        requestId: 'perm-1',
        decision: 'allow',
        scope: 'task',
      }).scope,
    ).toBe('task');
    expect(schemas.McpServerConfigSchema.parse(mcpStdioConfig).transport).toBe('stdio');
    expect(schemas.McpServerSnapshotSchema.parse(mcpSnapshot).status).toBe('ready');
    expect(
      schemas.McpServerCatalogSchema.parse({
        serverId: 'docs',
        tools: [{ name: 'search', description: 'Search docs', inputSchema: { type: 'object' } }],
        refreshedAt: now,
        stale: false,
      }).tools,
    ).toHaveLength(1);
    expect(
      schemas.WebConfigSnapshotSchema.parse({
        allowPrivateNetwork: false,
        search: { endpoint: 'https://search.example/api', method: 'GET' },
        secretPresent: true,
      }).secretPresent,
    ).toBe(true);
    expect(
      schemas.ToolGroupsSettingsSchema.parse({
        enabled: true,
        groups: { web: true, core: false, plugin: false, mcp: true },
      }).groups.mcp,
    ).toBe(true);
  });

  test('provider and MCP snapshots exclude secret values', () => {
    const snapshot = schemas.ProviderConfigSnapshotSchema.parse({
      ...providerSnapshot,
      secret: 'sk-secret',
      apiKey: 'sk-secret',
    });
    expect(JSON.stringify(snapshot)).not.toContain('sk-secret');
    expect(snapshot).not.toHaveProperty('secret');
    expect(snapshot).not.toHaveProperty('apiKey');
    expect(() =>
      schemas.ProviderConfigSnapshotSchema.parse({
        ...providerSnapshot,
        secretPresence: { apiKey: 'sk-secret' },
      }),
    ).toThrow();
    const mcp = schemas.McpServerSnapshotSchema.parse({
      ...mcpSnapshot,
      env: { DOCS_TOKEN: 'sk-secret' },
      secretValues: { DOCS_TOKEN: 'sk-secret' },
    });
    expect(JSON.stringify(mcp)).not.toContain('sk-secret');
    expect(mcp).not.toHaveProperty('env');
    expect(mcp).not.toHaveProperty('secretValues');
    expect(() =>
      schemas.McpServerSnapshotSchema.parse({
        ...mcpSnapshot,
        secretPresence: { DOCS_TOKEN: 'sk-secret' },
      }),
    ).toThrow();
  });

  test('providers report optional displayable reasoning without breaking existing snapshots', () => {
    expect(
      schemas.ProviderConfigSnapshotSchema.parse(providerSnapshot).capabilities,
    ).not.toHaveProperty('reasoningStream');
    expect(
      schemas.ProviderCapabilitiesSchema.parse({
        ...providerSnapshot.capabilities,
        reasoningStream: true,
      }).reasoningStream,
    ).toBe(true);
    expect(
      schemas.ProviderCapabilitiesSchema.parse({
        ...providerSnapshot.capabilities,
        reasoningStream: false,
      }).reasoningStream,
    ).toBe(false);
    for (const reasoningStream of ['yes', 1, null, {}]) {
      expect(() =>
        schemas.ProviderCapabilitiesSchema.parse({
          ...providerSnapshot.capabilities,
          reasoningStream,
        }),
      ).toThrow();
    }
    expect(() =>
      schemas.ProviderConfigSnapshotSchema.parse({
        ...providerSnapshot,
        capabilities: { ...providerSnapshot.capabilities, reasoningStream: 'yes' },
      }),
    ).toThrow();
  });

  test('providers report probed isolated tutor MCP capability without upgrading old snapshots', () => {
    expect(
      schemas.ProviderConfigSnapshotSchema.parse(providerSnapshot).capabilities,
    ).not.toHaveProperty('isolatedMcpTools');
    expect(
      schemas.ProviderCapabilitiesSchema.parse({
        ...providerSnapshot.capabilities,
        isolatedMcpTools: true,
      }).isolatedMcpTools,
    ).toBe(true);
    expect(
      schemas.ProviderCapabilitiesSchema.parse({
        ...providerSnapshot.capabilities,
        isolatedMcpTools: false,
      }).isolatedMcpTools,
    ).toBe(false);
    for (const isolatedMcpTools of ['yes', 1, null, {}]) {
      expect(() =>
        schemas.ProviderCapabilitiesSchema.parse({
          ...providerSnapshot.capabilities,
          isolatedMcpTools,
        }),
      ).toThrow();
    }
    expect(() =>
      schemas.ProviderConfigSnapshotSchema.parse({
        ...providerSnapshot,
        capabilities: { ...providerSnapshot.capabilities, isolatedMcpTools: 'yes' },
      }),
    ).toThrow();
  });

  test('malformed and unknown variants are rejected', () => {
    expect(() =>
      schemas.ProviderConfigMutationSchema.parse({ action: 'install', configId: 'x' }),
    ).toThrow();
    expect(() =>
      schemas.ProviderConfigMutationSchema.parse({ action: 'remove', configId: '' }),
    ).toThrow();
    expect(() =>
      schemas.ProviderConfigSchema.parse({
        ...providerConfig,
        type: 'Bad Type',
      }),
    ).toThrow();
    expect(() => schemas.ToolPolicySchema.parse({ ...toolPolicy, unmatched: 'always' })).toThrow();
    expect(() => schemas.ToolPolicySchema.parse({ ...toolPolicy, denyMessage: '   ' })).toThrow();
    expect(() => schemas.ToolRefSchema.parse({ kind: 'plugin', name: 'x' })).toThrow();
    expect(() => schemas.TaskSubmitRequestSchema.parse({ ...taskSubmit, messages: [] })).toThrow();
    expect(() =>
      schemas.TaskSubmitRequestSchema.parse({ ...taskSubmit, budget: { maxWallMs: 0 } }),
    ).toThrow();
    expect(() =>
      schemas.TaskSubmitRequestSchema.parse({ ...taskSubmit, deadlineAt: '' }),
    ).toThrow();
    expect(() =>
      schemas.TaskSubmitRequestSchema.parse({
        ...taskSubmit,
        workspace: { kind: 'shared', id: '../escape' },
      }),
    ).toThrow();
    expect(() => schemas.TaskRecordSchema.parse({ ...taskRecord, status: 'paused' })).toThrow();
    expect(() =>
      schemas.PermissionResponseSchema.parse({ requestId: 'perm-1', decision: 'maybe' }),
    ).toThrow();
    expect(() =>
      schemas.PermissionRequestSchema.parse({ ...permissionRequest, source: 'custom' }),
    ).toThrow();
    expect(() =>
      schemas.McpServerMutationSchema.parse({ action: 'install', serverId: 'docs' }),
    ).toThrow();
    expect(() =>
      schemas.McpServerConfigSchema.parse({ ...mcpStdioConfig, transport: 'sse' }),
    ).toThrow();
    expect(() =>
      schemas.McpServerConfigSchema.parse({
        id: 'docs',
        label: 'Docs',
        enabled: true,
        transport: 'http',
        url: 'ftp://localhost/mcp',
        headerNames: [],
      }),
    ).toThrow();
    expect(() =>
      schemas.WebSearchBackendSchema.parse({ endpoint: 'file:///etc/passwd' }),
    ).toThrow();
    expect(() =>
      schemas.LlmErrorEnvelopeSchema.parse({
        code: 'llm_unknown',
        message: 'bad',
        retryable: false,
      }),
    ).toThrow();
  });

  test('bounds reject oversized secrets, permissions, tasks, schemas and routes', () => {
    expect(() =>
      schemas.ProviderConfigSchema.parse({
        ...providerConfig,
        settings: Object.fromEntries(
          Array.from({ length: descriptor.LLM_SETTINGS_MAX_KEYS + 1 }, (_, index) => [
            `key${index}`,
            index,
          ]),
        ),
      }),
    ).toThrow();
    expect(() =>
      schemas.ProviderConfigMutationSchema.parse({
        action: 'set-secret',
        configId: 'ollama-local',
        field: 'apiKey',
        value: 'x'.repeat(descriptor.LLM_SECRET_VALUE_MAX_LENGTH + 1),
      }),
    ).toThrow();
    expect(() =>
      schemas.ToolPolicySchema.parse({
        ...toolPolicy,
        preapproved: Array.from({ length: descriptor.LLM_TOOL_PREAPPROVED_MAX_COUNT + 1 }, () => ({
          kind: 'tool' as const,
          name: 'web_search',
        })),
      }),
    ).toThrow();
    expect(() =>
      schemas.TaskSubmitRequestSchema.parse({
        ...taskSubmit,
        messages: Array.from({ length: descriptor.LLM_MESSAGES_MAX_COUNT + 1 }, () => ({
          role: 'user' as const,
          content: 'x',
        })),
      }),
    ).toThrow();
    expect(() =>
      schemas.TaskSubmitRequestSchema.parse({
        ...taskSubmit,
        budget: { maxWallMs: descriptor.LLM_TASK_MAX_WALL_MS + 1 },
      }),
    ).toThrow();
    expect(() =>
      schemas.PermissionRequestSchema.parse({
        ...permissionRequest,
        argumentsPreview: 'x'.repeat(descriptor.LLM_PERMISSION_PREVIEW_MAX_LENGTH + 1),
      }),
    ).toThrow();
    expect(() =>
      schemas.PermissionRequestSchema.parse({
        ...permissionRequest,
        actions: ['allow', 'deny', 'allow'],
      }),
    ).toThrow();
    expect(() =>
      schemas.PermissionRequestSchema.parse({
        ...permissionRequest,
        actions: ['allow', 'allow'],
      }),
    ).toThrow();
    expect(() =>
      schemas.PermissionResponseSchema.parse({
        requestId: 'perm-1',
        decision: 'deny',
        message: 'x'.repeat(descriptor.LLM_PERMISSION_MESSAGE_MAX_LENGTH + 1),
      }),
    ).toThrow();
    expect(() =>
      schemas.ToolResultSchema.parse({
        callId: 'call-1',
        content: 'x'.repeat(descriptor.LLM_TOOL_RESULT_MAX_LENGTH + 1),
        isError: false,
      }),
    ).toThrow();
    expect(() =>
      schemas.LlmErrorEnvelopeSchema.parse({
        code: 'internal',
        message: 'failed',
        retryable: false,
        details: Object.fromEntries(
          Array.from({ length: errors.LLM_ERROR_DETAILS_MAX_ENTRIES + 1 }, (_, index) => [
            `detail${index}`,
            index,
          ]),
        ),
      }),
    ).toThrow();
    expect(() =>
      schemas.LlmErrorEnvelopeSchema.parse({
        code: 'internal',
        message: 'failed',
        retryable: false,
        details: { reason: 'x'.repeat(errors.LLM_ERROR_DETAILS_MAX_STRING_LENGTH + 1) },
      }),
    ).toThrow();
    let deep: Record<string, unknown> = { type: 'string' };
    for (let index = 0; index < 30; index += 1) {
      deep = { type: 'object', properties: { child: deep } };
    }
    expect(() => schemas.JsonSchemaSchema.parse(deep)).toThrow();
    expect(() =>
      schemas.JsonSchemaSchema.parse({
        enum: Array.from({ length: 300 }, (_, index) => `value-${index}`),
      }),
    ).not.toThrow();
    expect(() =>
      schemas.JsonSchemaSchema.parse({
        enum: Array.from({ length: 3000 }, (_, index) => `value-${index}`),
      }),
    ).toThrow();
    expect(() =>
      schemas.RouteSchema.parse({
        configId: 'a',
        fallback: [
          {
            configId: 'b',
            fallback: [
              { configId: 'c', fallback: [{ configId: 'd', fallback: [{ configId: 'e' }] }] },
            ],
          },
        ],
      }),
    ).toThrow();
    expect(() =>
      schemas.RouteSchema.parse({
        configId: 'a',
        fallback: Array.from(
          { length: descriptor.LLM_ROUTE_FALLBACK_MAX_COUNT + 1 },
          (_, index) => ({
            configId: `config-${index}`,
          }),
        ),
      }),
    ).toThrow();
  });

  test('schemas stay structural: no transforms, pipes, catches, preprocessing or passthrough', () => {
    const source = readFileSync(new URL('./schemas.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/\.(transform|pipe|catch|preprocess|passthrough)\s*\(/);
  });
});

describe('LLM sync resources and package exports', () => {
  test('package manifest exposes the LLM subpaths', () => {
    const manifest = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as { exports: Record<string, { types: string; import: string }> };
    expect(Object.keys(manifest.exports)).toEqual(
      expect.arrayContaining([
        './llm',
        './llm/descriptor',
        './llm/errors',
        './llm/resources',
        './llm/schemas',
      ]),
    );
    const expected: Record<string, string> = {
      llm: './dist/llm/index',
      'llm/descriptor': './dist/llm/descriptor',
      'llm/errors': './dist/llm/errors',
      'llm/resources': './dist/llm/resources',
      'llm/schemas': './dist/llm/schemas',
    };
    for (const [subpath, target] of Object.entries(expected)) {
      expect(manifest.exports[`./${subpath}`], subpath).toEqual({
        types: `${target}.d.ts`,
        import: `${target}.js`,
      });
    }
  });

  test('resource descriptors cover every LLM sync slice', () => {
    expect(Object.keys(resources.llmSyncResources)).toEqual([
      'providers',
      'toolSources',
      'toolGroups',
      'permissions',
      'routing',
      'recovery',
      'taskContent',
      'chatSessions',
      'chatTranscript',
    ]);
    expect(resources.llmSyncResources.providers.requestType).toBe('llm.providers.sync.request');
    expect(resources.llmSyncResources.toolSources.updateType).toBe('llm.toolSources.update');
    expect(resources.llmSyncResources.toolGroups.responseType).toBe('llm.toolGroups.sync.response');
    expect(resources.llmSyncResources.permissions.requestType).toBe('llm.permissions.sync.request');
    expect(resources.llmSyncResources.routing.updateType).toBe('llm.routing.update');
    expect(resources.llmSyncResources.taskContent).toMatchObject({
      kind: 'stream',
      prefix: 'llm.taskContent',
      requestType: 'llm.taskContent.sync.request',
      responseType: 'llm.taskContent.sync.response',
      updateType: 'llm.taskContent.update',
    });
    expect(resources.llmSyncResources.taskContent.key(taskContentArgs)).toBe('task-1');
    expectTypeOf<
      SyncArgsOf<typeof resources.LlmTaskContentResource>
    >().toEqualTypeOf<TaskContentSyncArgs>();
    expectTypeOf<
      SyncSnapshotOf<typeof resources.LlmTaskContentResource>
    >().toEqualTypeOf<TaskContentSnapshot>();
    expectTypeOf<
      SyncDeltaOf<typeof resources.LlmTaskContentResource>
    >().toEqualTypeOf<TaskContentDelta>();
    expectTypeOf<
      SyncLiveOf<typeof resources.LlmTaskContentResource>
    >().toEqualTypeOf<TaskContentDelta>();
    expect(resources.llmSyncResources.providers.kind).toBe('collection');
    expect(resources.llmSyncResources.providers.key({})).toBe(resources.LLM_SYNC_GLOBAL_SCOPE);
    expect(resources.llmSyncResources.permissions.key({ callerId: 'plugin:notes' })).toBe(
      'plugin:notes',
    );
    expect(resources.llmSyncResources.providers.itemId(providerSnapshot)).toBe('ollama-local');
    expect(
      resources.llmSyncResources.toolSources.itemId({
        id: 'mcp:docs',
        kind: 'mcp',
        server: mcpSnapshot,
      }),
    ).toBe('mcp:docs');
    expect(
      resources.llmSyncResources.toolGroups.itemId({ group: 'web', enabled: true, toolCount: 2 }),
    ).toBe('web');
    expect(resources.llmSyncResources.permissions.itemId(permissionRequest)).toBe('perm-1');
    expect(resources.llmSyncResources.routing.itemId(routingConfig)).toBe(
      resources.LLM_ROUTING_ITEM_ID,
    );
  });

  test('llm.taskContent stream schemas round-trip snapshot, delta and update frames', () => {
    const request = {
      type: 'llm.taskContent.sync.request',
      requestId: 'r1',
      args: taskContentArgs,
      subscribe: {},
      sync: { epoch: 'e1', afterSyncId: 4 },
      page: { direction: 'after', cursor: 4, limit: 20 },
    };
    expect(schemas.LlmTaskContentSchemas.request.parse(request)).toEqual(request);
    expect(
      schemas.LlmTaskContentSchemas.request.safeParse({
        ...request,
        args: { taskId: '' },
      }).success,
    ).toBe(false);
    expect(
      schemas.LlmTaskContentSchemas.request.safeParse({
        ...request,
        sync: { epoch: 'e1', afterSyncId: -1 },
      }).success,
    ).toBe(false);
    expect(
      schemas.LlmTaskContentSchemas.request.safeParse({
        ...request,
        args: { taskId: 'task-1', callerId: 'plugin:notes' },
      }).success,
    ).toBe(true);

    const snapshotResponse = {
      type: 'llm.taskContent.sync.response',
      payload: {
        requestId: 'r1',
        subscriptionId: 's1',
        sync: { mode: 'snapshot', epoch: 'e1', headSyncId: 9, reason: 'no_cursor' },
        snapshot: taskContentSnapshot,
        error: null,
      },
    };
    expect(schemas.LlmTaskContentSchemas.response.parse(snapshotResponse)).toEqual(
      snapshotResponse,
    );

    const deltaResponse = {
      type: 'llm.taskContent.sync.response',
      payload: {
        requestId: 'r2',
        sync: { mode: 'changes', epoch: 'e1', headSyncId: 10 },
        delta: taskContentDelta,
        error: null,
      },
    };
    expect(schemas.LlmTaskContentSchemas.response.parse(deltaResponse)).toEqual(deltaResponse);

    const update = {
      type: 'llm.taskContent.update',
      payload: {
        subscriptionId: 's1',
        epoch: 'e1',
        prevSyncId: 9,
        syncId: 10,
        event: taskContentDelta,
      },
    };
    expect(schemas.LlmTaskContentSchemas.update.parse(update)).toEqual(update);

    const invalidUpdates = [
      { ...update, type: 'llm.taskContent.delta' },
      { ...update, payload: { ...update.payload, syncId: -1 } },
      { ...update, payload: { ...update.payload, prevSyncId: 1.5 } },
      {
        ...update,
        payload: { ...update.payload, event: { ...taskContentDelta, kind: 'tool' } },
      },
      { ...update, payload: { ...update.payload, event: { ...taskContentDelta, seq: 0 } } },
      {
        ...update,
        payload: { ...update.payload, event: { ...taskContentDelta, delta: undefined } },
      },
    ];
    for (const invalid of invalidUpdates) {
      expect(schemas.LlmTaskContentSchemas.update.safeParse(invalid).success).toBe(false);
    }

    const invalidResponses = [
      {
        ...snapshotResponse,
        payload: {
          ...snapshotResponse.payload,
          snapshot: { ...taskContentSnapshot, status: 'paused' },
        },
      },
      {
        ...snapshotResponse,
        payload: {
          ...snapshotResponse.payload,
          snapshot: { ...taskContentSnapshot, truncated: 'no' },
        },
      },
      {
        ...snapshotResponse,
        payload: { ...snapshotResponse.payload, snapshot: { ...taskContentSnapshot, seq: -1 } },
      },
      {
        ...deltaResponse,
        payload: { ...deltaResponse.payload, delta: { ...taskContentDelta, kind: 'unknown' } },
      },
    ];
    for (const invalid of invalidResponses) {
      expect(schemas.LlmTaskContentSchemas.response.safeParse(invalid).success).toBe(false);
    }
  });

  test('sync snapshot, delta and update schemas validate each resource', () => {
    expect(
      schemas.LlmProvidersSnapshotSchema.parse({
        items: [{ syncId: 1, value: providerSnapshot }],
        meta: null,
      }).items,
    ).toHaveLength(1);
    expect(
      schemas.LlmProvidersDeltaSchema.parse({
        upserts: [{ syncId: 2, value: providerSnapshot }],
        removals: [{ id: 'removed-provider', syncId: 3 }],
      }).removals,
    ).toHaveLength(1);
    expect(
      schemas.LlmToolSourcesSnapshotSchema.parse({
        items: [
          {
            syncId: 1,
            value: {
              id: 'web',
              kind: 'builtin-web',
              config: { allowPrivateNetwork: false, search: null, secretPresent: false },
            },
          },
          { syncId: 2, value: { id: 'mcp:docs', kind: 'mcp', server: mcpSnapshot } },
          {
            syncId: 3,
            value: {
              id: 'core',
              kind: 'core',
              enabled: true,
              tools: [toolDefinition],
            },
          },
        ],
        meta: null,
      }).items,
    ).toHaveLength(3);
    expect(
      schemas.LlmToolGroupsSnapshotSchema.parse({
        items: [{ syncId: 1, value: { group: 'web', enabled: true, toolCount: 2 } }],
        meta: { enabled: true },
      }).meta,
    ).toEqual({ enabled: true });
    expect(
      schemas.LlmToolGroupsDeltaSchema.parse({
        upserts: [{ syncId: 2, value: { group: 'mcp', enabled: false, toolCount: 0 } }],
        removals: [],
        meta: { enabled: true },
      }).meta,
    ).toEqual({ enabled: true });
    expect(
      schemas.LlmPermissionsSnapshotSchema.parse({
        items: [{ syncId: 1, value: permissionRequest }],
        meta: { pendingCount: 1 },
      }).meta,
    ).toEqual({ pendingCount: 1 });
    const permissionUpdate = schemas.LlmPermissionsSchemas.update.parse({
      type: 'llm.permissions.update',
      payload: {
        subscriptionId: 'sub-1',
        epoch: 'epoch-1',
        prevSyncId: 1,
        syncId: 2,
        event: {
          upserts: [],
          removals: [{ id: 'perm-1', syncId: 2 }],
          meta: { pendingCount: 0 },
        },
      },
    });
    expect(permissionUpdate.payload.event.meta).toEqual({ pendingCount: 0 });
    expect(
      schemas.LlmRoutingSnapshotSchema.parse({
        items: [{ syncId: 1, value: routingConfig }],
        meta: null,
      }).items[0]?.value.defaultRoute.configId,
    ).toBe('ollama-local');
    expect(
      schemas.LlmRoutingDeltaSchema.parse({
        upserts: [{ syncId: 1, value: routingConfig }],
        removals: [],
      }).upserts,
    ).toHaveLength(1);
  });

  test('sync request and response envelopes reject malformed variants', () => {
    expect(() =>
      schemas.LlmProvidersSchemas.request.parse({
        type: 'llm.providers.sync.response',
        requestId: 'req-1',
        args: {},
      }),
    ).toThrow();
    expect(() =>
      schemas.LlmPermissionsSchemas.response.parse({
        type: 'llm.permissions.sync.response',
        payload: {
          requestId: 'req-1',
          error: { code: 'llm_unknown', message: 'bad', retryable: false },
        },
      }),
    ).toThrow();
    expect(
      schemas.LlmToolGroupsSchemas.response.parse({
        type: 'llm.toolGroups.sync.response',
        payload: {
          requestId: 'req-1',
          error: null,
          snapshot: { items: [], meta: { enabled: false } },
        },
      }).payload.snapshot,
    ).toEqual({ items: [], meta: { enabled: false } });
  });
});
