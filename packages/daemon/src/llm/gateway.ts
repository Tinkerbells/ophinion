// Daemon LLM gateway: authorized task submission, durable lifecycle, model and harness tool
// loops, permission pause/resume, budgets/retry/structured output, structured errors, private
// logs and graceful shutdown. All external boundaries are injected for deterministic tests.

import { randomUUID } from 'node:crypto';
import {
  ChatTurnTutorSchema,
  TaskSubmitRequestSchema,
  type CatalogModel,
  type ChatTurn,
  type LlmErrorCode,
  type LlmErrorEnvelope,
  type LlmRecoveryStatus,
  type PermissionRequest,
  type PermissionResolution,
  type PermissionResponse,
  type ProviderCapabilities,
  type ProviderConfig,
  type ProviderConfigSnapshot,
  type RouteSnapshot,
  type RoutingConfig,
  type SpendingCapConfig,
  type TaskMessage,
  type TaskRecord,
  type TaskRequest,
  type TaskResult,
  type TaskStatus,
  type TaskSubmitRequest,
  type TaskSubmitResponse,
  type ToolGrants,
  type ToolPolicy,
  type WebConfigSnapshot,
} from '@ophinion/protocol/llm';
import { createLlmErrorEnvelope } from '@ophinion/protocol/llm/errors';
import {
  createSafeLogger,
  GatewayError,
  boundedDiagnostic,
  redactSecrets,
  toGatewayErrorEnvelope,
  type SafeLogger,
  type StructuredLogSink,
} from './errors.js';
import type { ChatSessionCoordinator } from './chat-coordinator.js';
import { LOCAL_RUNTIME_CALLER_ID } from './settings.js';
import { TaskEventBuffer, TaskEventSubscriptions, type TaskEvent } from './events.js';
import {
  EXERCISE_GENERATION_CALLER_ID,
  EXERCISE_GENERATION_PURPOSE,
  GrantStore,
  isToolFreeRequest,
  intersectToolGrants,
  isTutorChatRequest,
  isTutorToolName,
  requestedRequiresTools,
  type GrantRevocation,
} from './grants.js';
import {
  isValidToolPolicyShape,
  PermissionEngine,
  type PermissionDecision,
  type PermissionEvent,
  type PermissionLogEntry,
  type PermissionRespondResult,
} from './permissions.js';
import {
  resolveTaskRoute,
  routeKeyForPurpose,
  type RouteResolutionFailure,
  type RoutingEnvironment,
} from './routing.js';
import {
  TaskQueue,
  type TaskQueueScheduler,
  type TaskQueueState,
  type TaskQueueStorageFailure,
  type TaskRunContext,
  type TaskRunOutcome,
} from './task-queue.js';
import { hashTaskPayload, TASK_STORE_SCHEMA_VERSION, TaskStore } from './task-store.js';
import { usageDeltaKey, UsageLedgerUnavailableError } from './usage-ledger.js';
import {
  createTaskToolkit,
  ToolRegistry,
  type TaskToolkit,
  type ToolRegistration,
} from './tools.js';
import { WorkspaceError, WorkspaceManager, type WorkspaceHandle } from './workspace.js';
import { PeriodSpendTracker, TaskBudgetTracker } from './usage.js';
import {
  createRetryController,
  isTransientFailure,
  RetryController,
  type RetryPolicyOptions,
} from './retry.js';
import { validateResponseSchema } from './structured-output.js';
import { LlmProviderError, type ProviderClient } from './providers/types.js';
import type { FetchLike, ProviderRuntimeDeps } from './providers/types.js';
import { createOpenAiCompatibleAdapter } from './providers/openai-compatible.js';
import { createAnthropicAdapter } from './providers/anthropic.js';
import { createOllamaAdapter } from './providers/ollama.js';
import { createClaudeCodeAdapter } from './providers/claude-code.js';
import { createCodexAdapter } from './providers/codex.js';
import { createOmpAdapter } from './providers/omp.js';
import { createPiAdapter } from './providers/pi.js';
import { createAcpAdapter } from './providers/acp.js';
import type { HarnessAdapter, HarnessRunDeps } from './providers/harness-process.js';
import type { ProviderRegistry } from './registry.js';
import type { SecretStore } from './secrets.js';
import type { BuiltinWebTools } from './web-tools.js';
import type { McpManager } from './mcp.js';
import type { TaskMcpEndpoint } from './mcp-server.js';
import type { TaskMcpTokenRegistry } from './token-registry.js';
import type { LlmSyncProjections } from './sync-projection.js';
import { ModelToolLoop } from './model-tool-loop.js';
import { HarnessExecution } from './harness-execution.js';
import { TaskContentService } from './task-content.js';
import { SyncSequencer } from '../sync/index.js';
import {
  gatewayErrorFromEnvelope,
  nowIso,
  TaskExecution,
  type AttemptPermissionRequest,
  type ProviderUsageDelta,
  type TaskContentEvent,
} from './task-execution.js';

export type { GatewayActiveState, TaskContentEvent } from './task-execution.js';

export const DEFAULT_GATEWAY_MAX_TOOL_CALLS = 8;
export const MAX_GATEWAY_TOOL_CALLS = 64;
export const DEFAULT_GATEWAY_TOOL_TIMEOUT_MS = 15_000;
export const DEFAULT_GATEWAY_RESULT_CAP_BYTES = 32 * 1024;
export const DEFAULT_GATEWAY_PERMISSION_TIMEOUT_MS = 60_000;
export const DEFAULT_GATEWAY_MAX_EVENT_BUFFERS = 128;
export const DEFAULT_GATEWAY_MAX_EVENT_SUBSCRIPTIONS = 1024;
export const DEFAULT_GATEWAY_MAX_PENDING_SUBMISSIONS = 1024;
export const DEFAULT_STORAGE_RECOVERY_INITIAL_DELAY_MS = 1_000;
export const DEFAULT_STORAGE_RECOVERY_MAX_DELAY_MS = 30_000;
export const DEFAULT_STORAGE_RECOVERY_MULTIPLIER = 2;
const MAX_STORAGE_RECOVERY_DELAY_MS = 600_000;
const MAX_PENDING_USAGE_SETTLEMENTS = 1024;
const MAX_USAGE_REPLAY_ROUNDS = 64;
const HARNESS_PROVIDER_TYPES = new Set(['claude-code', 'codex', 'omp', 'pi', 'acp']);

export interface TutorGateway {
  authorized(record: TaskRecord): boolean;
  tools(record: TaskRecord): ToolRegistration[];
  discard(taskId: string): void;
  prepare(record: TaskRecord): TaskMessage[];
  allowed(callerId: string, chat: ChatTurn): boolean;
  /** Explicit per-model choice: false vetoes route-named discovery, undefined defers to route. */
  discoveryGranted?(modelId: string): boolean | undefined;
}

export interface LlmGatewayOptions {
  clock?: () => number;
  scheduler?: TaskQueueScheduler;
  idFactory?: () => string;
  providers: ProviderRegistry;
  getRoutingConfig: () => RoutingConfig | undefined;
  grants: GrantStore;
  taskStore: TaskStore;
  chat?: ChatSessionCoordinator;
  permissions?: PermissionEngine;
  queue?: TaskQueue;
  workspace?: WorkspaceManager;
  tools?: ToolRegistry;
  webTools?: BuiltinWebTools;
  mcp?: McpManager;
  tokenRegistry?: TaskMcpTokenRegistry;
  mcpEndpoint?: TaskMcpEndpoint;
  mcpEndpointUrl?: string;
  /** Resolves the bound runtime MCP endpoint URL at task run time. */
  getMcpEndpointUrl?: () => string | undefined;
  /** Overrides the CLI entry invoked by the provisioned workspace shim. */
  cliEntry?: string;
  fetch?: FetchLike;
  secrets?: SecretStore;
  resolveSecret?: (
    config: ProviderConfig,
    field: string,
  ) => string | undefined | Promise<string | undefined>;
  clientFactory?: (config: ProviderConfig, providerType: string) => ProviderClient | undefined;
  harnessAdapters?:
    Record<string, HarnessAdapter> | ((config: ProviderConfig) => HarnessAdapter | undefined);
  harnessRunDeps?: Partial<HarnessRunDeps>;
  getProviderSnapshot?: (configId: string) => ProviderConfigSnapshot | undefined;
  getWebConfig?: () => WebConfigSnapshot | undefined;
  /** Explicit per-model tutor consent hooks; ordinary turns never use tutor tools. */
  tutor?: TutorGateway;
  logger?: SafeLogger;
  logSink?: StructuredLogSink;
  redactionSecrets?: readonly string[];
  onError?: (error: unknown, context: { operation: string; taskId?: string }) => void;
  onPermissionRequest?: (request: PermissionRequest) => void;
  onPermissionResolved?: (resolution: PermissionResolution) => void;
  /** Observes ephemeral task content segment/delta events; never persisted or logged. */
  onTaskContent?: (event: TaskContentEvent) => void;
  /** Shared ephemeral task content service; defaults to an isolated in-memory instance. */
  taskContent?: TaskContentService;
  projections?: LlmSyncProjections;
  maxToolCalls?: number;
  toolTimeoutMs?: number;
  resultCapBytes?: number;
  permissionTimeoutMs?: number;
  queueConcurrency?: number;
  queueCapacity?: number;
  maxAttempts?: number;
  retry?: RetryPolicyOptions;
  spendingCap?: SpendingCapConfig | (() => SpendingCapConfig | undefined);
  maxEventBuffers?: number;
  maxTaskEventSubscriptions?: number;
  maxPendingSubmissions?: number;
  unattended?: boolean | ((task: TaskRecord) => boolean);
  storageRecovery?: StorageRecoveryOptions;
}

export interface StorageRecoveryOptions {
  initialDelayMs?: number;
  maxDelayMs?: number;
  multiplier?: number;
}

interface PendingPermissionMutation {
  request: PermissionRequest;
  putPending: boolean;
  awaitingPending: boolean;
  resolution?: PermissionResolution;
}

interface PendingUsageSettlement {
  delta: ProviderUsageDelta;
  nowMs: number;
}

interface ActiveMeta {
  routeKey: string;
  effectiveGrants: ToolGrants;
}

// Private job results have their own owner, but never a separate, persistent permission.
function grantPrincipal(callerId: string): string {
  return callerId === EXERCISE_GENERATION_CALLER_ID ? LOCAL_RUNTIME_CALLER_ID : callerId;
}

