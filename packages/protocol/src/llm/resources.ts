import { defineSyncCollection, defineSyncStream } from '../sync/descriptor.js';
import type { SyncCollectionDescriptor, SyncStreamDescriptor } from '../sync/descriptor.js';
import type {
  ChatSessionsEvent,
  ChatSessionsSnapshot,
  ChatSessionsSyncArgs,
  ChatTranscriptEvent,
  ChatTranscriptSnapshot,
  ChatTranscriptSyncArgs,
  LlmRecoveryStatus,
  LlmSyncArgs,
  PermissionRequest,
  PermissionSyncMeta,
  ProviderConfigSnapshot,
  RoutingConfig,
  TaskContentDelta,
  TaskContentSnapshot,
  TaskContentSyncArgs,
  ToolGroupState,
  ToolGroupsMeta,
  ToolSourceSnapshot,
} from './descriptor.js';

export const LLM_SYNC_GLOBAL_SCOPE = 'global';
export const LLM_ROUTING_ITEM_ID = 'routing';

function llmSyncKey(args: LlmSyncArgs): string {
  return args.callerId ?? LLM_SYNC_GLOBAL_SCOPE;
}

export const LlmProvidersResource: SyncCollectionDescriptor<
  'llm.providers',
  LlmSyncArgs,
  ProviderConfigSnapshot
> = defineSyncCollection<'llm.providers', LlmSyncArgs, ProviderConfigSnapshot>({
  prefix: 'llm.providers',
  key: llmSyncKey,
  itemId: (item) => item.id,
});

export const LlmToolSourcesResource: SyncCollectionDescriptor<
  'llm.toolSources',
  LlmSyncArgs,
  ToolSourceSnapshot
> = defineSyncCollection<'llm.toolSources', LlmSyncArgs, ToolSourceSnapshot>({
  prefix: 'llm.toolSources',
  key: llmSyncKey,
  itemId: (item) => item.id,
});

export const LlmToolGroupsResource: SyncCollectionDescriptor<
  'llm.toolGroups',
  LlmSyncArgs,
  ToolGroupState,
  ToolGroupsMeta
> = defineSyncCollection<'llm.toolGroups', LlmSyncArgs, ToolGroupState, ToolGroupsMeta>({
  prefix: 'llm.toolGroups',
  key: llmSyncKey,
  itemId: (item) => item.group,
});

export const LlmPermissionsResource: SyncCollectionDescriptor<
  'llm.permissions',
  LlmSyncArgs,
  PermissionRequest,
  PermissionSyncMeta
> = defineSyncCollection<'llm.permissions', LlmSyncArgs, PermissionRequest, PermissionSyncMeta>({
  prefix: 'llm.permissions',
  key: llmSyncKey,
  itemId: (item) => item.id,
});

export const LlmRoutingResource: SyncCollectionDescriptor<
  'llm.routing',
  LlmSyncArgs,
  RoutingConfig
> = defineSyncCollection<'llm.routing', LlmSyncArgs, RoutingConfig>({
  prefix: 'llm.routing',
  key: llmSyncKey,
  itemId: () => LLM_ROUTING_ITEM_ID,
});

export const LlmRecoveryResource: SyncCollectionDescriptor<
  'llm.recovery',
  LlmSyncArgs,
  LlmRecoveryStatus
> = defineSyncCollection<'llm.recovery', LlmSyncArgs, LlmRecoveryStatus>({
  prefix: 'llm.recovery',
  key: llmSyncKey,
  itemId: () => 'status',
});

export const LlmTaskContentResource: SyncStreamDescriptor<
  'llm.taskContent',
  TaskContentSyncArgs,
  TaskContentSnapshot,
  TaskContentDelta,
  TaskContentDelta
> = defineSyncStream<
  'llm.taskContent',
  TaskContentSyncArgs,
  TaskContentSnapshot,
  TaskContentDelta,
  TaskContentDelta
>({
  prefix: 'llm.taskContent',
  key: ({ taskId }) => taskId,
});

export const LlmChatSessionsResource: SyncStreamDescriptor<
  'llm.chatSessions',
  ChatSessionsSyncArgs,
  ChatSessionsSnapshot,
  ChatSessionsEvent,
  ChatSessionsEvent
> = defineSyncStream<
  'llm.chatSessions',
  ChatSessionsSyncArgs,
  ChatSessionsSnapshot,
  ChatSessionsEvent,
  ChatSessionsEvent
>({
  prefix: 'llm.chatSessions',
  key: () => LLM_SYNC_GLOBAL_SCOPE,
});

export const LlmChatTranscriptResource: SyncStreamDescriptor<
  'llm.chatTranscript',
  ChatTranscriptSyncArgs,
  ChatTranscriptSnapshot,
  ChatTranscriptEvent,
  ChatTranscriptEvent
> = defineSyncStream<
  'llm.chatTranscript',
  ChatTranscriptSyncArgs,
  ChatTranscriptSnapshot,
  ChatTranscriptEvent,
  ChatTranscriptEvent
>({
  prefix: 'llm.chatTranscript',
  key: ({ sessionId }) => sessionId,
});

export const llmSyncResources = {
  providers: LlmProvidersResource,
  toolSources: LlmToolSourcesResource,
  toolGroups: LlmToolGroupsResource,
  permissions: LlmPermissionsResource,
  routing: LlmRoutingResource,
  recovery: LlmRecoveryResource,
  taskContent: LlmTaskContentResource,
  chatSessions: LlmChatSessionsResource,
  chatTranscript: LlmChatTranscriptResource,
} as const;
