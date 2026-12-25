import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import type {
  McpServerCatalog,
  McpServerConfig,
  McpServerSnapshot,
  PermissionRequest,
  ProviderCapabilities,
  ProviderConfigField,
  ProviderConfigSnapshot,
  ProviderStatusInfo,
  ToolGroupState,
} from '@ophinion/protocol/llm';
import { llmSyncResources } from '@ophinion/protocol/llm';
import type { SyncResponsePayload } from '@ophinion/protocol/sync/descriptor';
import {
  SyncSequencer,
  createInMemorySyncDelivery,
  createMemoryCollectionBackend,
  handleSyncRequest,
  type SyncDeliveryMessage,
} from '../sync/index.js';
import { TestItems } from '../sync/test-fixtures.js';
import { ConfigStore } from './config.js';
import { GrantStore } from './grants.js';
import { PermissionEngine } from './permissions.js';
import { ProviderRegistry, type ProviderAdapter } from './registry.js';
import { SecretStore, providerSecretKey } from './secrets.js';
import {
  createLlmSettingsRouter,
  type LlmSettingsDeps,
  type LlmSettingsMcpPort,
  type LlmSettingsRequest,
} from './settings.js';
import { createLlmSyncProjections } from './sync-projection.js';

const provider = (id: string): ProviderConfigSnapshot => ({
  id,
  type: 'ollama',
  label: id,
  enabled: true,
  settings: {},
  tools: { enabled: true, disabledTools: [] },
  status: { state: 'ready' },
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
  catalog: { models: [] },
  consents: { hostTools: false, network: false },
  secretPresence: { apiKey: true },
});

