// LLM sync projections over the existing daemon versioned-collection seam.

import type { SyncCollectionDescriptor } from '@ophinion/protocol/sync/descriptor';
import type {
  LlmRecoveryStatus,
  LlmSyncArgs,
  PermissionRequest,
  PermissionSyncMeta,
  ProviderConfigSnapshot,
  RoutingConfig,
  ToolGroup,
  ToolGroupState,
  ToolGroupsMeta,
  ToolSourceSnapshot,
} from '@ophinion/protocol/llm';
import {
  LLM_ROUTING_ITEM_ID,
  TOOL_GROUPS,
  llmSyncResources,
  type ToolGroupsSettings,
} from '@ophinion/protocol/llm';
import {
  createMemoryCollectionBackend,
  type CollectionSourceState,
  type MemoryCollectionBackend,
  type SyncSequencer,
} from '../sync/index.js';

export interface ProjectionCollectionOptions<TItem, TMeta> {
  resource: SyncCollectionDescriptor<string, LlmSyncArgs, TItem, TMeta>;
  sequencer: SyncSequencer;
  meta: TMeta;
  items?: readonly TItem[];
  maxRetainedPartitions?: number;
  maxTombstones?: number;
  onError?: (error: unknown, args: LlmSyncArgs) => void;
  filterItem?: (args: LlmSyncArgs, item: TItem) => boolean;
  resolveMeta?: (args: LlmSyncArgs, items: readonly TItem[], current: TMeta) => TMeta;
}

/**
 * One LLM settings collection projected from an in-memory source map. Writes publish versioned
 * deltas through the shared daemon collection backend; reads reflect the latest map contents.
 */
export class SyncProjectionCollection<TItem, TMeta> {
  readonly backend: MemoryCollectionBackend<LlmSyncArgs, TItem, TMeta>;
  private readonly items = new Map<string, TItem>();
  private readonly resource: SyncCollectionDescriptor<string, LlmSyncArgs, TItem, TMeta>;
  private meta: TMeta;

  constructor(options: ProjectionCollectionOptions<TItem, TMeta>) {
    this.resource = options.resource;
    this.meta = options.meta;
    for (const item of options.items ?? []) this.items.set(this.resource.itemId(item), item);
    this.backend = createMemoryCollectionBackend({
      resource: options.resource,
      sequencer: options.sequencer,
      read: async (args): Promise<CollectionSourceState<TItem, TMeta>> => {
        const all = Array.from(this.items.values());
        const items = options.filterItem
          ? all.filter((item) => options.filterItem!(args, item))
          : all;
        const meta = options.resolveMeta ? options.resolveMeta(args, items, this.meta) : this.meta;
        return { items, meta };
      },
      ...(options.maxRetainedPartitions !== undefined
        ? { maxRetainedPartitions: options.maxRetainedPartitions }
        : {}),
      ...(options.maxTombstones !== undefined ? { maxTombstones: options.maxTombstones } : {}),
      ...(options.onError ? { onError: options.onError } : {}),
    });
  }

  get size(): number {
    return this.items.size;
  }

  get currentMeta(): TMeta {
    return this.meta;
  }

  getItem(id: string): TItem | undefined {
    return this.items.get(id);
  }

  hasItem(id: string): boolean {
    return this.items.has(id);
  }

  listItems(): TItem[] {
    return Array.from(this.items.values());
  }

  async upsert(args: LlmSyncArgs, item: TItem): Promise<void> {
    this.items.set(this.resource.itemId(item), item);
    await this.backend.upsert(args, item);
  }

  async remove(args: LlmSyncArgs, id: string): Promise<void> {
    this.items.delete(id);
    await this.backend.remove(args, id);
  }

  async setMeta(args: LlmSyncArgs, meta: TMeta): Promise<void> {
    this.meta = meta;
    await this.backend.setMeta(args, meta);
  }

