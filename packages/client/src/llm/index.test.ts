import { describe, expect, test } from 'vitest';
import type {
  PermissionRequest,
  ProviderConfigSnapshot,
  TaskRecord,
  TaskSubmitRequest,
} from '@ophinion/protocol/llm';
import { llmSyncResources } from '@ophinion/protocol/llm';
import { SyncedStoreRegistry, SyncRpcError } from '../sync/index.js';
import { FakeHost } from '../sync/test-utils/fake-host.js';
import {
  LLM_SETTINGS_REQUEST_TYPE,
  LLM_SETTINGS_RESPONSE_TYPE,
  LlmSettingsError,
  createLlmSettingsClient,
  openLlmSyncStores,
} from './index.js';

const flush = async (turns = 8): Promise<void> => {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
};

const provider = (
  id: string,
  status: ProviderConfigSnapshot['status']['state'],
): ProviderConfigSnapshot => ({
  id,
  type: 'ollama',
  label: `Provider ${id}`,
  enabled: true,
  settings: { endpoint: 'http://localhost:11434' },
  tools: { enabled: true, disabledTools: [] },
  status: { state: status },
  capabilities: {
    structuredOutput: true,
    streaming: true,
    vision: false,
    toolCalling: true,
    harnessTools: false,
    coreMcpTools: false,
    toolCategories: ['web'],
    permissionTiers: ['no_tools'],
    usageReporting: true,
    costReporting: true,
    modelDiscovery: true,
  },
  catalog: { models: [{ id: 'model-a', label: 'Model A', supportsTools: true }] },
  consents: { hostTools: false, network: false },
  secretPresence: { apiKey: true },
});

function taskRecord(id: string): TaskRecord {
  return {
    id,
    callerId: 'local',
    idempotencyKey: `key-${id}`,
    payloadHash: 'hash',
    purpose: 'chat',
    request: { messages: [{ role: 'user', content: 'hi' }] },
    routeSnapshot: {
      configId: 'cfg-1',
      providerType: 'omp',
      model: 'model-a',
      toolPolicy: { preapproved: [], unmatched: 'deny' },
      fallbacks: [],
    },
    budget: { maxWallMs: 10_000 },
    deadlineAt: '2030-01-01T00:00:00.000Z',
    status: 'running',
    attempts: 0,
    createdAt: '2026-12-25T00:00:00.000Z',
    result: null,
    error: null,
    usage: null,
    toolCalls: { total: 0, events: [] },
    permissionSummary: { requested: 0, allowed: 0, denied: 0, timedOut: 0 },
    workspaceId: null,
    schemaVersion: 1,
  };
}

const pendingPermission: PermissionRequest = {
  id: 'perm-1',
  taskId: 'task-1',
  callerId: 'caller-1',
  source: 'mcp',
  tool: { kind: 'mcp', server: 'docs', tool: 'search' },
  actions: ['allow', 'deny'],
  createdAt: '2026-12-25T00:00:00.000Z',
  expiresAt: '2026-12-25T00:01:00.000Z',
};

function snapshotPayload(
  epoch: string,
  headSyncId: number,
  items: unknown[],
  meta: unknown = null,
): Record<string, unknown> {
  return {
    requestId: 'snapshot',
    sync: { mode: 'snapshot', epoch, headSyncId },
    snapshot: {
      items: items.map((value, index) => ({
        syncId: headSyncId - items.length + index + 1,
        value,
      })),
      meta,
    },
    error: null,
  };
}

function updateFrame(
  subscriptionId: string,
  epoch: string,
  prevSyncId: number,
  syncId: number,
  event: Record<string, unknown>,
): Record<string, unknown> {
  return { subscriptionId, epoch, prevSyncId, syncId, event };
}

