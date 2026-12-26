import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import {
  LLM_ERROR_CODES,
  LlmPermissionsSchemas,
  LlmProvidersSchemas,
  LlmRecoverySchemas,
  LlmRecoveryStatusSchema,
  LlmTaskContentSchemas,
  McpServerConfigSchema,
  PermissionRequestSchema,
  PermissionResponseSchema,
  JsonSchemaSchema,
  ProviderConfigSchema,
  ProviderConfigSnapshotSchema,
  ProviderModelCurationSchema,
  ProviderTypeMetadataSchema,
  RouteSchema,
  TaskRecordSchema,
  TaskSubmitRequestSchema,
  ToolDefinitionSchema,
  ToolGroupsSettingsSchema,
  ToolPolicySchema,
  ToolResultSchema,
  createLlmErrorEnvelope,
  isLlmErrorCode,
  isRetryableLlmErrorCode,
  isToolErrorCode,
  llmSyncResources,
  toSyncErrorEnvelope,
} from './index.js';

const providerConfig = {
  id: 'ollama-local',
  type: 'ollama',
  label: 'Local Ollama',
  enabled: true,
  settings: { baseUrl: 'http://127.0.0.1:11434', timeoutMs: 30_000 },
  tools: { enabled: true, disabledTools: [] },
};

const toolPolicy = {
  web: true,
  mcpServers: ['docs'],
  preapproved: [{ kind: 'mcp' as const, server: 'docs', tool: 'search' }],
  unmatched: 'ask' as const,
  denyMessage: 'Permission required.',
};

const taskRequest = {
  purpose: 'chat',
  idempotencyKey: 'task-1',
  messages: [{ role: 'user' as const, content: 'Explain probabilities.' }],
  requiredCapabilities: { structuredOutput: true, toolCalling: true },
  tools: { web: true, mcpServers: ['docs'] },
  toolPolicy,
  workspace: { kind: 'ephemeral' as const },
  budget: { maxWallMs: 10_000, maxOutputTokens: 400, maxCostUsd: 0.05 },
  deadlineAt: '2026-12-25T00:00:00.000Z',
};