  async replaceAll(args: LlmSyncArgs, state: CollectionSourceState<TItem, TMeta>): Promise<void> {
    this.items.clear();
    for (const item of state.items) this.items.set(this.resource.itemId(item), item);
    this.meta = state.meta;
    await this.backend.replaceAll(args, state);
  }

  flush(args: LlmSyncArgs): Promise<void> {
    return this.backend.flush(args);
  }

  evict(args: LlmSyncArgs): void {
    this.backend.evict(args);
  }

  close(): void {
    this.backend.close();
  }

  closeAndDrain(): Promise<void> {
    return this.backend.closeAndDrain();
  }
}

export interface LlmSyncProjectionsOptions {
  sequencer: SyncSequencer;
  maxRetainedPartitions?: number;
  maxTombstones?: number;
  onError?: (error: unknown, args: LlmSyncArgs) => void;
}

/** The five LLM settings projections, initially empty and tools disabled. */
export class LlmSyncProjections {
  readonly providers: SyncProjectionCollection<ProviderConfigSnapshot, null>;
  readonly toolSources: SyncProjectionCollection<ToolSourceSnapshot, null>;
  readonly toolGroups: SyncProjectionCollection<ToolGroupState, ToolGroupsMeta>;
  readonly permissions: SyncProjectionCollection<PermissionRequest, PermissionSyncMeta>;
  readonly routing: SyncProjectionCollection<RoutingConfig, null>;
  readonly recovery: SyncProjectionCollection<LlmRecoveryStatus, null>;

  constructor(options: LlmSyncProjectionsOptions) {
    const shared = {
      sequencer: options.sequencer,
      ...(options.maxRetainedPartitions !== undefined
        ? { maxRetainedPartitions: options.maxRetainedPartitions }
        : {}),
      ...(options.maxTombstones !== undefined ? { maxTombstones: options.maxTombstones } : {}),
      ...(options.onError ? { onError: options.onError } : {}),
    };
    this.providers = new SyncProjectionCollection({
      ...shared,
      resource: llmSyncResources.providers,
      meta: null,
    });
    this.toolSources = new SyncProjectionCollection({
      ...shared,
      resource: llmSyncResources.toolSources,
      meta: null,
    });
    this.toolGroups = new SyncProjectionCollection({
      ...shared,
      resource: llmSyncResources.toolGroups,
      meta: { enabled: false },
      items: TOOL_GROUPS.map((group) => ({ group, enabled: false, toolCount: 0 })),
    });
    this.permissions = new SyncProjectionCollection({
      ...shared,
      resource: llmSyncResources.permissions,
      meta: { pendingCount: 0 },
      filterItem: (args, item): boolean =>
        args.callerId === undefined || item.callerId === args.callerId,
      resolveMeta: (_args, items): PermissionSyncMeta => ({
        pendingCount: items.length,
      }),
    });
    this.routing = new SyncProjectionCollection({
      ...shared,
      resource: llmSyncResources.routing,
      meta: null,
    });
    this.recovery = new SyncProjectionCollection({
      ...shared,
      resource: llmSyncResources.recovery,
      meta: null,
    });
  }

  private async refreshPermissionMeta(args: LlmSyncArgs): Promise<void> {
    const count = this.permissions
      .listItems()
      .filter((item) => args.callerId === undefined || item.callerId === args.callerId).length;
    await this.permissions.setMeta(args, { pendingCount: count });
  }

  setProvider(args: LlmSyncArgs, item: ProviderConfigSnapshot): Promise<void> {
    return this.providers.upsert(args, item);
  }

  removeProvider(args: LlmSyncArgs, id: string): Promise<void> {
    return this.providers.remove(args, id);
  }

  setToolSource(args: LlmSyncArgs, item: ToolSourceSnapshot): Promise<void> {
    return this.toolSources.upsert(args, item);
  }

  removeToolSource(args: LlmSyncArgs, id: string): Promise<void> {
    return this.toolSources.remove(args, id);
  }