describe('client LLM sync helpers', () => {
  test('opens the recovery slice and receives snapshot and live degradation updates', async () => {
    const host = new FakeHost();
    const registry = new SyncedStoreRegistry({ host });
    const stores = openLlmSyncStores(registry);
    stores.recovery.subscribe(() => {});
    await host.subscriptions[0]?.waitForObserver();
    const ready = {
      state: 'ready',
      admissionPaused: false,
      pendingTransitions: 0,
      pendingPermissionWrites: 0,
      updatedAt: '2026-12-25T00:00:00.000Z',
    };
    host.acceptObserve(0, snapshotPayload('e1', 1, [ready]));
    await flush();
    expect(stores.recovery.getSnapshot().data?.byId.get('status')).toEqual(ready);

    const sub = host.subscriptions[0]!;
    const degraded = {
      state: 'degraded',
      admissionPaused: true,
      reason: 'Task storage is unavailable',
      operation: 'launch-save',
      taskId: 'task-1',
      pendingTransitions: 0,
      pendingPermissionWrites: 0,
      updatedAt: '2026-12-25T00:00:01.000Z',
    };
    sub.emit(
      updateFrame(sub.subscriptionId ?? 'sub-1', 'e1', 1, 2, {
        upserts: [{ syncId: 2, value: degraded }],
        removals: [],
      }) as never,
    );
    await flush();
    expect(stores.recovery.getSnapshot().data?.byId.get('status')).toEqual(degraded);
  });

  test('initial snapshots, live propagation to two clients, permission visibility/removal and secret absence', async () => {
    const hostA = new FakeHost();
    const hostB = new FakeHost();
    const registryA = new SyncedStoreRegistry({ host: hostA });
    const registryB = new SyncedStoreRegistry({ host: hostB });
    const storesA = openLlmSyncStores(registryA);
    const storesB = openLlmSyncStores(registryB);
    storesA.providers.subscribe(() => {});
    storesB.providers.subscribe(() => {});
    storesA.permissions.subscribe(() => {});
    storesB.permissions.subscribe(() => {});
    await hostA.subscriptions[0]?.waitForObserver();
    await hostA.subscriptions[1]?.waitForObserver();
    await hostB.subscriptions[0]?.waitForObserver();
    await hostB.subscriptions[1]?.waitForObserver();

    const initialProvider = provider('ollama-local', 'ready');
    hostA.acceptObserve(0, snapshotPayload('e1', 1, [initialProvider]));
    hostB.acceptObserve(0, snapshotPayload('e1', 1, [initialProvider]));
    hostA.acceptObserve(1, snapshotPayload('e1', 2, [], { pendingCount: 0 }));
    hostB.acceptObserve(1, snapshotPayload('e1', 2, [], { pendingCount: 0 }));
    await flush();
    expect(storesA.providers.getSnapshot().status).toBe('ready');
    expect(storesA.providers.getSnapshot().data?.byId.get('ollama-local')?.secretPresence).toEqual({
      apiKey: true,
    });
    expect(storesB.providers.getSnapshot().data?.byId.get('ollama-local')).toBeDefined();

    const subA = hostA.subscriptions[0]!;
    const subB = hostB.subscriptions[0]!;
    const updated = provider('ollama-local', 'unreachable');
    const providerEvent = {
      upserts: [{ syncId: 3, value: updated }],
      removals: [],
    };
    subA.emit(updateFrame(subA.subscriptionId ?? 'sub-1', 'e1', 1, 3, providerEvent) as never);
    subB.emit(updateFrame(subB.subscriptionId ?? 'sub-1', 'e1', 1, 3, providerEvent) as never);
    await flush();
    expect(storesA.providers.getSnapshot().data?.byId.get('ollama-local')?.status.state).toBe(
      'unreachable',
    );
    expect(storesB.providers.getSnapshot().data?.byId.get('ollama-local')?.status.state).toBe(
      'unreachable',
    );

    const permSubA = hostA.subscriptions[1]!;
    const permSubB = hostB.subscriptions[1]!;
    const permissionEvent = {
      upserts: [{ syncId: 4, value: pendingPermission }],
      removals: [],
      meta: { pendingCount: 1 },
    };
    permSubA.emit(
      updateFrame(permSubA.subscriptionId ?? 'sub-2', 'e1', 2, 4, permissionEvent) as never,
    );
    permSubB.emit(
      updateFrame(permSubB.subscriptionId ?? 'sub-2', 'e1', 2, 4, permissionEvent) as never,
    );
    await flush();
    expect(storesA.permissions.getSnapshot().data?.meta).toEqual({ pendingCount: 1 });
    expect(storesA.permissions.getSnapshot().data?.byId.get('perm-1')?.tool).toEqual({
      kind: 'mcp',
      server: 'docs',
      tool: 'search',
    });
    expect(storesB.permissions.getSnapshot().data?.byId.get('perm-1')).toBeDefined();

    const client = createLlmSettingsClient(hostA, { requestIdFactory: () => 'cmd-1' });
    const responsePromise = client.respondToPermission({
      requestId: 'perm-1',
      decision: 'allow',
      scope: 'once',
    });
    const request = hostA.requests.at(-1)!;
    expect(request.message).toEqual({
      type: LLM_SETTINGS_REQUEST_TYPE,
      requestId: 'cmd-1',
      action: 'respondToPermission',
      args: { requestId: 'perm-1', decision: 'allow', scope: 'once' },
    });
    expect(request.responseType).toBe(LLM_SETTINGS_RESPONSE_TYPE);
    request.resolve({
      requestId: 'cmd-1',
      action: 'respondToPermission',
      result: {
        resolution: {
          requestId: 'perm-1',
          taskId: 'task-1',
          decision: 'allow',
          resolvedAt: '2026-12-25T00:00:30.000Z',
        },
      },
      error: null,
    });
    expect(await responsePromise).toMatchObject({
      resolution: { requestId: 'perm-1', decision: 'allow' },
    });

    const removed = {
      upserts: [],
      removals: [{ id: 'perm-1', syncId: 5 }],
      meta: { pendingCount: 0 },
    };
    permSubA.emit(updateFrame(permSubA.subscriptionId ?? 'sub-2', 'e1', 4, 5, removed) as never);
    permSubB.emit(updateFrame(permSubB.subscriptionId ?? 'sub-2', 'e1', 4, 5, removed) as never);
    await flush();
    expect(storesA.permissions.getSnapshot().data?.items).toEqual([]);
    expect(storesA.permissions.getSnapshot().data?.meta).toEqual({ pendingCount: 0 });
    expect(storesB.permissions.getSnapshot().data?.meta).toEqual({ pendingCount: 0 });
    expect(storesA.toolGroups.getSnapshot().data).toBeNull();
    expect(llmSyncResources.toolGroups.prefix).toBe('llm.toolGroups');
    registryA.clear();
    registryB.clear();
  });

  test('all typed settings commands use daemon action names and propagate structured errors', async () => {
    const host = new FakeHost();
    let nextId = 0;
    const client = createLlmSettingsClient(host, {
      requestIdFactory: () => `req-${++nextId}`,
    });
    const callWithResult = async (
      action: string,
      invoke: () => Promise<unknown>,
      result: unknown,
    ): Promise<unknown> => {
      const promise = invoke();
      const request = host.requests.at(-1)!;
      expect(request.message.action).toBe(action);
      expect(request.message.type).toBe(LLM_SETTINGS_REQUEST_TYPE);
      request.resolve({
        requestId: request.message.requestId,
        action,
        result,
        error: null,
      });
      return promise;
    };

    expect(
      await callWithResult(
        'setProviderConfig',
        () => client.setProviderConfig(provider('cfg-1', 'ready')),
        { snapshot: provider('cfg-1', 'ready') },
      ),
    ).toMatchObject({ snapshot: { id: 'cfg-1' } });
    expect(
      await callWithResult(
        'setSecret',
        () => client.setSecret('provider', 'cfg-1', 'apiKey', 'secret-do-not-echo'),
        {
          target: 'provider',
          id: 'cfg-1',
          key: 'apiKey',
          present: true,
          presence: { apiKey: true },
        },
      ),
    ).toMatchObject({ present: true });
    expect(
      await callWithResult('clearSecret', () => client.clearSecret('provider', 'cfg-1', 'apiKey'), {
        target: 'provider',
        id: 'cfg-1',
        key: 'apiKey',
        present: false,
        presence: { apiKey: false },
      }),
    ).toMatchObject({ present: false });
    expect(
      await callWithResult('testProvider', () => client.testProvider('cfg-1'), {
        snapshot: provider('cfg-1', 'ready'),
      }),
    ).toMatchObject({ snapshot: { id: 'cfg-1' } });
    expect(
      await callWithResult('refreshCatalog', () => client.refreshCatalog('cfg-1'), {
        snapshot: provider('cfg-1', 'ready'),
      }),
    ).toMatchObject({ snapshot: { id: 'cfg-1' } });
    expect(
      await callWithResult(
        'setMcpServer',
        () =>
          client.setMcpServer({
            action: 'upsert',
            server: {
              id: 'docs',
              label: 'Docs',
              enabled: true,
              transport: 'stdio',
              command: 'node',
              args: [],
              envKeys: [],
            },
          }),
        { serverId: 'docs', removed: false, snapshot: null },
      ),
    ).toMatchObject({ serverId: 'docs' });
    expect(
      await callWithResult('testMcpServer', () => client.testMcpServer('docs'), {
        snapshot: null,
      }),
    ).toEqual({ snapshot: null });
    expect(
      await callWithResult('refreshMcpCatalog', () => client.refreshMcpCatalog('docs'), {
        snapshot: null,
      }),
    ).toEqual({ snapshot: null });
    expect(
      await callWithResult('setToolsEnabled', () => client.setToolsEnabled(true), {
        settings: { enabled: true, groups: { web: false, core: false, plugin: false, mcp: false } },
      }),
    ).toMatchObject({ settings: { enabled: true } });
    expect(
      await callWithResult('setToolGroup', () => client.setToolGroup('web', true), {
        settings: { enabled: true, groups: { web: true, core: false, plugin: false, mcp: false } },
      }),
    ).toMatchObject({ settings: { groups: { web: true } } });
    expect(
      await callWithResult(
        'setRouting',
        () => client.setRouting({ defaultRoute: { configId: 'cfg-1' }, purposes: {} }),
        { routing: { defaultRoute: { configId: 'cfg-1' }, purposes: {} } },
      ),
    ).toMatchObject({ routing: { defaultRoute: { configId: 'cfg-1' } } });
    expect(
      await callWithResult(
        'setGrant',
        () => client.setGrant({ target: 'caller', callerId: 'c', grants: ['llm.generate'] }),
        { target: 'caller', callerId: 'c', grants: ['llm.generate'] },
      ),
    ).toMatchObject({ target: 'caller' });
    expect(
      await callWithResult('setConsent', () => client.setConsent('network', true), {
        consents: { web: false, network: true, host: false, privateNetwork: false },
      }),
    ).toMatchObject({ consents: { network: true } });
    expect(
      await callWithResult(
        'setWebConfig',
        () => client.setWebConfig({ allowPrivateNetwork: true }),
        {
          snapshot: { allowPrivateNetwork: true, search: null, secretPresent: false },
        },
      ),
    ).toMatchObject({ snapshot: { allowPrivateNetwork: true } });
    const submitRequestBody: TaskSubmitRequest = {
      idempotencyKey: 'key-task-1',
      purpose: 'chat',
      messages: [{ role: 'user', content: 'hi' }],
      budget: { maxWallMs: 10_000 },
      deadlineAt: '2030-01-01T00:00:00.000Z',
      route: { configId: 'cfg-1', model: 'openai/gpt-4o' },
    };
    const submitPromise = client.submitTask(submitRequestBody);
    const submitRequest = host.requests.at(-1)!;
    expect(submitRequest.message).toEqual({
      type: LLM_SETTINGS_REQUEST_TYPE,
      requestId: submitRequest.message.requestId,
      action: 'submitTask',
      args: submitRequestBody,
    });
    submitRequest.resolve({
      requestId: submitRequest.message.requestId,
      action: 'submitTask',
      result: { taskId: 'task-1', status: 'queued', deduplicated: false },
      error: null,
    });
    await expect(submitPromise).resolves.toEqual({
      taskId: 'task-1',
      status: 'queued',
      deduplicated: false,
    });
    expect(
      await callWithResult('getTask', () => client.getTask('task-1'), {
        task: taskRecord('task-1'),
      }),
    ).toEqual({ task: taskRecord('task-1') });
    expect(
      await callWithResult('cancelTask', () => client.cancelTask('task-1'), {
        taskId: 'task-1',
        status: 'cancelled',
        cancelled: true,
      }),
    ).toEqual({ taskId: 'task-1', status: 'cancelled', cancelled: true });

    const errorPromise = client.getTask('task-2');
    const errorRequest = host.requests.at(-1)!;
    errorRequest.resolve({
      requestId: errorRequest.message.requestId,
      action: 'getTask',
      result: null,
      error: {
        code: 'provider_config_invalid',
        message: 'settings.endpoint is required',
        retryable: false,
        details: { field: 'settings.endpoint' },
      },
    });
    await expect(errorPromise).rejects.toMatchObject({
      name: 'LlmSettingsError',
      envelope: {
        code: 'provider_config_invalid',
        message: 'settings.endpoint is required',
        details: { field: 'settings.endpoint' },
      },
    });

    const rpcPromise = client.refreshCatalog('cfg-1');
    host.requests
      .at(-1)!
      .reject(
        new SyncRpcError({ code: 'unavailable', message: 'daemon unavailable', retryable: true }),
      );
    await expect(rpcPromise).rejects.toBeInstanceOf(SyncRpcError);
    await expect(rpcPromise).rejects.toMatchObject({
      envelope: { code: 'unavailable', retryable: true },
    });

    const beforeInvalid = host.requests.length;
    await expect(
      client.respondToPermission({ requestId: 'perm-1', decision: 'maybe' as never }),
    ).rejects.toBeInstanceOf(LlmSettingsError);
    expect(host.requests).toHaveLength(beforeInvalid);

    const beforeMalformed = host.requests.length;
    for (const malformed of [
      { action: 'getTask', result: { task: taskRecord('task-1') }, error: null },
      { requestId: 42, action: 'getTask', result: { task: taskRecord('task-1') }, error: null },
      {
        requestId: 'wrong',
        action: 'getTask',
        result: { task: taskRecord('task-1') },
        error: null,
      },
      { requestId: 'req-bad', action: 7, result: { task: taskRecord('task-1') }, error: null },
      {
        requestId: 'req-bad',
        action: 'cancelTask',
        result: { taskId: 'task-1', status: 'cancelled', cancelled: true },
        error: null,
      },
      { requestId: 'req-bad', action: 'getTask', error: null },
    ]) {
      const promise = client.getTask('task-1');
      const requestId = host.requests.at(-1)!.message.requestId as string;
      const payload =
        'requestId' in malformed
          ? {
              ...malformed,
              requestId: malformed.requestId === 'req-bad' ? requestId : malformed.requestId,
            }
          : malformed;
      host.requests.at(-1)!.resolve(payload);
      await expect(promise).rejects.toMatchObject({
        name: 'LlmSettingsError',
        envelope: { code: 'internal' },
      });
    }
    expect(host.requests.slice(beforeMalformed)).toHaveLength(6);

    const badEnvelope = client.getTask('task-1');
    const badEnvelopeRequest = host.requests.at(-1)!;
    badEnvelopeRequest.resolve({
      requestId: badEnvelopeRequest.message.requestId,
      action: 'getTask',
      result: null,
      error: { code: 'internal', message: 'x'.repeat(10_000), retryable: false },
    });
    await expect(badEnvelope).rejects.toMatchObject({
      name: 'LlmSettingsError',
      envelope: { code: 'internal', message: 'Settings response error is malformed' },
    });
  });
});