function policyRequestsTools(policy: ToolPolicy | undefined): boolean {
  if (!policy) return false;
  if (policy.web === true || policy.network === true) return true;
  if ((policy.mcpServers?.length ?? 0) > 0 || (policy.mcpTools?.length ?? 0) > 0) return true;
  if (policy.coreTools === true) return true;
  if (Array.isArray(policy.coreTools) && policy.coreTools.length > 0) return true;
  if ((policy.pluginTools?.length ?? 0) > 0) return true;
  return policy.harnessTier === 'workspace' || policy.harnessTier === 'host';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function copyJson<T>(value: T): T {
  return structuredClone(value);
}

function errorEnvelopeFromFailure(failure: RouteResolutionFailure): GatewayError {
  return new GatewayError({
    code: failure.error.code,
    message: failure.error.message,
    retryable: failure.error.retryable,
    ...(failure.error.domainCode !== undefined ? { domainCode: failure.error.domainCode } : {}),
    ...(failure.error.details !== undefined ? { details: failure.error.details } : {}),
  });
}

export class LlmGateway {
  readonly providers: ProviderRegistry;
  readonly grants: GrantStore;
  readonly taskStore: TaskStore;
  readonly permissions: PermissionEngine;
  readonly queue: TaskQueue;
  readonly clock: () => number;
  readonly scheduler: TaskQueueScheduler;
  readonly taskContent: TaskContentService;
  private readonly options: LlmGatewayOptions;
  private readonly idFactory: () => string;
  private readonly logger: SafeLogger;
  private readonly knownSecrets = new Set<string>();
  private readonly secrets: SecretStore | undefined;
  private readonly retry: RetryController;
  private readonly maxToolCalls: number;
  private readonly toolTimeoutMs: number;
  private readonly resultCapBytes: number;
  private readonly permissionTimeoutMs: number;
  private readonly maxEventBuffers: number;
  private readonly eventBuffers = new Map<string, TaskEventBuffer>();
  private readonly eventSubscriptions: TaskEventSubscriptions;
  private readonly lastStatus = new Map<string, TaskStatus>();
  private readonly active = new Map<string, TaskExecution>();
  private readonly activeMeta = new Map<string, ActiveMeta>();
  private readonly activeRunPromises = new Set<Promise<unknown>>();
  private readonly permissionChains = new Map<string, Promise<void>>();
  private readonly awaitingMarks = new Map<string, Promise<void>>();
  private periodTracker: PeriodSpendTracker | undefined;
  private periodCapUsd: number | undefined;
  private readonly unsubscribePermissions: () => void;
  private readonly unsubscribeGrants: () => void;
  private readonly storageRecoveryInitialDelayMs: number;
  private readonly storageRecoveryMaxDelayMs: number;
  private readonly storageRecoveryMultiplier: number;
  private readonly storageRecoveryWaiters = new Set<(recovered: boolean) => void>();
  private readonly pendingPermissionWrites = new Map<string, PendingPermissionMutation>();
  private readonly pendingUsageSettlements = new Map<string, PendingUsageSettlement>();
  private storageRecoveryTimer: unknown | null = null;
  private storageRecoveryAttempt = 0;
  private storageRecoveryInFlight: Promise<boolean> | null = null;
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | null = null;
  private readonly maxPendingSubmissions: number;
  private pendingSubmissions = 0;
  private recoveryPublishChain: Promise<void> = Promise.resolve();
  private submitChain: Promise<void> = Promise.resolve();

  private tutorAllowedToolNames(record: TaskRecord): string[] {
    const coreTools = record.routeSnapshot.toolPolicy.coreTools;
    if (!Array.isArray(coreTools)) return [];
    return coreTools.filter((name) => isTutorToolName(name));
  }

  private assertTutorAuthorized(record: TaskRecord): TutorGateway {
    const tutor = this.options.tutor;
    if (!tutor || !tutor.authorized(record)) {
      throw new GatewayError({
        code: 'unauthorized',
        message: 'Tutor access is no longer authorized for this model',
      });
    }
    return tutor;
  }

  private tutorAuthorizationCheck(record: TaskRecord): (() => boolean) | undefined {
    if (!isTutorChatRequest(record)) return undefined;
    return () => this.options.tutor?.authorized(record) === true;
  }

  private collectTutorTaskCandidates(): Map<string, TaskRecord> {
    const candidates = new Map<string, TaskRecord>();
    for (const record of this.taskStore.list()) {
      if (isTutorChatRequest(record)) candidates.set(record.id, record);
    }
    for (const execution of this.active.values()) {
      if (isTutorChatRequest(execution.record)) {
        candidates.set(execution.record.id, execution.record);
      }
    }
    return candidates;
  }

  async revokeTutorTasks(predicate?: (record: TaskRecord) => boolean): Promise<string[]> {
    const cancelled: string[] = [];
    for (const [taskId, record] of this.collectTutorTaskCandidates()) {
      if (
        record.status === 'succeeded' ||
        record.status === 'failed' ||
        record.status === 'cancelled'
      ) {
        continue;
      }
      if (predicate !== undefined && !predicate(record)) continue;
      try {
        const result = await this.cancelTaskInternal(taskId, record.callerId);
        if (result.cancelled || result.status === 'cancelled') cancelled.push(taskId);
      } catch (error) {
        this.report('tutor-revoke-cancel', error, taskId);
      }
    }
    return cancelled;
  }

  constructor(options: LlmGatewayOptions) {
    this.options = options;
    this.clock = options.clock ?? Date.now;
    this.scheduler = options.scheduler ?? {
      setTimeout: (callback, delayMs) => {
        const handle = setTimeout(callback, delayMs);
        handle.unref?.();
        return handle;
      },
      clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
    };
    this.providers = options.providers;
    this.grants = options.grants;
    this.taskStore = options.taskStore;
    this.taskContent =
      options.chat?.taskContent ??
      options.taskContent ??
      new TaskContentService({
        sequencer: new SyncSequencer(),
        scheduler: this.scheduler,
        now: () => this.clock(),
        resolveTask: (taskId) => {
          const record = this.queue.getTask(taskId) ?? this.taskStore.get(taskId);
          if (!record) return undefined;
          return { callerId: record.callerId, status: record.status, attempts: record.attempts };
        },
        onError: (error, taskId) => this.report('task-content', error, taskId),
      });
    this.taskContent.setRedactor(
      (text) => this.redact(text),
      () => this.streamRedactionSecrets(),
    );
    this.taskStore.setUsageRetentionGuard((taskId) => this.hasPendingUsageSettlement(taskId));
    this.secrets = options.secrets;
    this.idFactory = options.idFactory ?? randomUUID;
    for (const secret of options.redactionSecrets ?? []) this.addSecret(secret);
    this.logger = this.createLogger();
    this.maxToolCalls = options.maxToolCalls ?? DEFAULT_GATEWAY_MAX_TOOL_CALLS;
    if (
      !Number.isInteger(this.maxToolCalls) ||
      this.maxToolCalls < 1 ||
      this.maxToolCalls > MAX_GATEWAY_TOOL_CALLS
    ) {
      throw new RangeError(
        `Gateway maxToolCalls must be an integer in [1, ${MAX_GATEWAY_TOOL_CALLS}]`,
      );
    }
    this.toolTimeoutMs = options.toolTimeoutMs ?? DEFAULT_GATEWAY_TOOL_TIMEOUT_MS;
    this.resultCapBytes = options.resultCapBytes ?? DEFAULT_GATEWAY_RESULT_CAP_BYTES;
    this.permissionTimeoutMs = options.permissionTimeoutMs ?? DEFAULT_GATEWAY_PERMISSION_TIMEOUT_MS;
    this.maxEventBuffers = options.maxEventBuffers ?? DEFAULT_GATEWAY_MAX_EVENT_BUFFERS;
    const maxEventSubscriptions =
      options.maxTaskEventSubscriptions ?? DEFAULT_GATEWAY_MAX_EVENT_SUBSCRIPTIONS;
    if (!Number.isSafeInteger(maxEventSubscriptions) || maxEventSubscriptions < 1) {
      throw new RangeError('Gateway maxTaskEventSubscriptions must be a positive integer');
    }
    this.eventSubscriptions = new TaskEventSubscriptions({
      maxSubscriptions: maxEventSubscriptions,
      onError: (error, taskId) => this.report('events', error, taskId),
    });
    const queueCapacity = options.queueCapacity ?? 1000;
    const maxPendingSubmissions =
      options.maxPendingSubmissions ??
      Math.max(DEFAULT_GATEWAY_MAX_PENDING_SUBMISSIONS, queueCapacity);
    if (!Number.isSafeInteger(maxPendingSubmissions) || maxPendingSubmissions < 1) {
      throw new RangeError('Gateway maxPendingSubmissions must be a positive integer');
    }
    this.maxPendingSubmissions = maxPendingSubmissions;
    const initialRecoveryDelay =
      options.storageRecovery?.initialDelayMs ?? DEFAULT_STORAGE_RECOVERY_INITIAL_DELAY_MS;
    const maxRecoveryDelay =
      options.storageRecovery?.maxDelayMs ?? DEFAULT_STORAGE_RECOVERY_MAX_DELAY_MS;
    const recoveryMultiplier =
      options.storageRecovery?.multiplier ?? DEFAULT_STORAGE_RECOVERY_MULTIPLIER;
    if (
      !Number.isFinite(initialRecoveryDelay) ||
      initialRecoveryDelay < 1 ||
      initialRecoveryDelay > MAX_STORAGE_RECOVERY_DELAY_MS
    ) {
      throw new RangeError('Gateway storageRecovery.initialDelayMs is out of bounds');
    }
    if (
      !Number.isFinite(maxRecoveryDelay) ||
      maxRecoveryDelay < initialRecoveryDelay ||
      maxRecoveryDelay > MAX_STORAGE_RECOVERY_DELAY_MS
    ) {
      throw new RangeError('Gateway storageRecovery.maxDelayMs is out of bounds');
    }
    if (!Number.isFinite(recoveryMultiplier) || recoveryMultiplier < 1 || recoveryMultiplier > 16) {
      throw new RangeError('Gateway storageRecovery.multiplier must be in [1, 16]');
    }
    this.storageRecoveryInitialDelayMs = Math.floor(initialRecoveryDelay);
    this.storageRecoveryMaxDelayMs = Math.floor(maxRecoveryDelay);
    this.storageRecoveryMultiplier = recoveryMultiplier;
    this.retry = createRetryController({
      ...options.retry,
      ...(options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
      clock: options.clock ?? Date.now,
      scheduler: this.scheduler,
    });
    this.periodTracker = undefined;
    this.permissions =
      options.permissions ??
      new PermissionEngine({
        clock: this.clock,
        timers: this.scheduler,
        permissionTimeoutMs: this.permissionTimeoutMs,
        onError: (error) => this.report('permission-engine', error),
      });
    this.unsubscribePermissions = this.permissions.subscribe((event) =>
      this.handlePermissionEvent(event),
    );
    this.unsubscribeGrants = this.grants.onRevocation((event) => {
      void this.handleGrantRevocation(event);
    });
    if (options.queue) {
      this.queue = options.queue;
    } else {
      const state: TaskQueueState = {
        get: (taskId) => this.taskStore.get(taskId),
        list: () => this.taskStore.list(),
        save: (record) => {
          if (record.request.chat) options.chat?.commitTerminal(record, record.request.chat);
          return this.taskStore.save(record);
        },
        claimCancellation: (id) => options.chat?.claimCancellation(id),
        recoverTerminal: (task) => this.recoverChatTask(task),
        clearPermissionsForTask: async (taskId) => {
          await this.taskStore.clearPermissionsForTask(taskId);
        },
        reload: () => this.reloadAccountingState(),
      };
      this.queue = new TaskQueue({
        state,
        concurrency: options.queueConcurrency ?? 4,
        queueCapacity: options.queueCapacity ?? 1000,
        maxAttempts: options.maxAttempts ?? this.retry.attemptsLimit,
        permissionTimeoutMs: this.permissionTimeoutMs,
        clock: this.clock,
        scheduler: this.scheduler,
        runTask: (task, context) => this.runTask(task, context),
        onStateChange: (task) => this.handleQueueStateChange(task),
        onPermissionTimeout: (task, requestId) => {
          if (requestId !== undefined) {
            const reason = task.error?.code === 'llm_timeout' ? 'deadline' : 'permission_timeout';
            this.permissions.cancelRequest(requestId, reason);
          }
        },
        onStorageError: (failure) => {
          this.logger.error(
            'llm.task.storage_degraded',
            new GatewayError({
              code: 'llm_unavailable',
              message: failure.reason,
              retryable: true,
            }),
            {
              operation: failure.operation,
              ...(failure.taskId !== undefined ? { taskId: failure.taskId } : {}),
              reason: failure.reason,
              pendingTransitions: failure.pendingTransitions,
              ...this.queueHealthFields(),
            },
          );
          this.scheduleStorageRecoveryProbe();
          void this.publishRecoveryStatus();
        },
        onStorageRecovered: () => {
          this.logger.info('llm.task.storage_recovered', {
            pendingTransitions: 0,
            ...this.queueHealthFields(),
          });
          if (
            this.pendingPermissionWrites.size === 0 &&
            this.pendingUsageSettlements.size === 0 &&
            !this.isUsageLedgerDegraded() &&
            this.storageRecoveryInFlight === null
          ) {
            this.clearStorageRecoveryTimer();
            this.storageRecoveryAttempt = 0;
            this.resolveStorageRecoveryWaiters(true);
          }
          void this.publishRecoveryStatus();
        },
        onStall: (stall) => {
          this.logger.warn('llm.task.queue_stalled', {
            reason: stall.reason,
            queued: stall.queued,
            active: stall.active,
            pendingTransitions: stall.pendingTransitions,
            retryTimers: this.queue.stats.retryTimers,
            delayed: this.queue.stats.delayed,
          });
        },
        reporter: (error, context) => this.report(context.operation, error, context.taskId),
      });
    }
    if (this.isStoragePaused()) this.scheduleStorageRecoveryProbe();
  }

  private queueHealthFields(): Record<string, number | boolean> {
    const stats = this.queue.stats;
    return {
      queued: stats.queued,
      active: stats.active,
      retryTimers: stats.retryTimers,
      delayed: stats.delayed,
      pendingTransitions: stats.pendingTransitions,
      storagePaused: stats.storagePaused,
    };
  }

  private isUsageLedgerDegraded(): boolean {
    const ledger = this.taskStore.usageLedger;
    return ledger.isDegraded || ledger.isCorrupt || ledger.isMigrationIncomplete;
  }

  private isStoragePaused(): boolean {
    return (
      this.queue.isAdmissionPaused ||
      this.pendingPermissionWrites.size > 0 ||
      this.pendingUsageSettlements.size > 0 ||
      this.isUsageLedgerDegraded()
    );
  }

  private recoveryDetails(
    failure: TaskQueueStorageFailure | undefined,
    pendingPermissionWrites: number,
    pendingUsageSettlements: number,
  ): { reason: string; operation?: string; taskId?: string } {
    const usageDegraded =
      pendingUsageSettlements > 0 ||
      this.isUsageLedgerDegraded() ||
      failure?.operation === 'usage-settlement' ||
      failure?.operation === 'usage-replay' ||
      failure?.operation === 'usage-admission';
    let reason = failure?.reason ?? 'Task storage is unavailable';
    let operation = failure?.operation;
    if (usageDegraded) {
      reason = 'Usage accounting persistence is unavailable';
      if (
        failure !== undefined &&
        failure.operation !== 'reconcile-load' &&
        failure.operation !== undefined
      ) {
        operation = failure.operation;
      } else {
        operation = pendingUsageSettlements > 0 ? 'usage-replay' : 'usage-ledger';
      }
    } else if (operation === undefined && pendingPermissionWrites > 0) {
      operation = 'permission-replay';
    }
    const taskId =
      failure?.taskId ?? this.pendingUsageSettlements.values().next().value?.delta.taskId;
    return {
      reason,
      ...(operation !== undefined ? { operation } : {}),
      ...(taskId !== undefined ? { taskId } : {}),
    };
  }

  private recoveryStatus(): LlmRecoveryStatus {
    const failure = this.queue.storageFailure;
    const pendingPermissionWrites = this.pendingPermissionWrites.size;
    const pendingUsageSettlements = this.pendingUsageSettlements.size;
    const degraded = this.isStoragePaused();
    return {
      state: degraded ? 'degraded' : 'ready',
      admissionPaused: degraded,
      ...(degraded
        ? this.recoveryDetails(failure, pendingPermissionWrites, pendingUsageSettlements)
        : {}),
      pendingTransitions: this.queue.pendingTransitionCount,
      pendingPermissionWrites,
      pendingUsageSettlements,
      updatedAt: nowIso(this.clock),
    };
  }

  getRecoveryStatus(): LlmRecoveryStatus {
    return this.recoveryStatus();
  }

  private clearStorageRecoveryTimer(): void {
    if (this.storageRecoveryTimer === null) return;
    this.scheduler.clearTimeout(this.storageRecoveryTimer);
    this.storageRecoveryTimer = null;
  }

  private resolveStorageRecoveryWaiters(recovered: boolean): void {
    for (const resolve of [...this.storageRecoveryWaiters]) {
      this.storageRecoveryWaiters.delete(resolve);
      resolve(recovered);
    }
  }

  private scheduleRecoveryIfPaused(): void {
    if (!this.isStoragePaused()) return;
    this.scheduleStorageRecoveryProbe();
    void this.publishRecoveryStatus();
  }

  private scheduleStorageRecoveryProbe(): void {
    if (
      this.shuttingDown ||
      this.storageRecoveryTimer !== null ||
      this.storageRecoveryInFlight !== null ||
      !this.isStoragePaused()
    ) {
      return;
    }
    const exponent = this.storageRecoveryAttempt;
    const delay = Math.min(
      this.storageRecoveryMaxDelayMs,
      Math.max(
        1,
        Math.round(this.storageRecoveryInitialDelayMs * this.storageRecoveryMultiplier ** exponent),
      ),
    );
    this.storageRecoveryAttempt += 1;
    this.storageRecoveryTimer = this.scheduler.setTimeout(() => {
      this.storageRecoveryTimer = null;
      if (this.shuttingDown) return;
      void this.attemptStorageRecovery();
    }, delay);
  }

  private waitForStorageRecovery(signal: AbortSignal): Promise<boolean> {
    if (!this.isStoragePaused()) return Promise.resolve(true);
    if (this.shuttingDown || signal.aborted) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (recovered: boolean): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        this.storageRecoveryWaiters.delete(done);
        resolve(recovered && !this.shuttingDown);
      };
      const onAbort = (): void => done(false);
      signal.addEventListener('abort', onAbort, { once: true });
      this.storageRecoveryWaiters.add(done);
      this.scheduleStorageRecoveryProbe();
    });
  }

  private attemptStorageRecovery(): Promise<boolean> {
    if (this.storageRecoveryInFlight !== null) return this.storageRecoveryInFlight;
    const work = (async (): Promise<boolean> => {
      if (this.shuttingDown) return false;
      this.queue.holdAdmission();
      let queueReopened: boolean;
      try {
        queueReopened = await this.queue.reopenStorage();
      } catch (error) {
        this.report('storage-reopen', error);
        queueReopened = false;
      }
      if (this.shuttingDown) return false;
      const permissionsReopened = queueReopened
        ? await this.replayPendingPermissionWrites()
        : false;
      const reopened = queueReopened && permissionsReopened && !this.isStoragePaused();
      if (reopened && !this.shuttingDown) {
        this.queue.resumeAdmission();
        this.clearStorageRecoveryTimer();
        this.storageRecoveryAttempt = 0;
        this.resolveStorageRecoveryWaiters(true);
      }
      await this.publishRecoveryStatus();
      return reopened;
    })();
    const tracked = work.then(
      (reopened) => {
        this.storageRecoveryInFlight = null;
        if (!reopened && !this.shuttingDown && this.storageRecoveryTimer === null) {
          this.scheduleStorageRecoveryProbe();
        }
        return reopened;
      },
      (error) => {
        this.storageRecoveryInFlight = null;
        this.report('storage-recovery', error);
        if (!this.shuttingDown && this.storageRecoveryTimer === null) {
          this.scheduleStorageRecoveryProbe();
        }
        return false;
      },
    );
    this.storageRecoveryInFlight = tracked;
    return tracked;
  }

  private rememberPendingPermissionPut(request: PermissionRequest): void {
    const existing = this.pendingPermissionWrites.get(request.id);
    if (existing) {
      existing.putPending = true;
      existing.awaitingPending = true;
      return;
    }
    this.pendingPermissionWrites.set(request.id, {
      request,
      putPending: true,
      awaitingPending: true,
    });
  }

  private rememberPendingPermissionResolution(
    request: PermissionRequest,
    resolution: PermissionResolution,
  ): void {
    const existing = this.pendingPermissionWrites.get(request.id);
    if (existing) {
      existing.resolution = resolution;
      return;
    }
    this.pendingPermissionWrites.set(request.id, {
      request,
      putPending: false,
      awaitingPending: false,
      resolution,
    });
  }

  private hasPendingUsageSettlement(taskId: string): boolean {
    for (const pending of this.pendingUsageSettlements.values()) {
      if (pending.delta.taskId === taskId) return true;
    }
    return false;
  }

  private retainPendingUsageSettlement(
    key: string,
    delta: ProviderUsageDelta,
    nowMs: number,
  ): boolean {
    if (this.pendingUsageSettlements.has(key)) return true;
    if (this.pendingUsageSettlements.size >= MAX_PENDING_USAGE_SETTLEMENTS) {
      this.report(
        'usage-settlement-overflow',
        new Error('Pending usage settlement backlog is full'),
        delta.taskId,
      );
      return false;
    }
    this.pendingUsageSettlements.set(key, { delta, nowMs });
    return true;
  }

  private async reloadAccountingState(): Promise<void> {
    await this.taskStore.load();
    await this.taskStore.usageLedger.admit(this.clock());
    await this.replayPendingUsageSettlements();
    await this.taskStore.retireMissingUsageKeys();
  }

  private async replayUsageSettlementEntry(
    key: string,
    pending: PendingUsageSettlement,
  ): Promise<void> {
    try {
      await this.taskStore.usageLedger.settleUsageDelta({
        ...pending.delta,
        nowMs: pending.nowMs,
      });
      if (this.pendingUsageSettlements.get(key) === pending) {
        this.pendingUsageSettlements.delete(key);
      }
    } catch (error) {
      this.report('usage-replay', error, pending.delta.taskId);
      if (error instanceof UsageLedgerUnavailableError) throw error;
      throw new UsageLedgerUnavailableError('persistence', 'Usage settlement replay failed', {
        cause: error,
      });
    }
  }

  /** Replays retained incremental deltas by identity against the reloaded ledger. */
  private async replayPendingUsageSettlements(): Promise<void> {
    const ledger = this.taskStore.usageLedger;
    if (ledger.isDegraded || ledger.isCorrupt) {
      throw new UsageLedgerUnavailableError(
        ledger.isCorrupt ? 'corrupt' : 'degraded',
        ledger.degradedMessage ?? 'Usage ledger is unavailable',
      );
    }
    for (let round = 0; round < MAX_USAGE_REPLAY_ROUNDS; round += 1) {
      if (this.shuttingDown) {
        throw new UsageLedgerUnavailableError('degraded', 'Gateway is shutting down');
      }
      const entries = [...this.pendingUsageSettlements.entries()];
      if (entries.length === 0) return;
      for (const [key, pending] of entries) {
        await this.replayUsageSettlementEntry(key, pending);
      }
    }
    throw new UsageLedgerUnavailableError(
      'persistence',
      'Usage settlement replay exceeded the bounded round limit',
    );
  }

  private async replayPendingPermissionWrites(): Promise<boolean> {
    for (let round = 0; round < 64; round += 1) {
      if (this.pendingPermissionWrites.size === 0) return true;
      const progressed = await this.runPendingPermissionRound();
      if (progressed === null) return false;
      if (!progressed) return false;
    }
    return this.pendingPermissionWrites.size === 0;
  }

  private async runPendingPermissionRound(): Promise<boolean | null> {
    let progressed = false;
    for (const requestId of [...this.pendingPermissionWrites.keys()]) {
      const mutation = this.pendingPermissionWrites.get(requestId);
      if (!mutation) continue;
      const outcome = await this.replayPendingPermissionWrite(mutation);
      if (outcome === 'failed') return null;
      if (outcome === 'progressed') progressed = true;
    }
    return progressed;
  }

  private async clearTerminalPermissionWrite(mutation: PendingPermissionMutation): Promise<void> {
    const requestId = mutation.request.id;
    const taskId = mutation.request.taskId;
    if (this.taskStore.isLoaded) await this.taskStore.clearPermissionsForTask(taskId);
    if (this.options.projections) await this.options.projections.removePermissionById(requestId);
    if (this.pendingPermissionWrites.get(requestId) === mutation) {
      this.pendingPermissionWrites.delete(requestId);
    }
  }

  private async replayPendingPermissionWrite(
    mutation: PendingPermissionMutation,
  ): Promise<'progressed' | 'failed'> {
    const requestId = mutation.request.id;
    const taskId = mutation.request.taskId;
    let failed = false;
    const work = this.enqueuePermissionChain(taskId, async () => {
      try {
        await this.replayPermissionMutation(mutation);
      } catch (error) {
        failed = true;
        this.queue.noteStorageFailure(error, { operation: 'permission-replay', taskId });
      }
    });
    this.awaitingMarks.set(requestId, work);
    await work;
    return failed ? 'failed' : 'progressed';
  }

  private async replayPermissionMutation(mutation: PendingPermissionMutation): Promise<void> {
    const requestId = mutation.request.id;
    const taskId = mutation.request.taskId;
    const task = this.taskStore.get(taskId) ?? this.queue.getTask(taskId);
    const terminal =
      task !== undefined &&
      (task.status === 'succeeded' || task.status === 'failed' || task.status === 'cancelled');
    if (terminal) {
      await this.clearTerminalPermissionWrite(mutation);
      return;
    }
    if (mutation.putPending) {
      if (this.taskStore.isLoaded) await this.taskStore.putPermission(mutation.request);
      mutation.putPending = false;
    }
    if (mutation.awaitingPending) {
      if (mutation.resolution === undefined && this.active.has(taskId)) {
        await this.queue.markAwaitingPermission(taskId, {
          requestId,
          timeoutMs: this.permissionTimeoutMs,
        });
      }
      mutation.awaitingPending = false;
    }
    if (mutation.resolution !== undefined) {
      await this.applyPendingPermissionResolution(mutation);
    } else {
      await this.applyPendingPermissionRequest(mutation);
    }
    if (this.pendingPermissionWrites.get(requestId) === mutation) {
      this.pendingPermissionWrites.delete(requestId);
    }
  }

  private async applyPendingPermissionResolution(
    mutation: PendingPermissionMutation,
  ): Promise<void> {
    const requestId = mutation.request.id;
    const taskId = mutation.request.taskId;
    if (mutation.resolution === undefined) return;
    if (this.taskStore.isLoaded) await this.taskStore.resolvePermission(mutation.resolution);
    if (this.options.projections) {
      await this.options.projections
        .removePermissionById(requestId)
        .catch((error) => this.report('permission-projection', error, taskId));
    }
    try {
      await this.options.onPermissionResolved?.(mutation.resolution);
    } catch (error) {
      this.report('permission-resolved-callback', error, taskId);
    }
    if (this.active.has(taskId)) await this.queue.resolvePermission(taskId);
  }

  private async applyPendingPermissionRequest(mutation: PendingPermissionMutation): Promise<void> {
    const taskId = mutation.request.taskId;
    if (this.options.projections) {
      await this.options.projections
        .publishPermission(mutation.request)
        .catch((error) => this.report('permission-projection', error, taskId));
    }
    try {
      await this.options.onPermissionRequest?.(mutation.request);
    } catch (error) {
      this.report('permission-request-callback', error, taskId);
    }
  }

  private publishRecoveryStatus(): Promise<void> {
    const projections = this.options.projections;
    if (!projections) return Promise.resolve();
    const status = this.recoveryStatus();
    this.recoveryPublishChain = this.recoveryPublishChain.then(async () => {
      try {
        await projections.setRecovery({}, status);
      } catch (error) {
        this.report('recovery-projection', error);
      }
    });
    return this.recoveryPublishChain;
  }

  private storageUnavailableError(operation: string, taskId?: string): GatewayError {
    return new GatewayError({
      code: 'llm_unavailable',
      message: `Task storage is unavailable (${operation})`,
      retryable: true,
      details: {
        reason: 'storage_unavailable',
        operation,
        ...(taskId !== undefined ? { taskId } : {}),
      },
    });
  }

  private addSecret(secret: string | undefined | null): void {
    if (typeof secret === 'string' && secret.length > 0) this.knownSecrets.add(secret);
  }

  private secretList(): string[] {
    return [...this.knownSecrets, ...(this.options.redactionSecrets ?? [])];
  }

  private streamRedactionSecrets(): string[] {
    const values = new Set<string>(this.secretList());
    for (const secret of this.secrets?.redactionValuesSync() ?? []) {
      if (secret.length > 0) values.add(secret);
    }
    return [...values];
  }

  private redact(text: string): string {
    let result = redactSecrets(text, this.secretList());
    if (this.secrets) result = this.secrets.redact(result);
    return result;
  }

  private createLogger(): SafeLogger {
    if (this.options.logger) return this.options.logger;
    const sink: StructuredLogSink = this.options.logSink ?? {
      write: () => undefined,
    };
    const getSecrets = (): string[] => this.secretList();
    const onError = (error: unknown): void => this.reportLogFailure(error);
    return {
      debug: (event, fields) =>
        createSafeLogger({ sink, secrets: getSecrets(), onError }).debug(event, fields),
      info: (event, fields) =>
        createSafeLogger({ sink, secrets: getSecrets(), onError }).info(event, fields),
      warn: (event, fields) =>
        createSafeLogger({ sink, secrets: getSecrets(), onError }).warn(event, fields),
      error: (event, error, fields) =>
        createSafeLogger({ sink, secrets: getSecrets(), onError }).error(event, error, fields),
    };
  }

  /** Isolates log sink failures without recursing back into the failing logger. */
  private reportLogFailure(error: unknown): void {
    if (this.options.onError) {
      try {
        this.options.onError(error, { operation: 'logger' });
      } catch {
        // Error reporter failures are contained.
      }
      return;
    }
    try {
      console.error('[ophinion/gateway] structured log sink failed');
    } catch {
      // Console failures are contained.
    }
  }

  private report(operation: string, error: unknown, taskId?: string): void {
    if (this.options.onError) {
      try {
        this.options.onError(error, { operation, ...(taskId !== undefined ? { taskId } : {}) });
      } catch {
        // Error reporter failures are contained.
      }
      return;
    }
    this.logger.error(`llm.gateway.${operation}`, error, {
      ...(taskId !== undefined ? { taskId } : {}),
    });
  }

  private envelopeFor(error: unknown): LlmErrorEnvelope {
    let envelope: LlmErrorEnvelope;
    if (error instanceof LlmProviderError) {
      envelope = { ...error.envelope };
    } else if (error instanceof GatewayError) {
      envelope = toGatewayErrorEnvelope(error, this.secretList());
    } else if (error instanceof WorkspaceError) {
      const code = workspaceErrorCode(error.code);
      envelope = createLlmErrorEnvelope({ code, message: error.message, retryable: false });
    } else {
      const candidate = error as { code?: unknown; message?: unknown } | null;
      if (
        isRecord(candidate) &&
        typeof candidate.code === 'string' &&
        isToolOrGatewayCode(candidate.code)
      ) {
        envelope = createLlmErrorEnvelope({
          code: candidate.code as LlmErrorCode,
          message: typeof candidate.message === 'string' ? candidate.message : 'Gateway failure',
          retryable: false,
        });
      } else {
        envelope = toGatewayErrorEnvelope(error, this.secretList());
      }
    }
    const message = boundedDiagnostic(this.redact(envelope.message), []);
    const details = envelope.details
      ? Object.fromEntries(
          Object.entries(envelope.details).map(([key, value]) => [
            key,
            typeof value === 'string' ? boundedDiagnostic(this.redact(value), []) : value,
          ]),
        )
      : undefined;
    return {
      ...envelope,
      message,
      ...(details !== undefined ? { details } : {}),
    };
  }

  private ensureEventBuffer(taskId: string): TaskEventBuffer {
    let buffer = this.eventBuffers.get(taskId);
    if (buffer) return buffer;
    buffer = new TaskEventBuffer({
      onError: (error) => this.report('events', error, taskId),
    });
    this.eventBuffers.set(taskId, buffer);
    if (this.eventBuffers.size > this.maxEventBuffers) {
      for (const [candidateId, candidate] of this.eventBuffers) {
        if (this.eventBuffers.size <= this.maxEventBuffers) break;
        if (candidateId === taskId) continue;
        if (this.active.has(candidateId)) continue;
        candidate.close();
        this.eventBuffers.delete(candidateId);
        this.lastStatus.delete(candidateId);
      }
    }
    return buffer;
  }

  private emitEvent(taskId: string, event: TaskEvent): void {
    this.ensureEventBuffer(taskId).push(event);
    this.eventSubscriptions.publish(taskId, event);
  }

  taskEvents(taskId: string, callerId?: string): ReturnType<TaskEventBuffer['snapshot']> {
    if (callerId !== undefined) {
      const record = this.taskStore.get(taskId) ?? this.queue.getTask(taskId);
      if (!record || record.callerId !== callerId) {
        throw new GatewayError({ code: 'not_found', message: 'Task was not found' });
      }
    }
    return this.ensureEventBuffer(taskId).snapshot();
  }

  subscribeTaskEvents(
    taskId: string,
    callerId: string,
    listener: (event: TaskEvent) => void,
  ): () => void {
    const record = this.taskStore.get(taskId) ?? this.queue.getTask(taskId);
    if (!record || record.callerId !== callerId) {
      throw new GatewayError({ code: 'not_found', message: 'Task was not found' });
    }
    if (this.eventSubscriptions.isClosed) {
      throw new GatewayError({ code: 'llm_cancelled', message: 'The gateway is shut down' });
    }
    if (
      record.status === 'succeeded' ||
      record.status === 'failed' ||
      record.status === 'cancelled'
    ) {
      return () => undefined;
    }
    const admission = this.eventSubscriptions.admit(taskId, listener);
    if (!admission.ok) {
      throw new GatewayError({
        code: 'queue_full',
        message: 'Task event subscription capacity is full',
      });
    }
    return admission.unsubscribe;
  }

  private handleTerminalState(record: TaskRecord): void {
    this.emitEvent(record.id, {
      kind: 'finished',
      taskId: record.id,
      status: record.status as 'failed' | 'cancelled' | 'succeeded',
      at: record.finishedAt ?? nowIso(this.clock),
    });
    if (record.status === 'failed' && record.error) {
      this.emitEvent(record.id, {
        kind: 'error',
        taskId: record.id,
        error: record.error,
        at: record.finishedAt ?? nowIso(this.clock),
      });
    }
    this.logger.info('llm.task.finished', {
      taskId: record.id,
      provider: record.routeSnapshot.configId,
      providerType: record.routeSnapshot.providerType,
      model: record.routeSnapshot.model,
      status: record.status,
      outcome: record.status,
      attempts: record.attempts,
      durationMs: record.finishedAt
        ? Math.max(0, Date.parse(record.finishedAt) - Date.parse(record.createdAt))
        : 0,
      usage: record.usage,
      toolCalls: record.toolCalls.total,
      permissions: record.permissionSummary,
      ...(record.error ? { errorCode: record.error.code } : {}),
    });
    this.lastStatus.delete(record.id);
    this.eventSubscriptions.release(record.id);
    if (record.request.chat) this.options.chat?.settled(record.id, record.request.chat);
    if (isTutorChatRequest(record)) {
      try {
        this.options.tutor?.discard(record.id);
      } catch (error) {
        this.report('tutor-discard', error, record.id);
      }
    }
  }

  private handleQueueStateChange(record: TaskRecord): void {
    this.taskContent.updateStatus(record.id, record.status, record.attempts);
    const previous = this.lastStatus.get(record.id);
    this.scheduleRecoveryIfPaused();
    if (previous === record.status) return;
    this.lastStatus.set(record.id, record.status);
    this.emitEvent(record.id, {
      kind: 'status',
      taskId: record.id,
      status: record.status,
      at: nowIso(this.clock),
    });
    if (
      record.status === 'failed' ||
      record.status === 'cancelled' ||
      record.status === 'succeeded'
    ) {
      this.handleTerminalState(record);
    } else if (record.status === 'running' || record.status === 'awaiting_permission') {
      this.logger.debug('llm.task.status', {
        taskId: record.id,
        status: record.status,
        attempts: record.attempts,
      });
    }
  }

  private handleGrantRevocation(event: GrantRevocation): void {
    for (const taskId of event.taskIds) {
      const task = this.taskStore.get(taskId) ?? this.queue.getTask(taskId);
      if (!task) continue;
      this.logger.info('llm.task.grant_revoked', {
        taskId,
        reason: event.reason,
        ...(event.group !== undefined ? { group: event.group } : {}),
        ...(event.consent !== undefined ? { consent: event.consent } : {}),
      });
      void this.cancelTaskInternal(taskId, task.callerId).catch((error) =>
        this.report('grant-revocation-cancel', error, taskId),
      );
    }
  }

  private enqueuePermissionChain(taskId: string, work: () => Promise<void>): Promise<void> {
    const previous = this.permissionChains.get(taskId) ?? Promise.resolve();
    const next = previous.then(work, work).catch((error) => {
      this.report('permission-chain', error, taskId);
    });
    this.permissionChains.set(taskId, next);
    void next.finally(() => {
      if (this.permissionChains.get(taskId) === next) this.permissionChains.delete(taskId);
    });
    return next;
  }

  private handlePermissionEvent(event: PermissionEvent): void {
    if (event.kind === 'log') {
      this.logPermissionEntry(event.entry);
      return;
    }
    if (event.kind === 'task_state') return;
    if (event.kind === 'request_interrupted') {
      this.logger.warn('llm.permission.interrupted', {
        taskId: event.request.taskId,
        requestId: event.request.id,
      });
      return;
    }
    if (event.kind === 'request_created') {
      const request = event.request;
      this.active.get(request.taskId)?.notePermissionRequested();
      this.emitEvent(request.taskId, {
        kind: 'permission_requested',
        taskId: request.taskId,
        requestId: request.id,
        source: request.source,
        ...(request.category !== undefined ? { category: request.category } : {}),
        at: request.createdAt,
      });
      const work = this.enqueuePermissionChain(request.taskId, async () => {
        let durable = true;
        try {
          if (this.taskStore.isLoaded) await this.taskStore.putPermission(request);
        } catch (error) {
          durable = false;
          this.rememberPendingPermissionPut(request);
          this.queue.noteStorageFailure(error, {
            operation: 'permission-save',
            taskId: request.taskId,
          });
          this.scheduleStorageRecoveryProbe();
        }
        if (!durable) return;
        if (this.options.projections) {
          await this.options.projections.publishPermission(request).catch((error) => {
            this.report('permission-projection', error, request.taskId);
          });
        }
        try {
          await this.options.onPermissionRequest?.(request);
        } catch (error) {
          this.report('permission-request-callback', error, request.taskId);
        }
        try {
          await this.queue.markAwaitingPermission(request.taskId, {
            requestId: request.id,
            timeoutMs: this.permissionTimeoutMs,
          });
        } catch (error) {
          this.report('mark-awaiting-permission', error, request.taskId);
        }
      });
      this.awaitingMarks.set(request.id, work);
      return;
    }
    const resolution = event.resolution;
    const request = event.request;
    const decision = event.decision;
    this.active.get(request.taskId)?.notePermissionDecision(decision);
    this.emitEvent(request.taskId, {
      kind: 'permission_resolved',
      taskId: request.taskId,
      requestId: request.id,
      decision: decision.decision,
      at: resolution.resolvedAt,
    });
    this.logger.info('llm.permission.decided', {
      taskId: request.taskId,
      requestId: request.id,
      source: request.source,
      tool:
        request.tool.kind === 'mcp'
          ? `mcp:${request.tool.server}/${request.tool.tool}`
          : request.tool.name,
      decision: decision.decision,
      ...(decision.decision === 'deny' ? { reason: decision.reason } : {}),
    });
    const queueResolution = this.pendingPermissionWrites.has(request.id)
      ? Promise.resolve(false)
      : this.queue.resolvePermission(request.taskId).catch((error) => {
          this.report('resolve-awaiting-permission', error, request.taskId);
          return false;
        });
    this.enqueuePermissionChain(request.taskId, async () => {
      const mark = this.awaitingMarks.get(request.id);
      if (mark) await mark.catch(() => undefined);
      if (this.pendingPermissionWrites.has(request.id)) {
        this.rememberPendingPermissionResolution(request, resolution);
        await queueResolution;
        this.scheduleStorageRecoveryProbe();
        return;
      }
      await queueResolution;
      let durable = true;
      try {
        if (this.taskStore.isLoaded) await this.taskStore.resolvePermission(resolution);
      } catch (error) {
        durable = false;
        this.rememberPendingPermissionResolution(request, resolution);
        this.queue.noteStorageFailure(error, {
          operation: 'permission-save',
          taskId: request.taskId,
        });
        this.scheduleStorageRecoveryProbe();
      }
      if (!durable) return;
      if (this.options.projections) {
        await this.options.projections.removePermissionById(request.id).catch((error) => {
          this.report('permission-projection', error, request.taskId);
        });
      }
      try {
        await this.options.onPermissionResolved?.(resolution);
      } catch (error) {
        this.report('permission-resolved-callback', error, request.taskId);
      }
    }).catch((error) => this.report('permission-chain', error, request.taskId));
  }

  private logPermissionEntry(entry: PermissionLogEntry): void {
    const fields: Record<string, unknown> = {
      event: entry.event,
      ...(entry.requestId !== undefined ? { requestId: entry.requestId } : {}),
      ...(entry.taskId !== undefined ? { taskId: entry.taskId } : {}),
      ...(entry.tool !== undefined ? { tool: entry.tool } : {}),
      ...(entry.source !== undefined ? { source: entry.source } : {}),
      ...(entry.category !== undefined ? { category: entry.category } : {}),
      ...(entry.decision !== undefined ? { decision: entry.decision } : {}),
      ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
      ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
    };
    this.logger.info('llm.permission.log', fields);
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity
  private validateSubmitRequest(callerId: string, request: TaskSubmitRequest): TaskSubmitRequest {
    if (typeof callerId !== 'string' || callerId.trim().length === 0) {
      throw new GatewayError({ code: 'invalid_request', message: 'Caller id is required' });
    }
    const parsed = TaskSubmitRequestSchema.safeParse(request);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const path = issue?.path.length ? issue.path.join('.') : 'request';
      const location = path ? ` at ${path}` : '';
      throw new GatewayError({
        code: 'invalid_request',
        message: `Invalid task submission${location}: ${issue?.message ?? 'malformed'}`,
      });
    }
    const value = parsed.data as TaskSubmitRequest;
    if (value.purpose.trim().length === 0) {
      throw new GatewayError({
        code: 'invalid_request',
        message: 'Task purpose must not be blank',
      });
    }
    if (value.idempotencyKey.trim().length === 0) {
      throw new GatewayError({
        code: 'invalid_request',
        message: 'Idempotency key must not be blank',
      });
    }
    const deadlineMs = Date.parse(value.deadlineAt);
    if (!Number.isFinite(deadlineMs) || deadlineMs <= this.clock()) {
      throw new GatewayError({
        code: 'invalid_request',
        message: 'Task deadlineAt must be a valid future timestamp',
      });
    }
    if (value.toolPolicy !== undefined && !isValidToolPolicyShape(value.toolPolicy)) {
      throw new GatewayError({ code: 'invalid_request', message: 'Task tool policy is malformed' });
    }
    if (value.responseSchema !== undefined) {
      const schema = validateResponseSchema(value.responseSchema);
      if (!schema.ok) {
        throw new GatewayError({
          code: 'invalid_request',
          message: `Invalid response schema: ${schema.error.message}`,
        });
      }
    }
    if (value.workspace?.kind === 'shared') {
      if (
        value.workspace.id.length > 64 ||
        !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value.workspace.id)
      ) {
        throw new GatewayError({
          code: 'invalid_request',
          message: 'Shared workspace id is invalid',
        });
      }
    }
    try {
      new TaskBudgetTracker({
        budget: value.budget,
        deadlineAt: value.deadlineAt,
        acceptedAtMs: this.clock(),
        clock: this.clock,
      });
    } catch (error) {
      if (error instanceof RangeError) {
        throw new GatewayError({ code: 'invalid_request', message: error.message });
      }
      throw error;
    }
    return value;
  }

  private buildRoutingEnvironment(): RoutingEnvironment {
    const toolsRegistry = this.options.tools;
    const mcp = this.options.mcp;
    return {
      getRoutingConfig: () => this.options.getRoutingConfig(),
      getProvider: (configId) => this.getProviderSnapshot(configId),
      getToolGroups: () => this.grants.getToolGroups(),
      getConsents: () => this.grants.getConsents(),
      getMcpServers: () => {
        if (!mcp) return new Map();
        return new Map(mcp.listSnapshots().map((snapshot) => [snapshot.id, snapshot]));
      },
      getCoreToolNames: () => {
        if (!toolsRegistry) return [];
        return toolsRegistry
          .list()
          .filter((tool) => tool.group === 'core')
          .map((tool) => tool.name);
      },
      getPluginTools: () => {
        if (!toolsRegistry) return new Map();
        const result = new Map<string, string[]>();
        for (const tool of toolsRegistry.list()) {
          if (tool.group !== 'plugin' || tool.source.kind !== 'plugin') continue;
          const list = result.get(tool.source.pluginId) ?? [];
          list.push(tool.name);
          result.set(tool.source.pluginId, list);
        }
        return result;
      },
      getWebConfig: () =>
        this.options.webTools?.getConfigSnapshot() ?? this.options.getWebConfig?.(),
      getRouteGrants: (routeKey) => this.grants.getRouteGrants(routeKey),
      clock: this.clock,
    };
  }

  private getProviderSnapshot(configId: string): ProviderConfigSnapshot | undefined {
    if (this.options.getProviderSnapshot) return this.options.getProviderSnapshot(configId);
    const config = this.providers.getConfig(configId);
    if (!config) return undefined;
    let catalog;
    let capabilities: ProviderCapabilities;
    try {
      catalog = this.providers.getCatalog(configId);
      capabilities = this.providers.getCapabilities(configId, catalog);
    } catch (error) {
      this.report('provider-snapshot', error);
      return undefined;
    }
    const consents = this.grants.getConsents();
    return {
      ...config,
      status: config.enabled ? { state: 'ready' } : { state: 'disabled' },
      capabilities,
      catalog,
      consents: { hostTools: consents.host, network: consents.network },
      secretPresence: {},
    };
  }

  private async resolveProviderForTask(
    request: TaskSubmitRequest,
    taskId: string,
    callerId: string,
    routeKey: string,
  ): Promise<{
    snapshot: RouteSnapshot;
    config: ProviderConfig;
    model: CatalogModel;
    policy: ToolPolicy;
    grants: import('@ophinion/protocol/llm').ToolGrants;
    routeKey: string;
  }> {
    const env = this.buildRoutingEnvironment();
    const tutorRequest = isTutorChatRequest(request);
    const modelId = request.chat?.modelId;
    const discoveryGranted =
      tutorRequest && modelId !== undefined
        ? this.options.tutor?.discoveryGranted?.(modelId)
        : undefined;
    const resolution = resolveTaskRoute(
      request,
      {
        callerGrants: this.grants.getCallerGrants(grantPrincipal(callerId)),
        routeGrants: this.grants.getRouteGrants(routeKey),
        ...(tutorRequest
          ? {
              taskGrantsCap: this.grants.getTaskGrants(taskId),
              ...(discoveryGranted !== undefined ? { discoveryGranted } : {}),
            }
          : {}),
        workspaceId: request.workspace?.kind === 'shared' ? request.workspace.id : null,
      },
      env,
    );
    if (!resolution.ok) throw errorEnvelopeFromFailure(resolution);
    const config = this.providers.getConfig(resolution.snapshot.configId);
    if (!config) {
      throw new GatewayError({
        code: 'provider_not_configured',
        message: `Provider configuration ${resolution.snapshot.configId} is not configured`,
      });
    }
    const toolFree = isToolFreeRequest(request);
    const taskGrants = toolFree ? {} : this.grants.getTaskGrants(taskId);
    const hasTaskCap = !toolFree && Object.keys(taskGrants).length > 0;
    const effectiveGrants = hasTaskCap
      ? intersectToolGrants(resolution.grants, taskGrants)
      : resolution.grants;
    return {
      snapshot: resolution.snapshot,
      config,
      model: resolution.model,
      policy: resolution.policy,
      grants: effectiveGrants,
      routeKey: resolution.routeKey,
    };
  }

  private ensurePeriodTracker(): PeriodSpendTracker | undefined {
    const configured =
      typeof this.options.spendingCap === 'function'
        ? this.options.spendingCap()
        : this.options.spendingCap;
    const cap = configured ?? this.options.getRoutingConfig()?.spendingCap;
    if (!cap) {
      this.periodTracker = undefined;
      this.periodCapUsd = undefined;
      return undefined;
    }
    if (!this.periodTracker) {
      this.periodTracker = new PeriodSpendTracker({ config: cap, clock: this.clock });
      this.periodCapUsd = cap.capUsd;
    } else if (this.periodCapUsd !== cap.capUsd) {
      this.periodTracker.setCap(cap.capUsd, this.clock());
      this.periodCapUsd = cap.capUsd;
    }
    return this.periodTracker;
  }

  private usageLedgerFailure(
    error: unknown,
    operation: string,
    taskId?: string,
    retryable = true,
  ): GatewayError {
    this.report(operation, error, taskId);
    return new GatewayError({
      code: 'llm_unavailable',
      message: 'Usage accounting persistence is unavailable',
      retryable,
    });
  }

  private async settleProviderUsage(delta: ProviderUsageDelta): Promise<void> {
    const nowMs = this.clock();
    try {
      await this.taskStore.usageLedger.settleUsageDelta({ ...delta, nowMs });
    } catch (error) {
      if (error instanceof UsageLedgerUnavailableError) {
        const key = usageDeltaKey(delta.taskId, delta.attempt, delta.call);
        try {
          await this.taskStore.usageLedger.persistOutboxDelta({ ...delta, nowMs });
        } catch (outboxError) {
          this.report('usage-outbox', outboxError, delta.taskId);
        }
        const retained = this.retainPendingUsageSettlement(key, delta, nowMs);
        this.queue.noteStorageFailure(error, {
          operation: 'usage-settlement',
          taskId: delta.taskId,
        });
        this.scheduleStorageRecoveryProbe();
        void this.publishRecoveryStatus();
        if (!retained) {
          throw this.usageLedgerFailure(
            new Error('Pending usage settlement backlog is full'),
            'usage-settlement',
            delta.taskId,
            false,
          );
        }
      }
      throw this.usageLedgerFailure(error, 'usage-settlement', delta.taskId, false);
    }
  }

  /** Serialized, fail-closed admission against the durable current-day ledger and latest cap. */
  private async admitExternalDispatch(): Promise<void> {
    if (this.pendingUsageSettlements.size > 0) {
      const error = new UsageLedgerUnavailableError(
        'degraded',
        'Pending usage settlements must be replayed before dispatch',
      );
      this.queue.noteStorageFailure(error, { operation: 'usage-admission' });
      this.scheduleStorageRecoveryProbe();
      void this.publishRecoveryStatus();
      throw this.usageLedgerFailure(error, 'usage-admission');
    }
    const now = this.clock();
    let period: { knownSpendUsd: number; unknownCostCalls: number };
    try {
      period = await this.taskStore.usageLedger.admit(now);
    } catch (error) {
      if (error instanceof UsageLedgerUnavailableError || this.isUsageLedgerDegraded()) {
        this.queue.noteStorageFailure(error, { operation: 'usage-admission' });
        this.scheduleStorageRecoveryProbe();
        void this.publishRecoveryStatus();
      }
      throw this.usageLedgerFailure(error, 'usage-admission');
    }
    const tracker = this.ensurePeriodTracker();
    if (!tracker) return;
    tracker.syncPeriodTotals(
      {
        knownSpendUsd: period.knownSpendUsd,
        unknownCostCalls: period.unknownCostCalls,
      },
      now,
    );
    const error = tracker.checkCanStart(now);
    if (error) throw gatewayErrorFromEnvelope(error);
  }

  private assertAdmissionAvailable(): void {
    if (!this.isStoragePaused()) return;
    let operation = this.queue.storageFailure?.operation;
    if (operation === undefined) {
      if (this.pendingUsageSettlements.size > 0) operation = 'usage-replay';
      else if (this.isUsageLedgerDegraded()) operation = 'usage-ledger';
      else operation = 'permission-replay';
    }
    this.scheduleRecoveryIfPaused();
    throw this.storageUnavailableError(operation);
  }

  private assertSubmissionAuthorized(callerId: string, request: TaskSubmitRequest): void {
    if (
      (callerId === EXERCISE_GENERATION_CALLER_ID) !==
      (request.purpose === EXERCISE_GENERATION_PURPOSE)
    ) {
      throw new GatewayError({ code: 'unauthorized', message: 'Invalid generation task owner.' });
    }
    if (!this.grants.hasCallerGrant(grantPrincipal(callerId), 'llm.generate')) {
      throw new GatewayError({
        code: 'unauthorized',
        message: 'Caller is not granted llm.generate',
      });
    }
    if (request.chat === undefined || !isTutorChatRequest(request)) {
      const toolsUsed =
        !isToolFreeRequest(request) &&
        (requestedRequiresTools(request.tools) || policyRequestsTools(request.toolPolicy));
      if (toolsUsed && !this.grants.hasCallerGrant(callerId, 'llm.tools')) {
        throw new GatewayError({
          code: 'unauthorized',
          message: 'Caller is not granted llm.tools',
        });
      }
      return;
    }
    const tutor = this.options.tutor;
    if (!tutor || !tutor.allowed(callerId, request.chat)) {
      throw new GatewayError({
        code: 'unauthorized',
        message: 'Tutor access is not authorized for this model',
      });
    }
  }

  private prepareChatSubmission(
    chat: ChatSessionCoordinator,
    request: TaskSubmitRequest,
    turn: ChatTurn,
  ): TaskSubmitRequest {
    try {
      chat.reserve(turn);
      const stored = chat.forStorage(turn, request.messages[0]!);
      return { ...request, chat: stored.chat, messages: [stored.message] };
    } catch (error) {
      chat.release(turn.sessionId);
      throw gatewayErrorFromEnvelope(this.envelopeFor(error));
    }
  }

  private async submitInternal(
    callerId: string,
    request: TaskSubmitRequest,
  ): Promise<TaskSubmitResponse> {
    if (this.shuttingDown) {
      throw new GatewayError({ code: 'llm_cancelled', message: 'The gateway is shutting down' });
    }
    const parsed = this.validateSubmitRequest(callerId, request);
    this.assertSubmissionAuthorized(callerId, parsed);
    const toolFree = isToolFreeRequest(parsed);
    const toolsUsed = toolFree
      ? false
      : requestedRequiresTools(request.tools) || policyRequestsTools(request.toolPolicy);
    if (!this.taskStore.isLoaded) {
      throw new GatewayError({
        code: 'internal',
        message: 'Task store is not loaded',
      });
    }
    const { idempotencyKey } = request;
    const payloadHash = hashTaskPayload(request);
    const check = this.taskStore.checkIdempotency(callerId, idempotencyKey, payloadHash);
    if (check.kind === 'conflict') {
      throw new GatewayError({
        code: 'conflict',
        message: 'Idempotency key was already used with a different payload',
      });
    }
    if (check.kind === 'replay') {
      const existing = this.taskStore.get(check.taskId) ?? this.queue.getTask(check.taskId);
      if (existing) {
        return { taskId: existing.id, status: existing.status, deduplicated: true };
      }
    }
    this.assertAdmissionAvailable();
    if (!parsed.chat) return this.admitTask(callerId, request, payloadHash, toolsUsed);
    const chat = this.options.chat;
    if (!chat)
      throw new GatewayError({ code: 'unsupported', message: 'Chat sessions unavailable' });
    const sanitized = this.prepareChatSubmission(chat, parsed, parsed.chat);
    try {
      return await this.admitTask(callerId, sanitized, payloadHash, toolsUsed);
    } finally {
      chat.release(parsed.chat.sessionId);
    }
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity -- admission, capacity and durable enqueue
  private async admitTask(
    callerId: string,
    request: TaskSubmitRequest,
    payloadHash: string,
    toolsUsed: boolean,
  ): Promise<TaskSubmitResponse> {
    await this.admitExternalDispatch();

    const { idempotencyKey } = request;
    const taskId = this.idFactory();
    if (this.taskStore.get(taskId)) {
      throw new GatewayError({ code: 'conflict', message: 'Task identifier already in use' });
    }
    let routingConfig: RoutingConfig | undefined;
    try {
      routingConfig = this.options.getRoutingConfig();
    } catch (error) {
      this.report('routing-config', error);
      throw error;
    }
    const routeKey = routingConfig ? routeKeyForPurpose(routingConfig, request.purpose) : 'default';
    let resolved: Awaited<ReturnType<LlmGateway['resolveProviderForTask']>>;
    try {
      resolved = await this.resolveProviderForTask(request, taskId, callerId, routeKey);
    } catch (error) {
      throw gatewayErrorFromEnvelope(this.envelopeFor(error));
    }
    const binding = this.grants.bindTask({
      taskId,
      callerId: grantPrincipal(callerId),
      routeKey,
      requested: isToolFreeRequest(request) ? undefined : request.tools,
      usesTools: toolsUsed,
      toolFree: isToolFreeRequest(request),
    });
    if (!binding.ok) {
      throw new GatewayError({
        code: binding.code,
        message: binding.message,
        details: { reason: binding.reason },
      });
    }
    const sanitizedRequest: TaskRequest = {
      purpose: request.purpose,
      messages: request.messages,
      ...(request.chat && { chat: request.chat }),
      ...(request.responseSchema !== undefined ? { responseSchema: request.responseSchema } : {}),
      ...(request.requiredCapabilities !== undefined
        ? { requiredCapabilities: request.requiredCapabilities }
        : {}),
      ...(request.tools !== undefined ? { tools: request.tools } : {}),
      ...(request.toolPolicy !== undefined ? { toolPolicy: request.toolPolicy } : {}),
      ...(request.workspace !== undefined ? { workspace: request.workspace } : {}),
      ...(request.route !== undefined
        ? {
            route: {
              configId: request.route.configId,
              model: request.route.model,
              ...(request.route.reasoningLevel !== undefined
                ? { reasoningLevel: request.route.reasoningLevel }
                : {}),
            },
          }
        : {}),
      budget: request.budget,
      deadlineAt: request.deadlineAt,
    };
    const now = nowIso(this.clock);
    const record: TaskRecord = {
      id: taskId,
      callerId,
      idempotencyKey,
      payloadHash,
      purpose: request.purpose,
      request: sanitizedRequest,
      budget: request.budget,
      deadlineAt: request.deadlineAt,
      status: 'queued',
      attempts: 0,
      createdAt: now,
      startedAt: null,
      finishedAt: null,
      result: null,
      error: null,
      usage: null,
      toolCalls: { total: 0, events: [] },
      permissionSummary: { requested: 0, allowed: 0, denied: 0, timedOut: 0 },
      workspaceId: null,
      routeSnapshot: { ...resolved.snapshot, routeKey: resolved.routeKey },
      nextAttemptAt: null,
      schemaVersion: TASK_STORE_SCHEMA_VERSION,
    };
    this.activeMeta.set(taskId, {
      routeKey: resolved.routeKey,
      effectiveGrants: resolved.grants,
    });
    const capacity = this.queue.reserveCapacity(taskId);
    if (!capacity.ok) {
      this.grants.unbindTask(taskId);
      this.activeMeta.delete(taskId);
      throw gatewayErrorFromEnvelope(capacity.error);
    }
    // A denied route, exhausted budget or full queue must not consume the learner's approval.
    // Once WAL persistence starts its outcome may be uncertain; never release the claim then.
    let persisting = false;
    try {
      if (request.chat?.tutor?.intent === 'response')
        this.options.chat!.claimTutorResponse(request.chat);
      persisting = true;
      await this.taskStore.save(record);
    } catch (error) {
      this.queue.releaseCapacityReservation(capacity.reservation);
      this.grants.unbindTask(taskId);
      this.activeMeta.delete(taskId);
      if (!persisting) throw gatewayErrorFromEnvelope(this.envelopeFor(error));
      this.queue.noteStorageFailure(error, { operation: 'submit-save', taskId });
      throw this.storageUnavailableError('submit-save', taskId);
    }
    this.lastStatus.set(taskId, 'queued');
    this.emitEvent(taskId, {
      kind: 'status',
      taskId,
      status: 'queued',
      at: now,
    });
    const enqueued = this.queue.enqueue(taskId, capacity.reservation);
    if (!enqueued.ok) {
      const error =
        enqueued.error ??
        createLlmErrorEnvelope({
          code: 'queue_full',
          message: 'Task queue is full',
          retryable: true,
        });
      this.grants.unbindTask(taskId);
      this.activeMeta.delete(taskId);
      this.logger.info('llm.task.durable_accepted_deferred', {
        taskId,
        code: error.code,
      });
      return { taskId, status: 'queued', deduplicated: false };
    }
    this.logger.info('llm.task.submitted', {
      taskId,
      provider: record.routeSnapshot.configId,
      providerType: record.routeSnapshot.providerType,
      model: record.routeSnapshot.model,
      purpose: record.purpose,
      attempts: 0,
    });
    return { taskId, status: 'queued', deduplicated: false };
  }

  private serializeSubmit<T>(work: () => Promise<T>): Promise<T> {
    if (this.shuttingDown) {
      return Promise.reject(
        new GatewayError({ code: 'llm_cancelled', message: 'The gateway is shutting down' }),
      );
    }
    if (this.pendingSubmissions >= this.maxPendingSubmissions) {
      return Promise.reject(
        new GatewayError({
          code: 'queue_full',
          message: 'Too many pending task submissions',
          retryable: true,
        }),
      );
    }
    this.pendingSubmissions += 1;
    // Install the serialization barrier before a synchronous busy notification can reenter.
    const previous = this.submitChain;
    let advance!: () => void;
    this.submitChain = new Promise<void>((resolve) => {
      advance = resolve;
    });
    const run = this.pendingSubmissions === 1 ? work() : previous.then(work);
    const release = (): void => {
      this.pendingSubmissions -= 1;
      advance();
    };
    run.then(release, release);
    return run;
  }

  submitTask(callerId: string, request: TaskSubmitRequest): Promise<TaskSubmitResponse> {
    return this.serializeSubmit(() => this.submitInternal(callerId, request));
  }

  submit(callerId: string, request: TaskSubmitRequest): Promise<TaskSubmitResponse> {
    return this.serializeSubmit(() => this.submitInternal(callerId, request));
  }

  async getTask(callerId: string, taskId: string): Promise<TaskRecord> {
    if (typeof taskId !== 'string' || taskId.length === 0) {
      throw new GatewayError({ code: 'invalid_request', message: 'Task id is required' });
    }
    const record = this.queue.getTask(taskId) ?? this.taskStore.get(taskId);
    if (!record || record.callerId !== callerId) {
      throw new GatewayError({ code: 'not_found', message: 'Task was not found' });
    }
    return copyJson(record);
  }

  async cancelTask(
    callerId: string,
    taskId: string,
  ): Promise<{ taskId: string; status: TaskStatus; cancelled: boolean }> {
    return this.cancelTaskInternal(taskId, callerId);
  }

  private async cancelTaskInternal(
    taskId: string,
    callerId: string,
  ): Promise<{ taskId: string; status: TaskStatus; cancelled: boolean }> {
    const record = this.queue.getTask(taskId) ?? this.taskStore.get(taskId);
    if (!record || record.callerId !== callerId) {
      throw new GatewayError({ code: 'not_found', message: 'Task was not found' });
    }
    if (
      record.status === 'succeeded' ||
      record.status === 'failed' ||
      record.status === 'cancelled'
    ) {
      return { taskId, status: record.status, cancelled: false };
    }
    this.active.get(taskId)?.cancel();
    const cancelled = await this.queue.cancel(taskId);
    this.permissions.cancelTask(taskId, 'cancelled');
    const after = this.queue.getTask(taskId) ?? this.taskStore.get(taskId);
    if (!after) throw new GatewayError({ code: 'not_found', message: 'Task was not found' });
    return { taskId, status: after.status, cancelled: cancelled || after.status === 'cancelled' };
  }

  async respondToPermission(
    callerId: string,
    response: PermissionResponse,
  ): Promise<PermissionResolution> {
    if (
      typeof response.requestId !== 'string' ||
      response.requestId.length === 0 ||
      (response.decision !== 'allow' && response.decision !== 'deny') ||
      (response.scope !== undefined &&
        response.scope !== 'once' &&
        response.scope !== 'task' &&
        response.scope !== 'route') ||
      (response.message !== undefined &&
        (typeof response.message !== 'string' || response.message.trim().length === 0))
    ) {
      throw new GatewayError({
        code: 'invalid_request',
        message: 'Permission response is malformed',
      });
    }
    const mark = this.awaitingMarks.get(response.requestId);
    if (mark) await mark;
    const result: PermissionRespondResult = this.permissions.respond(response, { callerId });
    if (!result.ok) {
      throw new GatewayError({ code: result.code, message: result.message });
    }
    const chainEntries = [...this.permissionChains.values()];
    await Promise.allSettled(chainEntries);
    const taskId = result.resolution.taskId;
    const chain = this.permissionChains.get(taskId);
    if (chain) await chain;
    return result.resolution;
  }

  async recover(): Promise<{ queued: number; retried: number; failed: number; skipped: number }> {
    if (this.shuttingDown) {
      throw new GatewayError({ code: 'llm_cancelled', message: 'The gateway is shut down' });
    }
    if (!this.taskStore.isLoaded) {
      throw new GatewayError({ code: 'internal', message: 'Task store is not loaded' });
    }
    await this.reconcileStalePermissions();
    const summary = await this.queue.recover(this.taskStore.list());
    if (this.isStoragePaused()) this.scheduleStorageRecoveryProbe();
    await this.publishRecoveryStatus();
    return summary;
  }

  /** Drains unresolved task transitions once storage is writable again and resumes admission. */
  async reopenStorage(): Promise<boolean> {
    this.clearStorageRecoveryTimer();
    return this.attemptStorageRecovery();
  }

  private async reconcileStalePermissions(): Promise<void> {
    for (const record of this.taskStore.listPermissionRecords()) {
      if (record.status !== 'pending') continue;
      const taskId = record.request.taskId;
      if (this.active.has(taskId)) continue;
      this.permissions.cancelTask(taskId, 'cancelled');
      try {
        await this.taskStore.clearPermissionsForTask(taskId);
      } catch (error) {
        this.queue.noteStorageFailure(error, {
          operation: 'reconcile-permissions',
          taskId,
        });
      }
      if (this.options.projections) {
        await this.options.projections.removePermissionById(record.request.id).catch((error) => {
          this.report('permission-projection', error, taskId);
        });
      }
    }
  }

  private isStorageUpdateError(error: unknown): boolean {
    if (this.queue.isAdmissionPaused) return true;
    const message = error instanceof Error ? error.message : '';
    return message.startsWith('Task storage is unavailable');
  }

  private async updateRunContext(
    context: TaskRunContext,
    patch: Partial<TaskRecord>,
    execution: TaskExecution,
    operation: string,
  ): Promise<void> {
    for (;;) {
      try {
        await context.update(patch);
        execution.throwRunUpdateAbort(context.signal);
        if (this.isStoragePaused()) {
          if (!(await this.waitForStorageRecovery(execution.signal))) {
            execution.throwRunUpdateAbort(context.signal);
          }
        }
        return;
      } catch (error) {
        if (!this.isStorageUpdateError(error)) throw error;
        execution.throwRunUpdateAbort(context.signal);
        this.report(operation, error, execution.taskId);
        if (await this.waitForStorageRecovery(execution.signal)) continue;
        execution.throwRunUpdateAbort(context.signal);
        throw new GatewayError({
          code: 'llm_unavailable',
          message: 'Task storage is unavailable',
          retryable: true,
        });
      }
    }
  }

  private async attachWorkspace(
    record: TaskRecord,
    context: TaskRunContext,
    execution: TaskExecution,
    isHarness: boolean,
  ): Promise<WorkspaceHandle | null> {
    const needsWorkspace = isHarness || record.request.workspace !== undefined;
    if (!needsWorkspace) return null;
    const manager = this.options.workspace;
    if (!manager) {
      throw new GatewayError({
        code: 'workspace_limit',
        message: isHarness
          ? 'A workspace manager is required for harness tasks'
          : 'A workspace manager is required for the requested workspace',
      });
    }
    const spec = record.request.workspace ?? { kind: 'ephemeral' as const };
    const handle = await manager.create({
      taskId: record.id,
      callerId: record.callerId,
      spec,
    });
    execution.workspace = handle;
    await this.updateRunContext(
      context,
      { workspaceId: handle.workspaceId },
      execution,
      'workspace-update',
    );
    return handle;
  }

  private buildTutorToolkit(
    record: TaskRecord,
    execution: TaskExecution,
    providerConfig: ProviderConfig,
    capabilities: ProviderCapabilities,
    signal: AbortSignal,
  ): TaskToolkit | null {
    const tutor = this.assertTutorAuthorized(record);
    if (providerConfig.tools.enabled !== true) return null;
    const allowed = this.tutorAllowedToolNames(record);
    if (allowed.length === 0) return null;
    const allowedSet = new Set(allowed);
    const registry = new ToolRegistry({ maxTools: allowed.length });
    for (const registration of tutor.tools(record)) {
      if (!isTutorToolName(registration.name) || !allowedSet.has(registration.name)) continue;
      if (registration.owner?.kind !== 'core' || registration.group !== 'core') continue;
      if (registration.requiredGrant !== 'core') continue;
      try {
        registry.register({
          ...registration,
          allowedCallers: [record.callerId],
        });
      } catch (error) {
        this.report('tutor-tool-registration', error, record.id);
      }
    }
    if (registry.size === 0) return null;
    return createTaskToolkit({
      registry,
      taskId: record.id,
      callerId: record.callerId,
      workspaceId: execution.workspace?.workspaceId ?? record.workspaceId ?? null,
      signal,
      callerGrants: ['llm.generate', 'llm.tools'],
      grants: { coreTools: [...allowed] },
      toolGroups: {
        enabled: true,
        groups: { web: false, core: true, plugin: false, mcp: false },
      },
      providerToolPolicy: providerConfig.tools,
      toolPolicy: record.routeSnapshot.toolPolicy,
      providerCapabilities: {
        toolCategories: capabilities.toolCategories,
        ...(capabilities.webTools !== undefined ? { webTools: capabilities.webTools } : {}),
      },
      resultCapBytes: this.resultCapBytes,
      toolTimeoutMs: this.toolTimeoutMs,
      authorizationCheck: () => this.options.tutor?.authorized(record) === true,
      onError: (report) =>
        this.logger.warn('llm.tool.failed', {
          taskId: report.taskId,
          tool: report.toolName,
          errorCode: report.errorCode,
        }),
    });
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity
  private async buildToolkit(
    record: TaskRecord,
    execution: TaskExecution,
    providerConfig: ProviderConfig,
    capabilities: ProviderCapabilities,
    signal: AbortSignal,
  ): Promise<TaskToolkit | null> {
    if (isTutorChatRequest(record)) {
      return this.buildTutorToolkit(record, execution, providerConfig, capabilities, signal);
    }
    const globalRegistry = this.options.tools;
    const webTools = this.options.webTools;
    const mcp = this.options.mcp;
    if (!globalRegistry && !webTools && !mcp) return null;
    const registry = new ToolRegistry({ maxTools: 512 });
    const registerSafe = (registration: ToolRegistration): void => {
      try {
        registry.register(registration);
      } catch (error) {
        this.report('tool-registration', error, record.id);
      }
    };
    for (const tool of globalRegistry?.list() ?? []) {
      const registration: ToolRegistration = {
        owner: tool.owner,
        name: tool.name,
        ...(tool.title !== undefined ? { title: tool.title } : {}),
        description: tool.description,
        group: tool.group,
        scope: tool.scope,
        category: tool.category,
        requiredGrant: tool.requiredGrant,
        inputSchema: tool.inputSchema,
        ...(tool.outputSchema !== undefined ? { outputSchema: tool.outputSchema } : {}),
        ...(tool.allowedCallers !== undefined ? { allowedCallers: tool.allowedCallers } : {}),
        execute: (input, executionContext) => tool.execute(input, executionContext),
      };
      registerSafe(registration);
    }
    if (webTools) {
      for (const definition of webTools.listTools()) {
        const toolName = definition.name;
        registerSafe({
          owner: { kind: 'builtin-web' },
          name: toolName,
          description: definition.description,
          group: 'web',
          scope: 'task',
          category: 'web',
          requiredGrant: 'web',
          inputSchema: definition.inputSchema,
          execute: async (input, executionContext) => {
            if (
              webTools.getConfigSnapshot().allowPrivateNetwork &&
              this.grants.getConsents().privateNetwork !== true
            ) {
              return {
                content: 'unauthorized: Private network access consent is required.',
                isError: true,
                errorCode: 'unauthorized' as const,
              };
            }
            const result = await webTools.execute(
              { id: 'web', name: toolName, arguments: input },
              { signal: executionContext.signal },
            );
            return {
              content: result.content,
              isError: result.isError,
              ...(result.errorCode !== undefined ? { errorCode: result.errorCode } : {}),
              ...(result.image !== undefined ? { image: result.image } : {}),
            };
          },
        });
      }
    }
    if (mcp && record.routeSnapshot.toolPolicy) {
      const grantServers = Object.keys(execution.effectiveGrants.mcpServers ?? {});
      for (const serverId of grantServers) {
        const snapshot = mcp.getSnapshot(serverId);
        if (!snapshot || !snapshot.enabled) continue;
        let bindings;
        try {
          bindings = await mcp.discoverWireTools(serverId, { signal });
        } catch (error) {
          this.report('mcp-discover', error, record.id);
          continue;
        }
        for (const binding of bindings) {
          const toolName = binding.toolName;
          registerSafe({
            owner: { kind: 'mcp', serverId },
            name: toolName,
            ...(binding.info.title !== undefined ? { title: binding.info.title } : {}),
            description: binding.info.description || `MCP tool ${toolName}`,
            group: 'mcp',
            scope: 'task',
            category: 'mcp',
            requiredGrant: 'mcp',
            inputSchema: binding.info.inputSchema,
            execute: async (input, executionContext) => {
              const result = await mcp.callTool(serverId, toolName, input, {
                callId: 'mcp',
                signal: executionContext.signal,
                vision: capabilities.vision === true,
              });
              return {
                content: result.content,
                isError: result.isError,
                ...(result.errorCode !== undefined ? { errorCode: result.errorCode } : {}),
                ...(result.image !== undefined ? { image: result.image } : {}),
              };
            },
          });
        }
      }
    }
    if (registry.size === 0) return null;
    const toolkit = createTaskToolkit({
      registry,
      taskId: record.id,
      callerId: record.callerId,
      workspaceId: execution.workspace?.workspaceId ?? record.workspaceId ?? null,
      signal,
      callerGrants: this.grants.getCallerGrants(record.callerId),
      grants: execution.effectiveGrants,
      toolGroups: this.grants.getToolGroups(),
      providerToolPolicy: providerConfig.tools,
      toolPolicy: record.routeSnapshot.toolPolicy,
      taskRequirements: record.request.tools,
      providerCapabilities: {
        toolCategories: capabilities.toolCategories,
        ...(capabilities.webTools !== undefined ? { webTools: capabilities.webTools } : {}),
      },
      resultCapBytes: this.resultCapBytes,
      toolTimeoutMs: this.toolTimeoutMs,
      onError: (report) =>
        this.logger.warn('llm.tool.failed', {
          taskId: report.taskId,
          tool: report.toolName,
          errorCode: report.errorCode,
        }),
    });
    return toolkit;
  }

  private providerRuntimeDeps(): ProviderRuntimeDeps {
    const fetchPort: FetchLike =
      this.options.fetch ??
      ((url, init) =>
        fetch(url, {
          method: init.method,
          headers: init.headers,
          ...(init.body !== undefined ? { body: init.body } : {}),
          ...(init.signal !== undefined ? { signal: init.signal } : {}),
        }) as unknown as ReturnType<FetchLike>);
    return {
      fetch: fetchPort,
      clock: { now: () => new Date(this.clock()) },
      resolveSecret: async (config, field) => {
        let value: string | undefined;
        if (this.options.resolveSecret) {
          value = await this.options.resolveSecret(config, field);
        } else if (this.secrets) {
          const { providerSecretKey } = await import('./secrets.js');
          const stored = await this.secrets.get(providerSecretKey(config.id, field));
          value = stored ?? undefined;
        }
        this.addSecret(value);
        return value;
      },
    };
  }

  private createProviderClient(config: ProviderConfig): ProviderClient {
    const custom = this.options.clientFactory?.(config, config.type);
    if (custom) return custom;
    const deps = this.providerRuntimeDeps();
    switch (config.type) {
      case 'openai-compatible':
        return createOpenAiCompatibleAdapter(deps).createClient(config);
      case 'anthropic':
        return createAnthropicAdapter(deps).createClient(config);
      case 'ollama':
        return createOllamaAdapter(deps).createClient(config);
      default:
        throw new GatewayError({
          code: 'provider_config_invalid',
          message: `Provider type ${config.type} cannot run model requests`,
        });
    }
  }

  private resolveHarnessAdapter(config: ProviderConfig): HarnessAdapter | null {
    const injected = this.options.harnessAdapters;
    if (typeof injected === 'function') {
      const adapter = injected(config);
      if (adapter) return adapter;
      return null;
    } else if (injected?.[config.type]) {
      return injected[config.type] ?? null;
    }
    if (!HARNESS_PROVIDER_TYPES.has(config.type)) return null;
    const settings = config.settings;
    const command = typeof settings.command === 'string' ? settings.command : undefined;
    const model = typeof settings.model === 'string' ? settings.model : undefined;
    const hostConsent = settings.hostConsent === true;
    const base = {
      settings,
      ...(command !== undefined ? { command } : {}),
      ...(model !== undefined ? { model } : {}),
      hostConsent,
    };
    switch (config.type) {
      case 'claude-code':
        return createClaudeCodeAdapter(base);
      case 'codex':
        return createCodexAdapter(base);
      case 'omp':
        return createOmpAdapter(base);
      case 'pi':
        return createPiAdapter(base);
      case 'acp':
        return createAcpAdapter(base);
      default:
        return null;
    }
  }

  private async runModelAttempt(
    record: TaskRecord,
    execution: TaskExecution,
    harnessExecution: HarnessExecution,
    toolkit: TaskToolkit | null,
    config: ProviderConfig,
    model: CatalogModel,
    capabilities: ProviderCapabilities,
    policy: ToolPolicy,
  ): Promise<{ result: TaskResult; usage: TaskRecord['usage'] }> {
    const client = this.createProviderClient(config);
    const authorizationCheck = this.tutorAuthorizationCheck(record);
    return new ModelToolLoop({
      record,
      execution,
      client,
      model,
      capabilities,
      policy,
      toolkit,
      maxToolCalls: this.maxToolCalls,
      toolTimeoutMs: this.toolTimeoutMs,
      resultCapBytes: this.resultCapBytes,
      clock: this.clock,
      redact: (text) => this.redact(text),
      report: (operation, error, taskId) => this.report(operation, error, taskId),
      authorizePermission: (request) => this.authorizeAttemptPermission(record, execution, request),
      ensureWorkspaceQuota: () => harnessExecution.ensureWorkspaceQuota(),
      toGatewayError: (error) => gatewayErrorFromEnvelope(this.envelopeFor(error)),
      ...(authorizationCheck !== undefined ? { authorizationCheck } : {}),
    }).run();
  }

  private authorizeAttemptPermission(
    record: TaskRecord,
    execution: TaskExecution,
    request: AttemptPermissionRequest,
  ): Promise<PermissionDecision> {
    return this.permissions.authorize({
      taskId: record.id,
      callerId: record.callerId,
      routeKey: this.activeMeta.get(record.id)?.routeKey ?? execution.routeKey,
      source: request.source,
      tool: request.tool,
      wireName: request.wireName,
      category: request.category,
      arguments: request.arguments,
      policy: request.policy,
      deadlineAtMs: request.tracker.deadlineMs,
      unattended:
        typeof this.options.unattended === 'function'
          ? this.options.unattended(record)
          : this.options.unattended === true,
      signal: request.signal,
    });
  }

  private observeTaskContent(event: TaskContentEvent): void {
    try {
      this.taskContent.apply(event);
    } catch (error) {
      this.report('task-content', error, event.taskId);
    }
    if (!this.options.onTaskContent) return;
    try {
      this.options.onTaskContent(event);
    } catch (error) {
      this.report('task-content-callback', error, event.taskId);
    }
  }

  private async attemptWithProvider(
    record: TaskRecord,
    execution: TaskExecution,
    harnessExecution: HarnessExecution,
    config: ProviderConfig,
    model: CatalogModel,
    capabilities: ProviderCapabilities,
    policy: ToolPolicy,
    toolkit: TaskToolkit | null,
  ): Promise<{ result: TaskResult; usage: TaskRecord['usage'] }> {
    const adapter = this.resolveHarnessAdapter(config);
    if (adapter) {
      return harnessExecution.run(adapter, config, model, capabilities, policy, toolkit);
    }
    return this.runModelAttempt(
      record,
      execution,
      harnessExecution,
      toolkit,
      config,
      model,
      capabilities,
      policy,
    );
  }

  private findModel(
    providerSnapshot: ProviderConfigSnapshot | undefined,
    modelId: string,
  ): CatalogModel | undefined {
    const models = providerSnapshot?.catalog.models ?? [];
    return models.find((model) => model.id === modelId);
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity -- full fallback capability matching
  private fallbackRuntime(
    record: TaskRecord,
    fallback: RouteSnapshot['fallbacks'][number],
  ): { config: ProviderConfig; model: CatalogModel; capabilities: ProviderCapabilities } | null {
    const config = this.providers.getConfig(fallback.configId);
    if (!config || !config.enabled) return null;
    const snapshot = this.getProviderSnapshot(fallback.configId);
    if (!snapshot || !snapshot.enabled || snapshot.status.state === 'disabled') return null;
    const model = this.findModel(snapshot, fallback.model) ?? {
      id: fallback.model,
      label: fallback.model,
      supportsTools: snapshot.capabilities.toolCalling,
      supportsStructuredOutput: snapshot.capabilities.structuredOutput,
      supportsVision: snapshot.capabilities.vision,
    };
    const requirements = record.request.requiredCapabilities ?? {};
    const toolsUsed =
      requestedRequiresTools(record.request.tools) ||
      policyRequestsTools(record.routeSnapshot.toolPolicy);
    if (toolsUsed && snapshot.capabilities.toolCalling && !model.supportsTools) return null;
    if (
      toolsUsed &&
      !snapshot.capabilities.toolCalling &&
      !(snapshot.capabilities.harnessTools && snapshot.capabilities.permissionTiers.length > 0)
    ) {
      return null;
    }
    const tier = record.routeSnapshot.toolPolicy.harnessTier ?? record.request.tools?.harnessTier;
    if (
      tier !== undefined &&
      tier !== 'no_tools' &&
      !snapshot.capabilities.permissionTiers.includes(tier)
    ) {
      return null;
    }
    if (toolsUsed && snapshot.tools.enabled !== true) return null;
    if (requirements.structuredOutput && !snapshot.capabilities.structuredOutput) return null;
    if (requirements.vision && !snapshot.capabilities.vision) return null;
    if (requirements.toolCalling && !snapshot.capabilities.toolCalling) return null;
    if (requirements.harnessTools && !snapshot.capabilities.harnessTools) return null;
    if (requirements.coreMcpTools && !snapshot.capabilities.coreMcpTools) return null;
    if (requirements.webTools && snapshot.capabilities.webTools === false) return null;
    if (requirements.structuredOutput && model.supportsStructuredOutput === false) return null;
    if (requirements.vision && model.supportsVision === false) return null;
    if (
      requirements.minContextTokens !== undefined &&
      (model.contextWindow === undefined || model.contextWindow < requirements.minContextTokens)
    ) {
      return null;
    }
    if (
      requirements.toolCategories !== undefined &&
      requirements.toolCategories.length > 0 &&
      !requirements.toolCategories.every((category) =>
        snapshot.capabilities.toolCategories.includes(category),
      )
    ) {
      return null;
    }
    if (requirements.costReporting && !snapshot.capabilities.costReporting && !model.pricing) {
      return null;
    }
    if (
      record.budget.maxCostUsd !== undefined &&
      !snapshot.capabilities.costReporting &&
      !model.pricing
    ) {
      return null;
    }
    return { config, model, capabilities: snapshot.capabilities };
  }

  /** A v4 task may have committed in SQLite just before the process stopped. Its retired
   * teaching command is never valid authorization to dispatch under the new contract. */
  private recoverChatTask(task: TaskRecord): TaskRecord | undefined {
    const turn = task.request.chat;
    if (!turn) return undefined;
    if (!turn.tutor || ChatTurnTutorSchema.safeParse(turn.tutor).success) {
      return this.options.chat?.recovered(task, turn);
    }
    const chat = { ...turn };
    delete chat.tutor;
    const retired = { ...task, request: { ...task.request, chat } };
    return (
      this.options.chat?.recovered(retired, chat) ?? {
        ...retired,
        status: 'failed',
        finishedAt: nowIso(this.clock),
        nextAttemptAt: null,
        error: createLlmErrorEnvelope({
          code: 'llm_interrupted',
          message: 'Tutoring changed during an upgrade. Review the saved lesson before continuing.',
          retryable: false,
        }),
      }
    );
  }

  private prepareDispatchRecord(task: TaskRecord): TaskRecord {
    if (!task.request.chat) return task;
    if (!isTutorChatRequest(task)) {
      if (!this.options.chat) {
        throw new GatewayError({ code: 'unsupported', message: 'Chat sessions unavailable' });
      }
      return this.options.chat.forDispatch(task, task.request.chat);
    }
    const tutor = this.assertTutorAuthorized(task);
    const messages = tutor.prepare(task);
    if (!Array.isArray(messages) || messages.length === 0) {
      throw new GatewayError({
        code: 'internal',
        message: 'Tutor context is unavailable',
      });
    }
    return {
      ...task,
      request: { ...task.request, messages: messages.map((message) => ({ ...message })) },
    };
  }

  private async runTask(task: TaskRecord, context: TaskRunContext): Promise<TaskRunOutcome> {
    let record: TaskRecord;
    try {
      record = this.prepareDispatchRecord(task);
    } catch (error) {
      this.grants.unbindTask(task.id);
      this.activeMeta.delete(task.id);
      return { kind: 'failed', error: this.envelopeFor(error) };
    }
    const recoveredRouteKey = record.routeSnapshot.routeKey ?? this.deriveRouteKey(record.purpose);
    const routeKey = this.activeMeta.get(record.id)?.routeKey ?? recoveredRouteKey;
    let executionRef: TaskExecution | null = null;
    const execution = new TaskExecution({
      record,
      routeKey,
      effectiveGrants: {},
      clock: this.clock,
      scheduler: this.scheduler,
      emitEvent: (taskId, event) => this.emitEvent(taskId, event),
      logger: this.logger,
      admitPeriod: () => this.admitExternalDispatch(),
      settleUsage: (delta) => this.settleProviderUsage(delta),
      persistUsage: async (usage) => {
        if (!executionRef) return;
        await this.updateRunContext(context, { usage }, executionRef, 'usage-update');
      },
      observeContent: (event) => this.observeTaskContent(event),
      redact: (text) => this.redact(text),
    });
    executionRef = execution;
    this.active.set(record.id, execution);
    let grantsDenied = false;
    if (!this.activeMeta.has(record.id)) {
      const metaResolution = this.computeEffectiveGrants(record, routeKey);
      if (metaResolution) {
        execution.effectiveGrants = metaResolution;
        this.activeMeta.set(record.id, { routeKey, effectiveGrants: metaResolution });
      } else {
        grantsDenied = true;
      }
    } else {
      execution.effectiveGrants = this.activeMeta.get(record.id)?.effectiveGrants ?? {};
    }
    const harnessExecution = new HarnessExecution({
      record,
      execution,
      scheduler: this.scheduler,
      clock: this.clock,
      logger: this.logger,
      maxToolCalls: this.maxToolCalls,
      report: (operation, error, taskId) => this.report(operation, error, taskId),
      redact: (text) => this.redact(text),
      authorizePermission: (request) => this.authorizeAttemptPermission(record, execution, request),
      workspace: this.options.workspace,
      mcpEndpoint: this.options.mcpEndpoint,
      mcpEndpointUrl: this.options.mcpEndpointUrl,
      getMcpEndpointUrl: this.options.getMcpEndpointUrl,
      tokenRegistry: this.options.tokenRegistry,
      toolGroups: this.grants.getToolGroups(),
      cliEntry: this.options.cliEntry,
      harnessRunDeps: this.options.harnessRunDeps,
      toGatewayError: (error) => gatewayErrorFromEnvelope(this.envelopeFor(error)),
    });
    let retryOutcome = false;
    // eslint-disable-next-line sonarjs/cognitive-complexity
    const runPromise = (async (): Promise<TaskRunOutcome> => {
      try {
        if (grantsDenied) {
          return {
            kind: 'failed',
            error: createLlmErrorEnvelope({
              code: 'unauthorized',
              message: 'Task grants are no longer authorized',
              retryable: false,
            }),
          };
        }
        const remaining = execution.remainingMs(record.deadlineAt);
        if (remaining <= 0) {
          return {
            kind: 'failed',
            error: createLlmErrorEnvelope({
              code: 'llm_timeout',
              message: 'Task deadline expired before launch',
              retryable: false,
            }),
          };
        }
        await this.admitExternalDispatch();
        execution.start(remaining, context.signal);

        const providerConfig = this.providers.getConfig(record.routeSnapshot.configId);
        if (!providerConfig || !providerConfig.enabled) {
          return {
            kind: 'failed',
            error: createLlmErrorEnvelope({
              code: 'provider_not_configured',
              message: `Provider configuration ${record.routeSnapshot.configId} is not available`,
              retryable: false,
            }),
          };
        }
        const providerSnapshot = this.getProviderSnapshot(providerConfig.id);
        if (!providerSnapshot) {
          return {
            kind: 'failed',
            error: createLlmErrorEnvelope({
              code: 'provider_config_invalid',
              message: 'Provider runtime snapshot is unavailable',
              retryable: false,
            }),
          };
        }
        const capabilities = providerSnapshot.capabilities;
        const model = this.findModel(providerSnapshot, record.routeSnapshot.model) ?? {
          id: record.routeSnapshot.model,
          label: record.routeSnapshot.model,
          supportsTools: capabilities.toolCalling,
          supportsStructuredOutput: capabilities.structuredOutput,
          supportsVision: capabilities.vision,
        };
        const policy = record.routeSnapshot.toolPolicy;
        const isHarness = this.resolveHarnessAdapter(providerConfig) !== null;
        const anyHarness =
          isHarness ||
          record.routeSnapshot.fallbacks.some((fallback) => {
            const fallbackConfig = this.providers.getConfig(fallback.configId);
            return fallbackConfig !== null && this.resolveHarnessAdapter(fallbackConfig) !== null;
          });
        try {
          await this.attachWorkspace(record, context, execution, anyHarness);
          await harnessExecution.ensureWorkspaceQuota();
        } catch (error) {
          if (execution.cancelled || context.signal.aborted) return { kind: 'cancelled' };
          return { kind: 'failed', error: this.envelopeFor(error) };
        }
        const toolkit = await this.buildToolkit(
          record,
          execution,
          providerConfig,
          capabilities,
          execution.signal,
        );
        execution.toolkit = toolkit;
        let activeToolkit = toolkit;

        const attemptOnce = async (
          config: ProviderConfig,
          attemptModel: CatalogModel,
          attemptCapabilities: ProviderCapabilities,
          attemptPolicy: ToolPolicy,
          attemptNumberLabel?: string,
        ): Promise<{ result: TaskResult; usage: TaskRecord['usage'] }> => {
          const started = this.clock();
          try {
            const outcome = await this.attemptWithProvider(
              record,
              execution,
              harnessExecution,
              config,
              attemptModel,
              attemptCapabilities,
              attemptPolicy,
              activeToolkit,
            );
            const reconciled = {
              ...outcome,
              result: execution.reconcileResult(outcome.result),
            };
            outcome.result = reconciled.result;
            this.logger.info('llm.task.attempt', {
              taskId: record.id,
              provider: config.id,
              providerType: config.type,
              model: attemptModel.id,
              attempt: record.attempts,
              outcome: 'succeeded',
              durationMs: Math.max(0, this.clock() - started),
              ...(attemptNumberLabel ? { fallback: attemptNumberLabel } : {}),
            });
            return outcome;
          } catch (error) {
            if (error instanceof GatewayError && error.code === 'llm_timeout') {
              this.logger.info('llm.task.attempt', {
                taskId: record.id,
                provider: config.id,
                model: attemptModel.id,
                attempt: record.attempts,
                outcome: 'failed',
                errorCode: error.code,
                durationMs: Math.max(0, this.clock() - started),
              });
            }
            throw error;
          }
        };

        let result: { result: TaskResult; usage: TaskRecord['usage'] } | null = null;
        let lastError: LlmErrorEnvelope | null = null;
        try {
          result = await attemptOnce(providerConfig, model, capabilities, policy);
        } catch (error) {
          lastError = this.envelopeFor(error);
        }
        if (!result && lastError) {
          if (
            execution.deadlineExceeded ||
            (lastError.code === 'llm_timeout' && context.signal.aborted)
          ) {
            await context
              .update(execution.contextUpdatePatch())
              .catch((updateError) => this.report('deadline-update', updateError, record.id));
            return {
              kind: 'failed',
              error: this.envelopeFor(
                new GatewayError({
                  code: 'llm_timeout',
                  message: 'Task wall-clock deadline exceeded',
                }),
              ),
            };
          }
          if (execution.cancelled || context.signal.aborted) {
            return { kind: 'cancelled' };
          }
          const hasFallback = record.routeSnapshot.fallbacks.length > 0;
          const decision = this.retry.decide({
            error: lastError,
            attemptsMade: record.attempts,
            deadlineAt: record.deadlineAt,
            now: this.clock(),
            outputEmitted: execution.outputEmitted,
            toolCalled: execution.toolCalled,
            permissionInterrupted: execution.permissionInterrupted,
            permissionRequested: execution.permissionRequested,
            hasFallback,
            workspace: record.request.workspace,
          });
          // A lost response after paid review may already have consumed the learner's budget.
          if (decision.action === 'retry' && record.request.chat?.tutor?.intent !== 'response') {
            retryOutcome = true;
            await context
              .update(execution.contextUpdatePatch())
              .catch((updateError) => this.report('retry-update', updateError, record.id));
            return { kind: 'retry', error: lastError, delayMs: decision.delayMs };
          }
          if (decision.action === 'fallback' && isTutorChatRequest(record)) {
            lastError = decision.error;
          } else if (decision.action === 'fallback') {
            for (const [index, fallback] of record.routeSnapshot.fallbacks.entries()) {
              if (execution.deadlineExceeded || context.signal.aborted) break;
              const runtime = this.fallbackRuntime(record, fallback);
              if (!runtime) continue;
              try {
                await this.admitExternalDispatch();
                const fallbackToolkit = await this.buildToolkit(
                  record,
                  execution,
                  runtime.config,
                  runtime.capabilities,
                  execution.signal,
                );
                if (activeToolkit && activeToolkit !== fallbackToolkit) activeToolkit.clear();
                activeToolkit = fallbackToolkit;
                execution.toolkit = fallbackToolkit;
                result = await attemptOnce(
                  runtime.config,
                  runtime.model,
                  runtime.capabilities,
                  policy,
                  `fallback-${index + 1}`,
                );
                execution.resetRunFlags();
                break;
              } catch (error) {
                lastError = this.envelopeFor(error);
                if (
                  !isTransientFailure(lastError, {
                    deadlineRemainingMs: Math.max(0, Date.parse(record.deadlineAt) - this.clock()),
                  })
                ) {
                  break;
                }
              }
            }
          } else if (decision.action === 'stop') {
            lastError = decision.error;
          }
        }
        if (!result) {
          const error =
            lastError ??
            createLlmErrorEnvelope({
              code: 'internal',
              message: 'Task failed without a result',
              retryable: false,
            });
          await context
            .update(execution.contextUpdatePatch())
            .catch((updateError) => this.report('failure-update', updateError, record.id));
          return { kind: 'failed', error };
        }
        const update = {
          result: result.result,
          usage: result.usage,
          toolCalls: execution.snapshotToolCalls(),
          permissionSummary: { ...execution.permissionSummary },
          workspaceId: execution.workspace?.workspaceId ?? record.workspaceId ?? null,
          error: null,
        };
        if (task.request.chat) {
          if (this.shuttingDown || execution.cancelled || context.signal.aborted)
            return { kind: 'cancelled' };
          if (execution.deadlineExceeded)
            throw new GatewayError({
              code: 'llm_timeout',
              message: 'Task wall-clock deadline exceeded',
            });
          update.result = {
            ...result.result,
            text: this.taskContent.redactText(result.result.text),
          };
          return { kind: 'done', update };
        }
        await this.updateRunContext(context, update, execution, 'result-update');
        return { kind: 'done' };
      } catch (error) {
        if (execution.deadlineExceeded) {
          const deadlineFailure = createLlmErrorEnvelope({
            code: 'llm_timeout',
            message: 'Task wall-clock deadline exceeded',
            retryable: false,
          });
          await context
            .update(execution.contextUpdatePatch())
            .catch((updateError) => this.report('deadline-update', updateError, record.id));
          return { kind: 'failed', error: deadlineFailure };
        }
        if (execution.cancelled || context.signal.aborted) return { kind: 'cancelled' };
        const failure = this.envelopeFor(error);
        await context
          .update(execution.contextUpdatePatch())
          .catch((updateError) => this.report('failure-update', updateError, record.id));
        return { kind: 'failed', error: failure };
      } finally {
        await execution.finalize({
          retryOutcome,
          cleanupResources: () => harnessExecution.cleanup(),
          removeActive: () => {
            this.active.delete(record.id);
          },
          releaseBindings: () => {
            this.permissions.releaseTask(record.id);
            this.grants.unbindTask(record.id);
            this.activeMeta.delete(record.id);
          },
        });
      }
    })();
    this.activeRunPromises.add(runPromise);
    void runPromise.finally(() => {
      this.activeRunPromises.delete(runPromise);
    });
    return runPromise;
  }

  private deriveRouteKey(purpose: string): string {
    try {
      const config = this.options.getRoutingConfig();
      return config ? routeKeyForPurpose(config, purpose) : 'default';
    } catch (error) {
      this.report('derive-route-key', error);
      return 'default';
    }
  }

  private computeEffectiveGrants(record: TaskRecord, routeKey: string): ToolGrants | null {
    try {
      if (isToolFreeRequest(record.request)) {
        const resolution = this.grants.resolveForTask({
          callerId: grantPrincipal(record.callerId),
          routeKey,
          taskId: record.id,
          toolFree: true,
        });
        if (!resolution.ok) return null;
        if (!isTutorChatRequest(record)) return {};
        if (!this.options.tutor?.authorized(record)) return null;
        const allowed = this.tutorAllowedToolNames(record);
        return allowed.length > 0 ? { coreTools: allowed } : {};
      }
      const resolution = this.grants.resolveForTask({
        callerId: record.callerId,
        routeKey,
        taskId: record.id,
        requested: record.request.tools,
        usesTools:
          requestedRequiresTools(record.request.tools) ||
          policyRequestsTools(record.routeSnapshot.toolPolicy),
      });
      return resolution.ok ? resolution.effective : null;
    } catch (error) {
      this.report('effective-grants', error, record.id);
      return null;
    }
  }

  async shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shuttingDown = true;
    this.options.chat?.shutdown();
    // eslint-disable-next-line sonarjs/cognitive-complexity
    this.shutdownPromise = (async () => {
      this.clearStorageRecoveryTimer();
      this.resolveStorageRecoveryWaiters(false);
      if (this.storageRecoveryInFlight) {
        try {
          await this.storageRecoveryInFlight;
        } catch (error) {
          this.report('shutdown-storage-recovery', error);
        }
      }
      const activeIds = new Set<string>([...this.active.keys(), ...this.queueActiveIds()]);
      for (const taskId of activeIds) {
        this.active.get(taskId)?.cancelForShutdown();
        try {
          await this.queue.cancel(taskId);
        } catch (error) {
          this.report('shutdown-cancel', error, taskId);
        }
        this.permissions.cancelTask(taskId, 'cancelled');
      }
      await Promise.allSettled([...this.activeRunPromises]);
      try {
        this.queue.shutdown();
      } catch (error) {
        this.report('shutdown-queue', error);
      }
      try {
        await this.permissions.shutdown();
      } catch (error) {
        this.report('shutdown-permissions', error);
      }
      try {
        this.options.mcpEndpoint?.endAll();
      } catch (error) {
        this.report('shutdown-mcp-endpoint', error);
      }
      try {
        this.options.tokenRegistry?.revokeAll();
      } catch (error) {
        this.report('shutdown-tokens', error);
      }
      try {
        await this.options.mcp?.shutdown();
      } catch (error) {
        this.report('shutdown-mcp', error);
      }
      try {
        await this.options.workspace?.shutdown();
      } catch (error) {
        this.report('shutdown-workspace', error);
      }
      for (const taskId of [...this.activeMeta.keys()]) {
        this.grants.unbindTask(taskId);
      }
      this.activeMeta.clear();
      if (this.taskStore.isLoaded) {
        try {
          await this.taskStore.flush();
        } catch (error) {
          this.report('shutdown-store-flush', error);
        }
      }
      if (this.grants.isDirty) {
        try {
          await this.grants.flush();
        } catch (error) {
          this.report('shutdown-grants-flush', error);
        }
      }
      this.unsubscribePermissions();
      this.unsubscribeGrants();
      this.taskContent.shutdown();
      this.eventSubscriptions.close();
      for (const buffer of this.eventBuffers.values()) buffer.close();
      this.lastStatus.clear();
    })();
    return this.shutdownPromise;
  }

  private queueActiveIds(): string[] {
    const ids: string[] = [];
    for (const id of this.taskStore.list()) {
      if (id.status === 'running' || id.status === 'awaiting_permission') {
        ids.push(id.id);
      }
    }
    return ids;
  }
}

function workspaceErrorCode(code: WorkspaceError['code']): LlmErrorCode {
  switch (code) {
    case 'workspace_limit':
      return 'workspace_limit';
    case 'invalid_request':
      return 'invalid_request';
    case 'not_found':
      return 'not_found';
    case 'conflict':
      return 'conflict';
    default:
      return 'internal';
  }
}

function isToolOrGatewayCode(code: string): boolean {
  return [
    'invalid_request',
    'unauthorized',
    'conflict',
    'not_found',
    'queue_full',
    'unsupported',
    'provider_not_configured',
    'provider_config_invalid',
    'no_compatible_provider',
    'workspace_limit',
    'llm_auth_failed',
    'llm_rate_limited',
    'llm_unavailable',
    'llm_timeout',
    'llm_budget_exhausted',
    'llm_invalid_output',
    'llm_cancelled',
    'llm_tool_limit',
    'llm_permission_timeout',
    'llm_interrupted',
    'provider_protocol_error',
    'permission_denied',
    'too_large',
    'tool_unavailable',
    'tool_timeout',
    'internal',
  ].includes(code);
}

export function createLlmGateway(options: LlmGatewayOptions): LlmGateway {
  return new LlmGateway(options);
}

export { LlmGateway as Gateway };