describe('LLM sync projections', () => {
  test('publish versioned snapshots, deltas and live updates with bounded meta', async () => {
    const sequencer = new SyncSequencer();
    const projections = createLlmSyncProjections({ sequencer });
    const initial = await projections.providers.backend.read({}, undefined);
    expect(initial.mode).toBe('snapshot');
    if (initial.mode !== 'snapshot') throw new Error('expected snapshot');
    expect(initial.snapshot.items).toEqual([]);

    const groups = await projections.toolGroups.backend.read({}, undefined);
    if (groups.mode !== 'snapshot') throw new Error('expected snapshot');
    expect(groups.snapshot.meta).toEqual({ enabled: false });
    expect(groups.snapshot.items).toHaveLength(4);

    const frames: unknown[] = [];
    const unsubscribe = projections.providers.backend.subscribe({}, (frame) => frames.push(frame));
    await projections.setProvider({}, provider('ollama-local'));
    const after = await projections.providers.backend.read(
      {},
      { epoch: initial.epoch, afterSyncId: initial.headSyncId },
    );
    expect(after.mode).toBe('changes');
    if (after.mode !== 'changes') throw new Error('expected changes');
    expect(after.delta.upserts).toHaveLength(1);
    expect(frames).toHaveLength(1);
    unsubscribe();

    const permission = {
      id: 'perm-1',
      taskId: 'task-1',
      callerId: 'plugin:notes',
      source: 'mcp' as const,
      tool: { kind: 'mcp' as const, server: 'docs', tool: 'search' },
      actions: ['allow' as const, 'deny' as const],
      createdAt: '2026-12-24T00:00:00.000Z',
      expiresAt: '2026-12-25T00:00:00.000Z',
    };
    await projections.setPermission({}, permission);
    const pending = await projections.permissions.backend.read({}, undefined);
    if (pending.mode !== 'snapshot') throw new Error('expected snapshot');
    expect(pending.snapshot.meta).toEqual({ pendingCount: 1 });
    expect(pending.snapshot.items[0]?.value.id).toBe('perm-1');
    await projections.removePermission({}, 'perm-1');
    const cleared = await projections.permissions.backend.read({}, undefined);
    if (cleared.mode !== 'snapshot') throw new Error('expected snapshot');
    expect(cleared.snapshot.meta).toEqual({ pendingCount: 0 });

    await projections.setRecovery(
      {},
      {
        state: 'degraded',
        admissionPaused: true,
        reason: 'Task storage is unavailable',
        operation: 'launch-save',
        taskId: 'task-1',
        pendingTransitions: 0,
        pendingPermissionWrites: 0,
        updatedAt: '2026-12-25T00:00:00.000Z',
      },
    );
    const recovery = await projections.recovery.backend.read({}, undefined);
    if (recovery.mode !== 'snapshot') throw new Error('expected snapshot');
    expect(recovery.snapshot.items[0]?.value).toMatchObject({
      state: 'degraded',
      admissionPaused: true,
      operation: 'launch-save',
    });

    await projections.closeAndDrain();
  });

  test('integration: initial snapshots, two-client live updates, permissions, secret absence and unrelated sync continuity', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ophinion-sync-projection-'));
    try {
      const secrets = new SecretStore({ dataDir });
      await secrets.reload();
      const configStore = new ConfigStore({ dataDir, secrets });
      const state: {
        status: ProviderStatusInfo;
        catalog: { models: Array<{ id: string; label: string; supportsTools: boolean }> };
      } = {
        status: { state: 'ready' },
        catalog: { models: [{ id: 'model-a', label: 'Model A', supportsTools: true }] },
      };
      const registry = new ProviderRegistry({
        secretPresence: (configId, field) => secrets.hasSync(providerSecretKey(configId, field)),
      });
      const fields: ProviderConfigField[] = [
        { key: 'endpoint', label: 'Endpoint', kind: 'text', required: true },
        { key: 'apiKey', label: 'API Key', kind: 'secret' },
      ];
      registry.register({
        type: 'test-provider',
        label: 'Test Provider',
        configFields: fields,
        createAdapter: (): ProviderAdapter => ({
          capabilities: (): ProviderCapabilities => ({
            structuredOutput: true,
            streaming: false,
            vision: false,
            toolCalling: true,
            harnessTools: false,
            coreMcpTools: false,
            webTools: true,
            toolCategories: ['web', 'other'],
            permissionTiers: ['no_tools'],
            usageReporting: true,
            costReporting: true,
            modelDiscovery: true,
          }),
          status: async () => state.status,
          listCatalog: async () => state.catalog,
        }),
      });
      class IntegrationMcp implements LlmSettingsMcpPort {
        readonly servers = new Map<string, McpServerSnapshot>();
        fail = false;
        async upsertServer(entry: {
          config: McpServerConfig;
          secrets?: Readonly<Record<string, string>>;
        }): Promise<void> {
          const server = entry.config;
          const keys = server.transport === 'stdio' ? server.envKeys : server.headerNames;
          const secretPresence: Record<string, boolean> = {};
          for (const key of keys) secretPresence[key] = true;
          const base = {
            id: server.id,
            label: server.label,
            enabled: server.enabled,
            status: server.enabled ? ('unknown' as const) : ('disabled' as const),
            catalogStale: false,
            tools: [],
            secretPresence,
          };
          this.servers.set(
            server.id,
            server.transport === 'stdio'
              ? {
                  ...base,
                  transport: 'stdio',
                  command: server.command,
                  args: [...server.args],
                  ...(server.cwd !== undefined ? { cwd: server.cwd } : {}),
                  envKeys: [...server.envKeys],
                }
              : {
                  ...base,
                  transport: 'http',
                  url: server.url,
                  headerNames: [...server.headerNames],
                },
          );
        }
        async removeServer(serverId: string): Promise<void> {
          this.servers.delete(serverId);
        }
        getSnapshot(serverId: string): McpServerSnapshot | undefined {
          return this.servers.get(serverId);
        }
        listSnapshots(): McpServerSnapshot[] {
          return [...this.servers.values()];
        }
        async refreshCatalog(serverId: string): Promise<McpServerCatalog> {
          const current = this.servers.get(serverId);
          if (!current) throw new Error('missing server');
          if (this.fail) {
            this.servers.set(serverId, {
              ...current,
              status: 'failed',
              diagnostic: 'refresh failed',
              catalogStale: true,
            });
            return {
              serverId,
              tools: current.tools,
              refreshedAt: '2026-12-25T00:00:00.000Z',
              stale: true,
            };
          }
          const tools = [
            {
              name: 'search',
              description: 'Search docs',
              inputSchema: { type: 'object', properties: {} },
            },
          ];
          this.servers.set(serverId, { ...current, status: 'ready', tools });
          return { serverId, tools, refreshedAt: '2026-12-25T00:00:00.000Z', stale: false };
        }
      }
      const grants = new GrantStore();
      const engine = new PermissionEngine({ permissionTimeoutMs: 60_000 });
      const mcp = new IntegrationMcp();
      const sequencer = new SyncSequencer();
      const projections = createLlmSyncProjections({ sequencer });
      const deps: LlmSettingsDeps = {
        configStore,
        secrets,
        registry,
        grants,
        permissions: engine,
        mcp,
        projections,
        reportError: () => undefined,
      };
      const router = createLlmSettingsRouter(deps);
      const send = async (
        action: LlmSettingsRequest['action'],
        args: unknown,
        callerId = 'caller-1',
      ) =>
        router.handle({ requestId: `seed-${action}`, action, args } as LlmSettingsRequest, {
          callerId,
          admin: true,
        });
      const providerSecret = 'provider-secret-value';
      const mcpSecret = 'mcp-secret-value';
      for (const response of [
        await send('setProviderConfig', {
          config: {
            id: 'cfg-1',
            type: 'test-provider',
            label: 'Provider 1',
            enabled: true,
            settings: { endpoint: 'https://provider.example.test' },
            tools: { enabled: true, disabledTools: [] },
          },
        }),
        await send('setSecret', {
          target: 'provider',
          id: 'cfg-1',
          key: 'apiKey',
          value: providerSecret,
        }),
        await send('setMcpServer', {
          mutation: {
            action: 'upsert',
            server: {
              id: 'docs',
              label: 'Docs',
              enabled: true,
              transport: 'stdio',
              command: 'node',
              args: ['docs.js'],
              envKeys: ['API_KEY'],
            },
            secretValues: { API_KEY: mcpSecret },
          },
        }),
        await send('setToolsEnabled', { enabled: true }),
        await send('setToolGroup', { group: 'mcp', enabled: true }),
        await send('setRouting', {
          routing: { defaultRoute: { configId: 'cfg-1', model: 'model-a' }, purposes: {} },
        }),
      ]) {
        expect(response.error).toBeNull();
      }
      await router.flush();

      const delivery = createInMemorySyncDelivery();
      const sent: Array<{ type: string; payload: Record<string, unknown>; source?: object }> = [];
      const emitForSource = (message: SyncDeliveryMessage, source?: object): void => {
        sent.push({
          type: message.type,
          payload: message.payload as Record<string, unknown>,
          source,
        });
      };
      const clientA = { name: 'client-a' };
      const clientB = { name: 'client-b' };
      const subscribeAll = async (source: object, prefix: string): Promise<void> => {
        const requests = [
          { resource: llmSyncResources.providers, backend: projections.providers.backend },
          { resource: llmSyncResources.toolSources, backend: projections.toolSources.backend },
          { resource: llmSyncResources.toolGroups, backend: projections.toolGroups.backend },
          { resource: llmSyncResources.permissions, backend: projections.permissions.backend },
          { resource: llmSyncResources.routing, backend: projections.routing.backend },
        ] as const;
        for (const [index, entry] of requests.entries()) {
          await handleSyncRequest({
            resource: entry.resource as never,
            backend: entry.backend as never,
            delivery,
            emitForSource,
            request: { requestId: `${prefix}-${index}`, args: {}, subscribe: {} },
            sourceSocket: source,
            authorize: () => {},
          });
        }
      };
      await subscribeAll(clientA, 'a');
      await subscribeAll(clientB, 'b');
      const response = (
        requestId: string,
        source: object,
        type: string,
      ): SyncResponsePayload<unknown, unknown> => {
        const found = sent.find(
          (entry) =>
            entry.type === type && entry.payload.requestId === requestId && entry.source === source,
        );
        if (!found) throw new Error(`missing response ${requestId}`);
        return found.payload as unknown as SyncResponsePayload<unknown, unknown>;
      };
      const providerSnapshot = response('a-0', clientA, llmSyncResources.providers.responseType)
        .snapshot as { items: Array<{ value: ProviderConfigSnapshot }> };
      expect(providerSnapshot.items.map((item) => item.value.id)).toEqual(['cfg-1']);
      expect(providerSnapshot.items[0]?.value.secretPresence).toEqual({ apiKey: true });
      const toolSnapshot = response('a-1', clientA, llmSyncResources.toolSources.responseType)
        .snapshot as { items: Array<{ value: { id: string; kind: string } }> };
      expect(toolSnapshot.items.map((item) => item.value.id).sort()).toEqual([
        'core',
        'docs',
        'web',
      ]);
      const groupSnapshot = response('a-2', clientA, llmSyncResources.toolGroups.responseType)
        .snapshot as { meta: { enabled: boolean }; items: Array<{ value: ToolGroupState }> };
      expect(groupSnapshot.meta).toEqual({ enabled: true });
      const permissionSnapshot = response('a-3', clientA, llmSyncResources.permissions.responseType)
        .snapshot as { items: unknown[]; meta: { pendingCount: number } };
      expect(permissionSnapshot).toMatchObject({ items: [], meta: { pendingCount: 0 } });
      const routingSnapshot = response('a-4', clientA, llmSyncResources.routing.responseType)
        .snapshot as { items: Array<{ value: { defaultRoute: { configId: string } } }> };
      expect(routingSnapshot.items[0]?.value.defaultRoute.configId).toBe('cfg-1');
      expect(JSON.stringify(sent)).not.toContain(providerSecret);
      expect(JSON.stringify(sent)).not.toContain(mcpSecret);

      // Provider status change propagates live to both clients.
      state.status = { state: 'unreachable', diagnostic: 'offline' };
      await expect(send('testProvider', { configId: 'cfg-1' })).resolves.toMatchObject({
        error: null,
      });
      await router.flush();
      const providerUpdates = (source: object) =>
        sent.filter(
          (entry) =>
            entry.type === llmSyncResources.providers.updateType && entry.source === source,
        );
      expect(providerUpdates(clientA).length).toBeGreaterThan(0);
      expect(providerUpdates(clientB).length).toBeGreaterThan(0);
      expect(JSON.stringify(providerUpdates(clientB))).toContain('unreachable');

      // MCP status/catalog changes propagate live and keep secret absence.
      mcp.fail = true;
      await send('refreshMcpCatalog', { serverId: 'docs' });
      await router.flush();
      const toolUpdates = (source: object) =>
        sent.filter(
          (entry) =>
            entry.type === llmSyncResources.toolSources.updateType && entry.source === source,
        );
      expect(JSON.stringify(toolUpdates(clientB))).toContain('catalogStale');
      expect(JSON.stringify(toolUpdates(clientB))).not.toContain(mcpSecret);

      // Pending permission is visible on both clients and response removes it.
      const authorization = engine.authorize({
        taskId: 'task-1',
        callerId: 'caller-1',
        source: { kind: 'builtin-web' },
        tool: { kind: 'tool', name: 'web_read' },
        policy: { preapproved: [], unmatched: 'ask' },
      });
      for (let index = 0; index < 10 && engine.pendingCount() === 0; index += 1) {
        await Promise.resolve();
      }
      const pending = engine.listPending()[0] as PermissionRequest;
      await router.flush();
      const permissionUpdates = (source: object) =>
        sent.filter(
          (entry) =>
            entry.type === llmSyncResources.permissions.updateType && entry.source === source,
        );
      expect(JSON.stringify(permissionUpdates(clientA))).toContain(pending.id);
      expect(JSON.stringify(permissionUpdates(clientB))).toContain(pending.id);
      const respond = await router.handle(
        {
          requestId: 'respond-1',
          action: 'respondToPermission',
          args: { requestId: pending.id, decision: 'allow' },
        },
        { callerId: 'caller-1' },
      );
      expect(respond.error).toBeNull();
      expect(await authorization).toMatchObject({ decision: 'allow' });
      await router.flush();
      const removal = permissionUpdates(clientB).find((entry) => {
        const payload = entry.payload as {
          event?: { removals?: Array<{ id: string }> };
        };
        return payload.event?.removals?.some((item) => item.id === pending.id) === true;
      });
      expect(removal).toBeDefined();
      const lastPermission = permissionUpdates(clientB).at(-1)?.payload as {
        event?: { meta?: { pendingCount: number } };
      };
      expect(lastPermission.event?.meta).toEqual({ pendingCount: 0 });

      // Unrelated collection sync continues while provider/MCP failures are reported.
      const items = new Map<string, { id: string; label: string }>([
        ['a', { id: 'a', label: 'A' }],
      ]);
      const itemsBackend = createMemoryCollectionBackend({
        resource: TestItems,
        sequencer,
        read: async () => ({
          items: [...items.values()].map((item) => ({ ...item })),
          meta: { total: items.size },
        }),
      });
      const clientC = { name: 'client-c' };
      await handleSyncRequest({
        resource: TestItems,
        backend: itemsBackend,
        delivery,
        emitForSource,
        request: { requestId: 'c-0', args: { listId: 'main' }, subscribe: {} },
        sourceSocket: clientC,
        authorize: () => {},
      });
      state.status = { state: 'unreachable' };
      await send('testProvider', { configId: 'cfg-1' });
      const next = { id: 'b', label: 'B' };
      items.set(next.id, next);
      await itemsBackend.upsert({ listId: 'main' }, next);
      const itemUpdates = sent.filter(
        (entry) => entry.type === TestItems.updateType && entry.source === clientC,
      );
      expect(itemUpdates).toHaveLength(1);
      expect(JSON.stringify(sent)).not.toContain(providerSecret);
      expect(JSON.stringify(sent)).not.toContain(mcpSecret);

      await itemsBackend.closeAndDrain();
      await delivery.close();
      await router.flush();
      await projections.closeAndDrain();
      await engine.shutdown();
      router.dispose();
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