describe('LLM descriptor and errors', () => {
  test('descriptor and errors have no runtime Zod import', () => {
    for (const file of ['descriptor.ts', 'errors.ts']) {
      const source = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');
      expect(source).not.toMatch(/from ['"]zod['"]/);
    }
  });

  test('error helpers classify codes and build envelopes', () => {
    expect(LLM_ERROR_CODES).toContain('llm_budget_exhausted');
    expect(isLlmErrorCode('llm_rate_limited')).toBe(true);
    expect(isLlmErrorCode('unknown')).toBe(false);
    expect(isToolErrorCode('tool_timeout')).toBe(true);
    expect(isToolErrorCode('llm_timeout')).toBe(false);
    expect(isRetryableLlmErrorCode('llm_unavailable')).toBe(true);
    expect(isRetryableLlmErrorCode('llm_auth_failed')).toBe(false);
    expect(
      createLlmErrorEnvelope({ code: 'llm_unavailable', message: 'Down', domainCode: 'net' }),
    ).toEqual({
      code: 'llm_unavailable',
      message: 'Down',
      retryable: true,
      domainCode: 'net',
    });
    expect(toSyncErrorEnvelope({ code: 'llm_timeout', message: 'Late', retryable: true })).toEqual({
      code: 'rejected',
      message: 'Late',
      retryable: true,
      domainCode: 'llm_timeout',
    });
    expect(
      toSyncErrorEnvelope({ code: 'llm_budget_exhausted', message: 'Stop', retryable: false }),
    ).toEqual({
      code: 'rejected',
      message: 'Stop',
      retryable: false,
      domainCode: 'llm_budget_exhausted',
    });
  });
});

describe('LLM schemas', () => {
  test('provider config and snapshot exclude secret values', () => {
    expect(ProviderConfigSchema.parse(providerConfig)).toMatchObject({ id: 'ollama-local' });
    expect(
      ProviderConfigSchema.parse({ ...providerConfig, settings: { port: 'nope' } }).settings,
    ).toEqual({ port: 'nope' });
    expect(() =>
      ProviderConfigSchema.parse({ ...providerConfig, settings: { port: {} } }),
    ).toThrow();
    const snapshot = ProviderConfigSnapshotSchema.parse({
      ...providerConfig,
      status: { state: 'ready' },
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
      },
      consents: { hostTools: false, network: false },
      secretPresence: { apiKey: true },
    });
    expect(snapshot.secretPresence).toEqual({ apiKey: true });
    expect(JSON.stringify(snapshot)).not.toContain('sk-secret');

    const curation = {
      manual: [
        {
          id: 'manual-model',
          label: 'Manual',
          contextWindow: 8192,
          pricing: { inputPerMillion: 1 },
        },
      ],
      hidden: ['hidden-model'],
    };
    expect(ProviderModelCurationSchema.parse(curation)).toEqual(curation);
    expect(ProviderConfigSchema.parse({ ...providerConfig, models: curation }).models).toEqual(
      curation,
    );
    expect(ProviderConfigSnapshotSchema.parse({ ...snapshot, models: curation }).models).toEqual(
      curation,
    );
    expect(() =>
      ProviderModelCurationSchema.parse({
        manual: [{ id: 'manual-model', thinkingOptions: ['   '] }],
        hidden: [],
      }),
    ).toThrow();
    expect(() =>
      ProviderTypeMetadataSchema.parse({
        type: 'omp',
        label: 'Oh My Pi',
        configFields: [
          {
            kind: 'select',
            key: 'mode',
            label: 'Mode',
            options: [{ value: '', label: 'Empty' }],
          },
        ],
      }),
    ).toThrow();
    expect(() =>
      ProviderTypeMetadataSchema.parse({
        type: 'omp',
        label: 'Oh My Pi',
        configFields: [
          {
            kind: 'toggle',
            key: 'enabled',
            label: 'Enabled',
            visibleWhen: { field: '   ', equals: true },
          },
        ],
      }),
    ).toThrow();
    expect(
      ProviderTypeMetadataSchema.parse({
        type: 'omp',
        label: 'Oh My Pi',
        configFields: [
          {
            kind: 'select',
            key: 'mode',
            label: 'Run mode',
            options: [{ value: 'headless', label: 'Headless' }],
            defaultValue: 'headless',
            required: false,
            visibleWhen: { field: 'command', equals: 'omp' },
          },
        ],
      }),
    ).toMatchObject({ type: 'omp', configFields: [{ kind: 'select', key: 'mode' }] });
  });

  test('tool policy, tool definition and result validate bounded wires', () => {
    expect(ToolPolicySchema.parse(toolPolicy).preapproved).toHaveLength(1);
    expect(() => ToolPolicySchema.parse({ ...toolPolicy, unmatched: 'always' })).toThrow();
    expect(() => ToolPolicySchema.parse({ ...toolPolicy, denyMessage: '   ' })).toThrow();
    const definition = ToolDefinitionSchema.parse({
      name: 'web_search',
      description: 'Search the web',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
      },
      source: { kind: 'builtin-web' },
      group: 'web',
      category: 'web',
      requiredGrant: 'web',
    });
    expect(definition.name).toBe('web_search');
    expect(
      ToolResultSchema.parse({
        callId: 'call-1',
        content: 'result',
        isError: false,
        truncated: true,
      }),
    ).toMatchObject({ callId: 'call-1', truncated: true });
  });

  test('task submission rejects malformed input and accepts requirements', () => {
    expect(TaskSubmitRequestSchema.parse(taskRequest).purpose).toBe('chat');
    expect(() => TaskSubmitRequestSchema.parse({ ...taskRequest, messages: [] })).toThrow();
    expect(() =>
      TaskSubmitRequestSchema.parse({ ...taskRequest, budget: { maxWallMs: 0 } }),
    ).toThrow();
    expect(() => TaskSubmitRequestSchema.parse({ ...taskRequest, deadlineAt: '' })).toThrow();
    expect(() =>
      TaskSubmitRequestSchema.parse({ ...taskRequest, requiredCapabilities: { unknown: true } }),
    ).not.toThrow();
    const route = { configId: 'provider-1', model: 'org/model:latest' };
    expect(TaskSubmitRequestSchema.parse({ ...taskRequest, route }).route).toEqual(route);
    expect(() =>
      TaskSubmitRequestSchema.parse({ ...taskRequest, route: { configId: 'p' } }),
    ).toThrow();
    expect(() =>
      TaskSubmitRequestSchema.parse({ ...taskRequest, route: { configId: 'p', model: '  ' } }),
    ).toThrow();
  });

  test('JSON schema and route fallbacks stay within bounds', () => {
    expect(
      JsonSchemaSchema.parse({ type: 'object', properties: { x: { type: 'string' } } }),
    ).toBeTruthy();
    let deep: Record<string, unknown> = { type: 'string' };
    for (let index = 0; index < 30; index += 1)
      deep = { type: 'object', properties: { child: deep } };
    expect(() => JsonSchemaSchema.parse(deep)).toThrow();
    expect(
      RouteSchema.parse({
        configId: 'ollama-local',
        model: 'llama3',
        fallback: [{ configId: 'openai-main', model: 'gpt-4o-mini' }],
      }).fallback,
    ).toHaveLength(1);
    expect(() =>
      RouteSchema.parse({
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
  });

  test('MCP config, permission flow and tool settings schemas', () => {
    expect(
      McpServerConfigSchema.parse({
        id: 'docs',
        label: 'Docs',
        enabled: true,
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
        envKeys: ['DOCS_TOKEN'],
      }).transport,
    ).toBe('stdio');
    expect(() =>
      McpServerConfigSchema.parse({
        id: 'docs',
        label: 'Docs',
        enabled: true,
        transport: 'http',
        url: 'http://localhost:1/mcp',
      }),
    ).toThrow();
    const permission = PermissionRequestSchema.parse({
      id: 'perm-1',
      taskId: 'task-1',
      callerId: 'plugin:notes',
      source: 'mcp',
      tool: { kind: 'mcp', server: 'docs', tool: 'search' },
      category: 'mcp',
      argumentsPreview: '{"q":"x"}',
      actions: ['allow', 'deny'],
      createdAt: '2026-12-24T00:00:00.000Z',
      expiresAt: '2026-12-25T00:00:00.000Z',
    });
    expect(permission.tool).toMatchObject({ kind: 'mcp', tool: 'search' });
    expect(
      PermissionResponseSchema.parse({ requestId: 'perm-1', decision: 'allow', scope: 'task' }),
    ).toMatchObject({ decision: 'allow' });
    expect(() =>
      PermissionResponseSchema.parse({ requestId: 'perm-1', decision: 'deny', message: ' ' }),
    ).toThrow();
    expect(
      ToolGroupsSettingsSchema.parse({
        enabled: true,
        groups: { web: true, core: false, plugin: false, mcp: true },
      }).groups.mcp,
    ).toBe(true);
  });

  test('sync resource descriptors and schemas are wired', () => {
    expect(Object.keys(llmSyncResources)).toEqual([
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
    expect(llmSyncResources.providers.requestType).toBe('llm.providers.sync.request');
    expect(LlmProvidersSchemas.request.shape.type.value).toBe('llm.providers.sync.request');
    expect(LlmPermissionsSchemas.response.shape.type.value).toBe('llm.permissions.sync.response');
    expect(
      LlmProvidersSchemas.response.shape.payload.shape.snapshot.parse({ items: [], meta: null }),
    ).toEqual({
      items: [],
      meta: null,
    });
    expect(
      LlmPermissionsSchemas.response.shape.payload.shape.snapshot.parse({
        items: [],
        meta: { pendingCount: 0 },
      }),
    ).toEqual({ items: [], meta: { pendingCount: 0 } });
    expect(
      LlmRecoveryStatusSchema.parse({
        state: 'degraded',
        admissionPaused: true,
        reason: 'Task storage is unavailable',
        operation: 'launch-save',
        taskId: 'task-1',
        pendingTransitions: 1,
        pendingPermissionWrites: 1,
        updatedAt: '2026-12-25T00:00:00.000Z',
      }).admissionPaused,
    ).toBe(true);
    expect(LlmRecoverySchemas.request.shape.type.value).toBe('llm.recovery.sync.request');
    expect(llmSyncResources.taskContent.kind).toBe('stream');
    expect(llmSyncResources.taskContent.updateType).toBe('llm.taskContent.update');
    expect(LlmTaskContentSchemas.request.shape.type.value).toBe('llm.taskContent.sync.request');
    expect(LlmTaskContentSchemas.response.shape.type.value).toBe('llm.taskContent.sync.response');
    expect(LlmTaskContentSchemas.update.shape.type.value).toBe('llm.taskContent.update');
  });

  test('task record schema round-trip', () => {
    const now = '2026-12-24T00:00:00.000Z';
    const record = TaskRecordSchema.parse({
      id: 'task-1',
      callerId: 'plugin:notes',
      idempotencyKey: 'task-1',
      payloadHash: 'abc',
      purpose: 'chat',
      request: {
        messages: taskRequest.messages,
        requiredCapabilities: taskRequest.requiredCapabilities,
        tools: taskRequest.tools,
        toolPolicy,
        workspace: { kind: 'ephemeral' as const },
        budget: taskRequest.budget,
        deadlineAt: taskRequest.deadlineAt,
      },
      routeSnapshot: {
        configId: 'ollama-local',
        providerType: 'ollama',
        model: 'llama3',
        toolPolicy: { preapproved: [], unmatched: 'deny' },
        workspaceId: null,
        fallbacks: [],
      },
      budget: { maxWallMs: 10_000 },
      deadlineAt: now,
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
      nextAttemptAt: '2026-12-24T00:00:05.000Z',
      schemaVersion: 2,
    });
    expect(record.status).toBe('awaiting_permission');
    expect(record.nextAttemptAt).toBe('2026-12-24T00:00:05.000Z');
  });
});