  async setToolGroups(
    args: LlmSyncArgs,
    settings: {
      enabled: boolean;
      groups: Partial<Record<ToolGroup, { enabled: boolean; toolCount: number }>>;
    },
  ): Promise<void> {
    await this.toolGroups.setMeta(args, { enabled: settings.enabled });
    for (const group of TOOL_GROUPS) {
      const current = settings.groups[group];
      if (current === undefined) continue;
      await this.toolGroups.upsert(args, {
        group,
        enabled: current.enabled,
        toolCount: current.toolCount,
      });
    }
  }

  async setPermission(args: LlmSyncArgs, request: PermissionRequest): Promise<void> {
    await this.permissions.upsert(args, request);
    await this.refreshPermissionMeta(args);
  }

  /** Publishes a pending permission to the global slice and its caller-scoped partition. */
  async publishPermission(request: PermissionRequest): Promise<void> {
    await this.setPermission({}, request);
    if (request.callerId !== undefined) {
      await this.setPermission({ callerId: request.callerId }, request);
    }
  }

  async removePermission(args: LlmSyncArgs, id: string): Promise<void> {
    const existing = this.permissions.getItem(id);
    await this.permissions.remove(args, id);
    await this.refreshPermissionMeta(args);
    if (args.callerId === undefined && existing?.callerId !== undefined) {
      const callerArgs: LlmSyncArgs = { callerId: existing.callerId };
      await this.permissions.backend.remove(callerArgs, id);
      await this.refreshPermissionMeta(callerArgs);
    }
  }

  /** Removes a pending permission from every partition that may have projected it. */
  async removePermissionById(id: string): Promise<void> {
    const existing = this.permissions.getItem(id);
    if (existing === undefined) return;
    await this.permissions.remove({}, id);
    await this.refreshPermissionMeta({});
    if (existing.callerId !== undefined) {
      const callerArgs: LlmSyncArgs = { callerId: existing.callerId };
      await this.permissions.backend.remove(callerArgs, id);
      await this.refreshPermissionMeta(callerArgs);
    }
  }

  async publishToolGroups(
    args: LlmSyncArgs,
    settings: ToolGroupsSettings,
    counts: Partial<Record<ToolGroup, number>> = {},
  ): Promise<void> {
    await this.toolGroups.setMeta(args, { enabled: settings.enabled });
    for (const group of TOOL_GROUPS) {
      await this.toolGroups.upsert(args, {
        group,
        enabled: settings.enabled && settings.groups[group],
        toolCount: counts[group] ?? 0,
      });
    }
  }

  setRouting(args: LlmSyncArgs, config: RoutingConfig): Promise<void> {
    return this.routing.upsert(args, config);
  }

  removeRouting(args: LlmSyncArgs = {}): Promise<void> {
    return this.routing.remove(args, LLM_ROUTING_ITEM_ID);
  }

  setRecovery(args: LlmSyncArgs, status: LlmRecoveryStatus): Promise<void> {
    return this.recovery.upsert(args, status);
  }

  async flushAll(args: LlmSyncArgs = {}): Promise<void> {
    await Promise.all([
      this.providers.flush(args),
      this.toolSources.flush(args),
      this.toolGroups.flush(args),
      this.permissions.flush(args),
      this.routing.flush(args),
      this.recovery.flush(args),
    ]);
  }

  async closeAndDrain(): Promise<void> {
    await Promise.all([
      this.providers.closeAndDrain(),
      this.toolSources.closeAndDrain(),
      this.toolGroups.closeAndDrain(),
      this.permissions.closeAndDrain(),
      this.routing.closeAndDrain(),
      this.recovery.closeAndDrain(),
    ]);
  }

  close(): void {
    this.providers.close();
    this.toolSources.close();
    this.toolGroups.close();
    this.permissions.close();
    this.routing.close();
    this.recovery.close();
  }
}

export function createLlmSyncProjections(options: LlmSyncProjectionsOptions): LlmSyncProjections {
  return new LlmSyncProjections(options);
}
