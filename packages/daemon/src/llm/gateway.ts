// Daemon LLM gateway: authorized task submission, durable lifecycle, model and harness tool
// loops, permission pause/resume, budgets/retry/structured output, structured errors, private
// logs and graceful shutdown. All external boundaries are injected for deterministic tests.

import { randomUUID } from 'node:crypto';
import {
  LLM_TASK_RESULT_MAX_LENGTH,
  TaskSubmitRequestSchema,
  type CatalogModel,
  type JsonValue,
  type LlmErrorCode,
  type LlmErrorEnvelope,
  type PermissionRequest,
  type PermissionResolution,
  type PermissionResponse,
  type ProviderCapabilities,
  type ProviderConfig,
  type ProviderConfigSnapshot,
  type RouteSnapshot,
  type RoutingConfig,
  type SpendingCapConfig,
  type TaskRecord,
  type TaskRequest,
  type TaskResult,
  type TaskStatus,
  type TaskSubmitRequest,
  type TaskSubmitResponse,
  type ToolCall,
  type ToolCallsSummary,
  type ToolCategory,
  type ToolDefinition,
  type ToolPolicy,
  type ToolRef,
  type ToolResult,
  type ToolSourceRef,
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
import { TaskEventBuffer, type TaskEvent } from './events.js';
import { GrantStore, requestedRequiresTools, type GrantRevocation } from './grants.js';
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
  type TaskRunContext,
  type TaskRunOutcome,
} from './task-queue.js';
import { hashTaskPayload, TASK_STORE_SCHEMA_VERSION, TaskStore } from './task-store.js';
import {
  createTaskToolkit,
  createToolErrorResult,
  matchesToolRef,
  policyPreapprovesTool,
  ToolRegistry,
  type TaskToolkit,
  type TaskToolkitEntry,
  type ToolRegistration,
  truncateToolText,
} from './tools.js';
import { WorkspaceError, WorkspaceManager, type WorkspaceHandle } from './workspace.js';
import {
  estimateMessagesTokens,
  PeriodSpendTracker,
  TaskBudgetTracker,
  type ProviderUsageReport,
} from './usage.js';
import {
  createRetryController,
  isTransientFailure,
  RetryController,
  type RetryPolicyOptions,
} from './retry.js';
import { StructuredOutputSession, validateResponseSchema } from './structured-output.js';
import { LlmProviderError, type ProviderClient, type ProviderRequest } from './providers/types.js';
import type { FetchLike, ProviderRuntimeDeps } from './providers/types.js';
import { createOpenAiCompatibleAdapter } from './providers/openai-compatible.js';
import { createAnthropicAdapter } from './providers/anthropic.js';
import { createOllamaAdapter } from './providers/ollama.js';
import { createClaudeCodeAdapter } from './providers/claude-code.js';
import { createCodexAdapter } from './providers/codex.js';
import { createOmpAdapter } from './providers/omp.js';
import { createPiAdapter } from './providers/pi.js';
import { createAcpAdapter } from './providers/acp.js';
import {
  createNodeProcessPort,
  type HarnessAdapter,
  type HarnessPermissionDecision,
  type HarnessPermissionHandlerRequest,
  type HarnessRunDeps,
  type HarnessRunTask,
  type ProcessPort,
} from './providers/harness-process.js';
import type { ProviderRegistry } from './registry.js';
import type { SecretStore } from './secrets.js';
import type { BuiltinWebTools } from './web-tools.js';
import type { McpManager } from './mcp.js';
import type { TaskMcpEndpoint } from './mcp-server.js';
import type { TaskMcpTokenRegistry } from './token-registry.js';
import type { LlmSyncProjections } from './sync-projection.js';

export const DEFAULT_GATEWAY_MAX_TOOL_CALLS = 8;
export const MAX_GATEWAY_TOOL_CALLS = 64;
export const DEFAULT_GATEWAY_TOOL_TIMEOUT_MS = 15_000;
export const DEFAULT_GATEWAY_RESULT_CAP_BYTES = 32 * 1024;
export const DEFAULT_GATEWAY_PERMISSION_TIMEOUT_MS = 60_000;
export const DEFAULT_GATEWAY_MAX_EVENT_BUFFERS = 128;

const HARNESS_PROVIDER_TYPES = new Set(['claude-code', 'codex', 'omp', 'pi', 'acp']);

export interface LlmGatewayOptions {
  clock?: () => number;
  scheduler?: TaskQueueScheduler;
  idFactory?: () => string;
  providers: ProviderRegistry;
  getRoutingConfig: () => RoutingConfig | undefined;
  grants: GrantStore;
  taskStore: TaskStore;
  permissions?: PermissionEngine;
  queue?: TaskQueue;
  workspace?: WorkspaceManager;
  tools?: ToolRegistry;
  webTools?: BuiltinWebTools;
  mcp?: McpManager;
  tokenRegistry?: TaskMcpTokenRegistry;
  mcpEndpoint?: TaskMcpEndpoint;
  mcpEndpointUrl?: string;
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
  getWebConfig?: () => import('@ophinion/protocol/llm').WebConfigSnapshot | undefined;
  logger?: SafeLogger;
  logSink?: StructuredLogSink;
  redactionSecrets?: readonly string[];
  onError?: (error: unknown, context: { operation: string; taskId?: string }) => void;
  onPermissionRequest?: (request: PermissionRequest) => void;
  onPermissionResolved?: (resolution: PermissionResolution) => void;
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
  unattended?: boolean | ((task: TaskRecord) => boolean);
}

export interface GatewayActiveState {
  readonly taskId: string;
  readonly callerId: string;
  readonly routeKey: string;
  readonly signal: AbortSignal;
  controller: AbortController;
  deadlineTimer: unknown | null;
  deadlineExceeded: boolean;
  cancelled: boolean;
  toolCalls: ToolCallsSummary;
  permissionSummary: TaskRecord['permissionSummary'];
  permissionRequested: boolean;
  permissionInterrupted: boolean;
  outputEmitted: boolean;
  toolCalled: boolean;
  usage: TaskRecord['usage'];
  workspace: WorkspaceHandle | null;
  toolkit: TaskToolkit | null;
  endpointToken: boolean;
  harnessPortCleanup: (() => void) | null;
  effectiveGrants: import('@ophinion/protocol/llm').ToolGrants;
  permissionErrorCode: LlmErrorCode | null;
}

interface ActiveMeta {
  routeKey: string;
  effectiveGrants: import('@ophinion/protocol/llm').ToolGrants;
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

function nowIso(clock: () => number): string {
  return new Date(clock()).toISOString();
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

function gatewayErrorFromEnvelope(envelope: LlmErrorEnvelope): GatewayError {
  return new GatewayError({
    code: envelope.code,
    message: envelope.message,
    retryable: envelope.retryable,
    ...(envelope.domainCode !== undefined ? { domainCode: envelope.domainCode } : {}),
    ...(envelope.details !== undefined ? { details: envelope.details } : {}),
  });
}

function messageForToolCall(
  call: ToolCall,
  result: ToolResult,
): {
  role: 'tool';
  content: string;
  toolCallId: string;
  name: string;
  isError?: boolean;
  images?: import('@ophinion/protocol/llm').TaskImage[];
} {
  const prefix = result.isError && result.errorCode !== undefined ? `[${result.errorCode}] ` : '';
  return {
    role: 'tool',
    content: `${prefix}${result.content}`,
    toolCallId: call.id,
    name: call.name,
    ...(result.isError ? { isError: true } : {}),
    ...(result.image
      ? { images: [{ mimeType: result.image.mimeType, dataBase64: result.image.dataBase64 }] }
      : {}),
  };
}

function cloneToolSummary(summary: ToolCallsSummary): ToolCallsSummary {
  return { total: summary.total, events: summary.events.map((event) => ({ ...event })) };
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  abortError: () => unknown,
  onLateError: (error: unknown) => void,
): Promise<T> {
  if (signal.aborted) {
    promise.then(undefined, onLateError);
    return Promise.reject(abortError());
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) {
          onLateError(error);
          return;
        }
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function createCancelablePort(
  base: ProcessPort,
  signal: AbortSignal,
  scheduler: TaskQueueScheduler,
  killGraceMs: number,
): { port: ProcessPort; cleanup: () => void } {
  const children = new Map<number, import('./providers/harness-process.js').HarnessChild>();
  const timers = new Map<number, unknown>();
  let cleaned = false;
  const forceKill = (
    pid: number,
    child: import('./providers/harness-process.js').HarnessChild,
  ): void => {
    try {
      base.kill(-pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // Process already exited.
      }
    }
  };
  const abortChildren = (): void => {
    for (const [pid, child] of [...children]) {
      try {
        base.kill(-pid, 'SIGTERM');
      } catch {
        try {
          child.kill('SIGTERM');
        } catch {
          // Process already exited.
        }
      }
      if (!timers.has(pid)) {
        const handle = scheduler.setTimeout(
          () => {
            timers.delete(pid);
            if (children.has(pid)) forceKill(pid, child);
          },
          Math.max(1, killGraceMs),
        );
        timers.set(pid, handle);
      }
    }
  };
  const port: ProcessPort = {
    platform: base.platform,
    spawn(command, args, options) {
      const child = base.spawn(command, args, options);
      const pid = child.pid;
      if (pid !== undefined) {
        children.set(pid, child);
        child.onExit(() => {
          children.delete(pid);
          const timer = timers.get(pid);
          if (timer !== undefined) {
            timers.delete(pid);
            scheduler.clearTimeout(timer);
          }
        });
      }
      return child;
    },
    kill(pid, signal) {
      return base.kill(pid, signal);
    },
  };
  const onAbort = (): void => abortChildren();
  if (signal.aborted) abortChildren();
  else signal.addEventListener('abort', onAbort, { once: true });
  return {
    port,
    cleanup: () => {
      if (cleaned) return;
      cleaned = true;
      signal.removeEventListener('abort', onAbort);
      for (const timer of timers.values()) scheduler.clearTimeout(timer);
      timers.clear();
      children.clear();
    },
  };
}

export class LlmGateway {
  readonly providers: ProviderRegistry;
  readonly grants: GrantStore;
  readonly taskStore: TaskStore;
  readonly permissions: PermissionEngine;
  readonly queue: TaskQueue;
  readonly clock: () => number;
  readonly scheduler: TaskQueueScheduler;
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
  private readonly lastStatus = new Map<string, TaskStatus>();
  private readonly active = new Map<string, GatewayActiveState>();
  private readonly activeMeta = new Map<string, ActiveMeta>();
  private readonly activeRunPromises = new Set<Promise<unknown>>();
  private readonly permissionChains = new Map<string, Promise<void>>();
  private readonly awaitingMarks = new Map<string, Promise<void>>();
  private periodTracker: PeriodSpendTracker | undefined;
  private periodInitialized = false;
  private periodCapUsd: number | undefined;
  private readonly unsubscribePermissions: () => void;
  private readonly unsubscribeGrants: () => void;
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | null = null;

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
        save: (record) => this.taskStore.save(record),
        clearPermissionsForTask: async (taskId) => {
          await this.taskStore.clearPermissionsForTask(taskId);
        },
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
        reporter: (error, context) => this.report(context.operation, error, context.taskId),
      });
    }
  }

  private addSecret(secret: string | undefined | null): void {
    if (typeof secret === 'string' && secret.length > 0) this.knownSecrets.add(secret);
  }

  private secretList(): string[] {
    return [...this.knownSecrets, ...(this.options.redactionSecrets ?? [])];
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
    return {
      debug: (event, fields) =>
        createSafeLogger({
          sink,
          secrets: getSecrets(),
          onError: (e) => this.report('logger', e),
        }).debug(event, fields),
      info: (event, fields) =>
        createSafeLogger({
          sink,
          secrets: getSecrets(),
          onError: (e) => this.report('logger', e),
        }).info(event, fields),
      warn: (event, fields) =>
        createSafeLogger({
          sink,
          secrets: getSecrets(),
          onError: (e) => this.report('logger', e),
        }).warn(event, fields),
      error: (event, error, fields) =>
        createSafeLogger({
          sink,
          secrets: getSecrets(),
          onError: (e) => this.report('logger', e),
        }).error(event, error, fields),
    };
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
      }
    }
    return buffer;
  }

  private emitEvent(taskId: string, event: TaskEvent): void {
    this.ensureEventBuffer(taskId).push(event);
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
    return this.ensureEventBuffer(taskId).subscribe(listener);
  }

  private handleQueueStateChange(record: TaskRecord): void {
    const previous = this.lastStatus.get(record.id);
    if (previous !== record.status) {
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
        this.emitEvent(record.id, {
          kind: 'finished',
          taskId: record.id,
          status: record.status,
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
          attempts: record.attempts,
          durationMs: record.finishedAt
            ? Math.max(0, Date.parse(record.finishedAt) - Date.parse(record.createdAt))
            : 0,
          usage: record.usage,
          toolCalls: record.toolCalls.total,
          permissions: record.permissionSummary,
          ...(record.error ? { errorCode: record.error.code } : {}),
        });
      } else if (record.status === 'running' || record.status === 'awaiting_permission') {
        this.logger.debug('llm.task.status', {
          taskId: record.id,
          status: record.status,
          attempts: record.attempts,
        });
      }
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

  // eslint-disable-next-line sonarjs/cognitive-complexity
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
      const state = this.active.get(request.taskId);
      if (state) {
        state.permissionRequested = true;
        state.permissionSummary.requested += 1;
      }
      this.emitEvent(request.taskId, {
        kind: 'permission_requested',
        taskId: request.taskId,
        requestId: request.id,
        source: request.source,
        ...(request.category !== undefined ? { category: request.category } : {}),
        at: request.createdAt,
      });
      const work = this.enqueuePermissionChain(request.taskId, async () => {
        try {
          if (this.taskStore.isLoaded) await this.taskStore.putPermission(request);
        } catch (error) {
          this.report('put-permission', error, request.taskId);
        }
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
    const state = this.active.get(request.taskId);
    if (state) {
      if (decision.decision === 'allow') state.permissionSummary.allowed += 1;
      else if (decision.reason === 'permission_timeout' || decision.reason === 'deadline') {
        state.permissionSummary.timedOut += 1;
      } else {
        state.permissionSummary.denied += 1;
      }
      if (
        decision.decision === 'deny' &&
        (decision.reason === 'permission_timeout' ||
          decision.reason === 'deadline' ||
          decision.reason === 'cancelled')
      ) {
        state.permissionInterrupted = true;
      }
    }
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
    this.enqueuePermissionChain(request.taskId, async () => {
      const mark = this.awaitingMarks.get(request.id);
      if (mark) await mark.catch(() => undefined);
      try {
        if (this.taskStore.isLoaded) await this.taskStore.resolvePermission(resolution);
      } catch (error) {
        this.report('resolve-permission', error, request.taskId);
      }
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
      try {
        await this.queue.resolvePermission(request.taskId);
      } catch (error) {
        this.report('resolve-awaiting-permission', error, request.taskId);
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
  private validateSubmitRequest(callerId: string, request: TaskSubmitRequest): void {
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
    const resolution = resolveTaskRoute(
      request,
      {
        callerGrants: this.grants.getCallerGrants(callerId),
        routeGrants: this.grants.getRouteGrants(routeKey),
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
    const taskGrants = this.grants.getTaskGrants(taskId);
    const hasTaskCap = Object.keys(taskGrants).length > 0;
    const effectiveGrants = hasTaskCap
      ? (await import('./grants.js')).intersectToolGrants(resolution.grants, taskGrants)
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
      this.periodInitialized = false;
    } else if (this.periodCapUsd !== cap.capUsd) {
      this.periodTracker.setCap(cap.capUsd, this.clock());
      this.periodCapUsd = cap.capUsd;
    }
    return this.periodTracker;
  }

  private checkSpendingCap(pendingUsage?: TaskRecord['usage']): void {
    const tracker = this.ensurePeriodTracker();
    if (!tracker) return;
    const now = this.clock();
    if (!this.periodInitialized && this.taskStore.isLoaded) {
      tracker.rebuildFromTasks(this.taskStore.list(), now);
      this.periodInitialized = true;
    }
    const error = tracker.checkCanStart(now);
    if (error) throw gatewayErrorFromEnvelope(error);
    if (
      pendingUsage &&
      pendingUsage.costKnown &&
      pendingUsage.costUsd !== null &&
      pendingUsage.costUsd > 0
    ) {
      const snapshot = tracker.snapshot(now);
      if (snapshot.knownSpendUsd + pendingUsage.costUsd >= snapshot.capUsd) {
        throw new GatewayError({
          code: 'llm_budget_exhausted',
          message: 'Daily spending cap reached',
          details: {
            capUsd: snapshot.capUsd,
            knownSpendUsd: snapshot.knownSpendUsd + pendingUsage.costUsd,
          },
        });
      }
    }
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity
  private async submitInternal(
    callerId: string,
    request: TaskSubmitRequest,
    existingIdempotencyKey?: string,
  ): Promise<TaskSubmitResponse> {
    if (this.shuttingDown) {
      throw new GatewayError({ code: 'llm_cancelled', message: 'The gateway is shutting down' });
    }
    this.validateSubmitRequest(callerId, request);
    if (!this.grants.hasCallerGrant(callerId, 'llm.generate')) {
      throw new GatewayError({
        code: 'unauthorized',
        message: 'Caller is not granted llm.generate',
      });
    }
    const toolsUsed =
      requestedRequiresTools(request.tools) || policyRequestsTools(request.toolPolicy);
    if (toolsUsed && !this.grants.hasCallerGrant(callerId, 'llm.tools')) {
      throw new GatewayError({ code: 'unauthorized', message: 'Caller is not granted llm.tools' });
    }
    if (!this.taskStore.isLoaded) {
      throw new GatewayError({
        code: 'internal',
        message: 'Task store is not loaded',
      });
    }
    const idempotencyKey = existingIdempotencyKey ?? request.idempotencyKey;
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
    this.checkSpendingCap();

    const taskId = this.idFactory();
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
      callerId,
      routeKey,
      requested: request.tools,
      usesTools: toolsUsed,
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
      ...(request.responseSchema !== undefined ? { responseSchema: request.responseSchema } : {}),
      ...(request.requiredCapabilities !== undefined
        ? { requiredCapabilities: request.requiredCapabilities }
        : {}),
      ...(request.tools !== undefined ? { tools: request.tools } : {}),
      ...(request.toolPolicy !== undefined ? { toolPolicy: request.toolPolicy } : {}),
      ...(request.workspace !== undefined ? { workspace: request.workspace } : {}),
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
      routeSnapshot: resolved.snapshot,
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
      schemaVersion: TASK_STORE_SCHEMA_VERSION,
    };
    this.activeMeta.set(taskId, {
      routeKey: resolved.routeKey,
      effectiveGrants: resolved.grants,
    });
    try {
      await this.taskStore.save(record);
    } catch (error) {
      this.grants.unbindTask(taskId);
      this.activeMeta.delete(taskId);
      throw gatewayErrorFromEnvelope(this.envelopeFor(error));
    }
    this.lastStatus.set(taskId, 'queued');
    this.emitEvent(taskId, {
      kind: 'status',
      taskId,
      status: 'queued',
      at: now,
    });
    const enqueued = this.queue.enqueue(taskId);
    if (!enqueued.ok) {
      const error =
        enqueued.error ??
        createLlmErrorEnvelope({
          code: 'queue_full',
          message: 'Task queue is full',
          retryable: true,
        });
      const failed: TaskRecord = {
        ...record,
        status: 'failed',
        finishedAt: nowIso(this.clock),
        error,
      };
      await this.taskStore
        .save(failed)
        .catch((saveError) => this.report('submit-failure-save', saveError, taskId));
      this.grants.unbindTask(taskId);
      this.activeMeta.delete(taskId);
      throw gatewayErrorFromEnvelope(error);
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

  submitTask(callerId: string, request: TaskSubmitRequest): Promise<TaskSubmitResponse> {
    return this.submitInternal(callerId, request);
  }

  submit(callerId: string, request: TaskSubmitRequest): Promise<TaskSubmitResponse> {
    return this.submitInternal(callerId, request);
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
    const active = this.active.get(taskId);
    if (active) {
      active.cancelled = true;
      active.controller.abort();
    }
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
    if (this.periodTracker) {
      this.periodTracker.rebuildFromTasks(this.taskStore.list(), this.clock());
      this.periodInitialized = true;
    }
    return this.queue.recover(this.taskStore.list());
  }

  private async attachWorkspace(
    record: TaskRecord,
    context: TaskRunContext,
    state: GatewayActiveState,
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
    state.workspace = handle;
    await context.update({ workspaceId: handle.workspaceId });
    return handle;
  }

  private async ensureWorkspaceQuota(state: GatewayActiveState): Promise<void> {
    if (!state.workspace || !this.options.workspace) return;
    const quota = await this.options.workspace.checkQuota(state.taskId);
    if (!quota.ok) {
      throw new GatewayError({ code: quota.code, message: quota.message });
    }
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity
  private async buildToolkit(
    record: TaskRecord,
    state: GatewayActiveState,
    providerConfig: ProviderConfig,
    capabilities: ProviderCapabilities,
    signal: AbortSignal,
  ): Promise<TaskToolkit | null> {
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
    if (mcp && record.routeSnapshot.toolPolicy && state) {
      const grantServers = Object.keys(state.effectiveGrants.mcpServers ?? {});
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
      workspaceId: state.workspace?.workspaceId ?? record.workspaceId ?? null,
      signal,
      callerGrants: this.grants.getCallerGrants(record.callerId),
      grants: state.effectiveGrants,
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

  private auditToolCall(
    state: GatewayActiveState,
    summary: import('@ophinion/protocol/llm').ToolCallSummary,
    startedAt?: string,
  ): void {
    state.toolCalls.total += 1;
    if (state.toolCalls.events.length < 64) state.toolCalls.events.push({ ...summary });
    this.emitEvent(state.taskId, {
      kind: 'tool_call_started',
      taskId: state.taskId,
      callId: summary.callId ?? `call-${state.toolCalls.total}`,
      name: summary.name,
      source: summary.source.kind,
      category: summary.category,
      at: startedAt ?? nowIso(this.clock),
    });
    this.emitEvent(state.taskId, {
      kind: 'tool_call_finished',
      taskId: state.taskId,
      callId: summary.callId ?? `call-${state.toolCalls.total}`,
      name: summary.name,
      source: summary.source.kind,
      category: summary.category,
      durationMs: summary.durationMs,
      status: summary.status,
      at: nowIso(this.clock),
    });
    this.logger.info('llm.tool.call', {
      taskId: state.taskId,
      callId: summary.callId,
      name: summary.name,
      source: summary.source.kind,
      category: summary.category,
      durationMs: summary.durationMs,
      status: summary.status,
    });
  }

  private async authorizeToolPermission(
    record: TaskRecord,
    state: GatewayActiveState,
    entry: TaskToolkitEntry,
    call: ToolCall,
    policy: ToolPolicy,
    tracker: TaskBudgetTracker,
  ): Promise<PermissionDecision> {
    if (policyPreapprovesTool(policy, entry.tool, entry.wireName)) {
      return { decision: 'allow', scope: 'once', via: 'preapproved' };
    }
    const ref: ToolRef =
      entry.tool.source.kind === 'mcp'
        ? { kind: 'mcp', server: entry.tool.source.serverId, tool: entry.tool.name }
        : { kind: 'tool', name: entry.tool.name };
    const started = this.clock();
    const unattended =
      typeof this.options.unattended === 'function'
        ? this.options.unattended(record)
        : this.options.unattended === true;
    const decision = await this.permissions.authorize({
      taskId: record.id,
      callerId: record.callerId,
      routeKey: this.activeMeta.get(record.id)?.routeKey,
      source: entry.tool.source,
      tool: ref,
      wireName: entry.wireName,
      category: entry.tool.category,
      arguments: call.arguments,
      policy,
      deadlineAtMs: tracker.deadlineMs,
      unattended,
      signal: state.signal,
    });
    if (state.permissionRequested) {
      const waitError = tracker.recordPermissionWait(Math.max(0, this.clock() - started));
      if (waitError && decision.decision === 'allow') throw gatewayErrorFromEnvelope(waitError);
    }
    return decision;
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity
  private async executeModelToolCall(
    record: TaskRecord,
    state: GatewayActiveState,
    toolkit: TaskToolkit,
    call: ToolCall,
    policy: ToolPolicy,
    tracker: TaskBudgetTracker,
  ): Promise<ToolResult> {
    const startMs = this.clock();
    const startedAt = nowIso(this.clock);
    const entry = toolkit.entryFor(call.name);
    const source: ToolSourceRef = entry?.tool.source ?? { kind: 'core' };
    const category: ToolCategory = entry?.tool.category ?? 'other';
    const finish = (
      result: ToolResult,
      status: import('@ophinion/protocol/llm').ToolCallSummary['status'],
    ): ToolResult => {
      this.auditToolCall(
        state,
        {
          callId: call.id,
          name: call.name,
          source,
          category,
          durationMs: Math.max(0, this.clock() - startMs),
          status,
        },
        startedAt,
      );
      return result;
    };
    if (state.signal.aborted) {
      const error = state.deadlineExceeded ? 'llm_timeout' : 'llm_cancelled';
      throw new GatewayError({
        code: error,
        message: state.deadlineExceeded
          ? 'Task wall-clock deadline exceeded'
          : 'Task was cancelled',
      });
    }
    if (!entry) {
      const resolved = await toolkit.execute(call, { signal: state.signal });
      return finish(resolved, toolResultStatus(resolved));
    }
    const validation = entry.tool.validateArguments(call.arguments);
    if (!validation.valid) {
      return finish(
        createToolErrorResult(
          call.id,
          'invalid_request',
          this.redact(validation.message ?? 'Invalid tool arguments'),
        ),
        'failed',
      );
    }
    const decision = await this.authorizeToolPermission(
      record,
      state,
      entry,
      call,
      policy,
      tracker,
    );
    if (decision.decision === 'deny') {
      if (
        decision.reason === 'permission_timeout' ||
        decision.reason === 'deadline' ||
        decision.reason === 'cancelled'
      ) {
        const code = permissionTimeoutErrorCode(decision.reason);
        throw new GatewayError({ code, message: decision.message });
      }
      return finish(
        createToolErrorResult(
          call.id,
          'permission_denied',
          this.redact(decision.message || 'Permission denied'),
        ),
        'denied',
      );
    }
    if (state.signal.aborted) {
      throw new GatewayError({
        code: state.deadlineExceeded ? 'llm_timeout' : 'llm_cancelled',
        message: state.deadlineExceeded
          ? 'Task wall-clock deadline exceeded'
          : 'Task was cancelled',
      });
    }
    const result = await toolkit.execute(call, {
      signal: state.signal,
      timeoutMs: Math.max(1, Math.min(this.toolTimeoutMs, tracker.remainingWallMs())),
    });
    const bounded =
      result.content.length > this.resultCapBytes
        ? {
            ...result,
            content: truncateToolText(result.content, this.resultCapBytes).content,
            truncated: true,
          }
        : result;
    return finish(bounded, toolResultStatus(bounded));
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

  private getPricing(
    model: CatalogModel | undefined,
  ): import('@ophinion/protocol/llm').ModelPricing | null {
    return model?.pricing ?? null;
  }

  private recordProviderUsage(
    tracker: TaskBudgetTracker,
    usage: import('@ophinion/protocol/llm').TaskUsage | null | undefined,
    state: GatewayActiveState,
    pricing: import('@ophinion/protocol/llm').ModelPricing | null,
  ): TaskBudgetTracker {
    if (!usage) {
      state.usage = tracker.totals();
      return tracker;
    }
    const report: ProviderUsageReport = {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
      reportedCostUsd: usage.costKnown ? usage.costUsd : null,
    };
    const update = tracker.recordAttemptUsage(report, { pricing });
    state.usage = update.totals;
    if (update.error) throw gatewayErrorFromEnvelope(update.error);
    return tracker;
  }

  private estimateInputBudget(
    tracker: TaskBudgetTracker,
    messages: readonly import('./providers/types.js').CanonicalMessage[],
  ): void {
    const estimate = estimateMessagesTokens(messages);
    const error = tracker.checkInputTokens(estimate);
    if (error) throw gatewayErrorFromEnvelope(error);
  }

  private appendStructuredInstruction(
    messages: import('./providers/types.js').CanonicalMessage[],
    schema: import('@ophinion/protocol/llm').JsonSchema,
    capabilities: ProviderCapabilities,
  ): void {
    if (capabilities.structuredOutput) return;
    messages.push({
      role: 'system',
      content: `Respond with a single JSON value matching this JSON Schema and no surrounding text: ${JSON.stringify(schema).slice(0, 16_384)}`,
    });
  }

  private async validateStructuredResult(
    record: TaskRecord,
    tracker: TaskBudgetTracker,
    initial: string | JsonValue,
    generateRepair: (prompt: string) => Promise<string | JsonValue>,
  ): Promise<JsonValue> {
    const schema = record.request.responseSchema;
    if (!schema) throw new Error('Response schema is not configured');
    const session = new StructuredOutputSession({
      schema,
      budget: { checkDeadline: () => tracker.checkDeadline() },
      deadlineMs: tracker.deadlineMs,
      clock: this.clock,
      canRepair: () => !tracker.checkDeadline() && tracker.remainingWallMs() > 0,
    });
    const result = await session.produce(initial, async (input) => {
      const output = await generateRepair(input.prompt);
      return output;
    });
    if (!result.ok) throw gatewayErrorFromEnvelope(this.envelopeFor(result.error));
    return result.value;
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity
  private async runModelAttempt(
    record: TaskRecord,
    state: GatewayActiveState,
    toolkit: TaskToolkit | null,
    config: ProviderConfig,
    model: CatalogModel,
    capabilities: ProviderCapabilities,
    policy: ToolPolicy,
    signal: AbortSignal,
  ): Promise<{ result: TaskResult; usage: TaskRecord['usage'] }> {
    const tracker = new TaskBudgetTracker({
      budget: record.budget,
      deadlineAt: record.deadlineAt,
      acceptedAtMs: Date.parse(record.createdAt),
      clock: this.clock,
      pricing: this.getPricing(model),
      ...(state.usage !== null ? { initialUsage: state.usage } : {}),
    });
    const pricing = this.getPricing(model);
    const client = this.createProviderClient(config);
    const messages: import('./providers/types.js').CanonicalMessage[] = record.request.messages.map(
      (message) => ({ ...message }),
    );
    const schema = record.request.responseSchema;
    if (schema) this.appendStructuredInstruction(messages, schema, capabilities);
    const definitions: ToolDefinition[] =
      toolkit && capabilities.toolCalling ? toolkit.definitions() : [];
    const responseSchema = schema && capabilities.structuredOutput ? schema : undefined;
    let outputText = '';
    let lastResponse: import('./providers/types.js').ProviderResponse | null = null;
    const maxTurns = this.maxToolCalls + 1;
    for (let turn = 0; turn < maxTurns; turn += 1) {
      if (signal.aborted) {
        throw new GatewayError({
          code: state.deadlineExceeded ? 'llm_timeout' : 'llm_cancelled',
          message: state.deadlineExceeded
            ? 'Task wall-clock deadline exceeded'
            : 'Task was cancelled',
        });
      }
      const deadlineError = tracker.checkDeadline();
      if (deadlineError) throw gatewayErrorFromEnvelope(deadlineError);
      this.estimateInputBudget(tracker, messages);
      const remainingOutput = tracker.remainingOutputTokens;
      const maxOutputTokens =
        remainingOutput !== null
          ? Math.max(1, Math.min(remainingOutput, model.maxOutputTokens ?? remainingOutput))
          : model.maxOutputTokens;
      const request: ProviderRequest = {
        model: model.id,
        messages,
        ...(responseSchema !== undefined ? { responseSchema } : {}),
        ...(definitions.length > 0 ? { tools: definitions } : {}),
        ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      };
      const response = await raceWithAbort(
        client.generate(request, { signal }),
        signal,
        () =>
          new GatewayError({
            code: state.deadlineExceeded ? 'llm_timeout' : 'llm_cancelled',
            message: state.deadlineExceeded
              ? 'Task wall-clock deadline exceeded'
              : 'Task was cancelled',
          }),
        (error) => this.report('provider-late-error', error, record.id),
      );
      lastResponse = response;
      this.recordProviderUsage(tracker, response.usage, state, pricing);
      if (response.text.length > 0) {
        outputText = response.text;
        state.outputEmitted = true;
      }
      if (response.toolCalls.length === 0) break;
      state.outputEmitted = true;
      messages.push({
        role: 'assistant',
        content: response.text,
        toolCalls: response.toolCalls,
      });
      for (const call of response.toolCalls) {
        if (state.toolCalls.total >= this.maxToolCalls) {
          throw new GatewayError({
            code: 'llm_tool_limit',
            message: `Tool call limit of ${this.maxToolCalls} reached`,
            details: { limit: this.maxToolCalls },
          });
        }
        const toolResult = await this.executeModelToolCall(
          record,
          state,
          toolkit as TaskToolkit,
          call,
          policy,
          tracker,
        );
        state.toolCalled = true;
        messages.push(messageForToolCall(call, toolResult));
        await this.ensureWorkspaceQuota(state);
      }
    }
    if (!lastResponse) {
      throw new GatewayError({
        code: 'provider_protocol_error',
        message: 'Provider returned no response',
      });
    }
    let structured: JsonValue | undefined;
    if (schema) {
      const initial = lastResponse.structured !== undefined ? lastResponse.structured : outputText;
      structured = await this.validateStructuredResult(record, tracker, initial, async (prompt) => {
        if (signal.aborted) {
          throw new GatewayError({
            code: state.deadlineExceeded ? 'llm_timeout' : 'llm_cancelled',
            message: state.deadlineExceeded
              ? 'Task wall-clock deadline exceeded'
              : 'Task was cancelled',
          });
        }
        this.estimateInputBudget(tracker, [{ role: 'user', content: prompt }]);
        const repairMessages = [...messages, { role: 'user' as const, content: prompt }];
        const repairRequest: ProviderRequest = {
          model: model.id,
          messages: repairMessages,
          ...(responseSchema !== undefined ? { responseSchema } : {}),
          ...(maxOutputTokensForRepair(tracker, model) !== undefined
            ? { maxOutputTokens: maxOutputTokensForRepair(tracker, model) }
            : {}),
        };
        const repaired = await raceWithAbort(
          client.generate(repairRequest, { signal }),
          signal,
          () =>
            new GatewayError({
              code: state.deadlineExceeded ? 'llm_timeout' : 'llm_cancelled',
              message: state.deadlineExceeded
                ? 'Task wall-clock deadline exceeded'
                : 'Task was cancelled',
            }),
          (error) => this.report('provider-repair-late-error', error, record.id),
        );
        this.recordProviderUsage(tracker, repaired.usage, state, pricing);
        return repaired.structured !== undefined ? repaired.structured : repaired.text;
      });
    }
    const text = finalResultText(outputText, structured);
    const result: TaskResult = {
      text,
      ...(structured !== undefined ? { structured } : {}),
      usage: tracker.totals(),
    };
    return { result, usage: result.usage };
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity
  private async runHarnessAttempt(
    record: TaskRecord,
    state: GatewayActiveState,
    toolkit: TaskToolkit | null,
    config: ProviderConfig,
    model: CatalogModel,
    capabilities: ProviderCapabilities,
    policy: ToolPolicy,
    signal: AbortSignal,
  ): Promise<{ result: TaskResult; usage: TaskRecord['usage'] }> {
    const adapter = this.resolveHarnessAdapter(config);
    if (!adapter) {
      throw new GatewayError({
        code: 'provider_config_invalid',
        message: `No harness adapter for provider type ${config.type}`,
      });
    }
    const tracker = new TaskBudgetTracker({
      budget: record.budget,
      deadlineAt: record.deadlineAt,
      acceptedAtMs: Date.parse(record.createdAt),
      clock: this.clock,
      pricing: this.getPricing(model),
      ...(state.usage !== null ? { initialUsage: state.usage } : {}),
    });
    const pricing = this.getPricing(model);
    let endpoint: { url: string; token: string; serverName: string } | undefined;
    if (
      toolkit &&
      toolkit.size > 0 &&
      capabilities.coreMcpTools &&
      this.options.tokenRegistry &&
      this.options.mcpEndpoint
    ) {
      const endpointUrl = this.options.mcpEndpointUrl ?? 'http://127.0.0.1/internal/mcp';
      const registered = this.options.mcpEndpoint.registerTask({
        taskId: record.id,
        toolkit,
        signal,
        deadlineAt: tracker.deadlineMs,
        requestPermission: async (request, context) => {
          const ref: ToolRef =
            request.source.kind === 'mcp' && request.source.serverId !== undefined
              ? {
                  kind: 'mcp',
                  server: request.source.serverId,
                  tool: request.tool.name,
                }
              : { kind: 'tool', name: request.tool.name };
          const decision = await this.permissions.authorize({
            taskId: record.id,
            callerId: record.callerId,
            routeKey: this.activeMeta.get(record.id)?.routeKey,
            source: request.source,
            tool: ref,
            wireName: request.wireName,
            category: request.category,
            arguments: request.arguments,
            policy,
            deadlineAtMs: tracker.deadlineMs,
            unattended:
              typeof this.options.unattended === 'function'
                ? this.options.unattended(record)
                : this.options.unattended === true,
            signal: context.signal,
          });
          if (decision.decision === 'allow') return { allow: true };
          if (
            decision.reason === 'permission_timeout' ||
            decision.reason === 'deadline' ||
            decision.reason === 'cancelled'
          ) {
            state.permissionInterrupted = true;
            state.permissionErrorCode = permissionTimeoutErrorCode(decision.reason);
          }
          return {
            allow: false,
            message: this.redact(decision.message || 'Permission denied'),
            errorCode: 'permission_denied',
          };
        },
      });
      state.endpointToken = true;
      endpoint = { url: endpointUrl, token: registered.token, serverName: 'ophinion' };
    }
    const harnessWorkspacePath = state.workspace?.path;
    if (!harnessWorkspacePath) {
      throw new GatewayError({
        code: 'workspace_limit',
        message: 'Harness task has no provisioned workspace',
      });
    }
    const harnessController = new AbortController();
    let capExceeded = false;
    let workspaceLimitError: GatewayError | null = null;
    let harnessStarts = state.toolCalls.total;
    const abortHarnessFromParent = (): void => {
      if (!harnessController.signal.aborted) harnessController.abort(signal.reason);
    };
    if (signal.aborted) abortHarnessFromParent();
    else signal.addEventListener('abort', abortHarnessFromParent, { once: true });
    const onCanonicalEvent = (
      event: import('./providers/harness-process.js').HarnessCanonicalEvent,
    ): void => {
      if (event.type === 'tool_call_finished' && state.workspace && this.options.workspace) {
        void this.options.workspace
          .checkQuota(record.id)
          .then((quota) => {
            if (quota.ok || harnessController.signal.aborted) return;
            workspaceLimitError = new GatewayError({ code: quota.code, message: quota.message });
            harnessController.abort(workspaceLimitError);
          })
          .catch((error) => this.report('harness-workspace-quota', error, record.id));
        return;
      }
      if (event.type !== 'tool_call_started') return;
      harnessStarts += 1;
      if (harnessStarts > this.maxToolCalls && !capExceeded) {
        capExceeded = true;
        harnessController.abort(
          new GatewayError({
            code: 'llm_tool_limit',
            message: `Tool call limit of ${this.maxToolCalls} reached`,
            details: { limit: this.maxToolCalls },
          }),
        );
      }
    };
    const basePort = this.options.harnessRunDeps?.port ?? createNodeProcessPort();
    const killGraceMs =
      this.options.harnessRunDeps?.killGraceMs ??
      (typeof config.settings.killGraceMs === 'number' ? config.settings.killGraceMs : 1000);
    const cancelPort = createCancelablePort(
      basePort,
      harnessController.signal,
      this.scheduler,
      killGraceMs,
    );
    state.harnessPortCleanup = cancelPort.cleanup;
    const tier =
      record.routeSnapshot.toolPolicy.harnessTier ??
      record.request.tools?.harnessTier ??
      'no_tools';
    const harnessTask: HarnessRunTask = {
      prompt: record.request.messages
        .map((message) => `${message.role}: ${message.content}`)
        .join('\n\n'),
      cwd: harnessWorkspacePath,
      tier,
      network: state.effectiveGrants.network === true,
      preapproved: this.nativePreapprovals(toolkit, record.routeSnapshot.toolPolicy),
      ...(endpoint !== undefined ? { mcpEndpoint: endpoint } : {}),
      model: record.routeSnapshot.model,
      ...(record.request.responseSchema !== undefined
        ? { responseSchema: record.request.responseSchema }
        : {}),
      timeoutMs: Math.max(1, tracker.remainingWallMs()),
      signal: harnessController.signal,
    };
    const permissionHandler = async (
      request: HarnessPermissionHandlerRequest,
    ): Promise<HarnessPermissionDecision> => {
      let parsedArguments: unknown;
      if (request.argumentsPreview !== undefined) {
        try {
          parsedArguments = JSON.parse(request.argumentsPreview) as unknown;
        } catch {
          parsedArguments = undefined;
        }
      }
      const started = this.clock();
      const decision = await this.permissions.authorize({
        taskId: record.id,
        callerId: record.callerId,
        routeKey: this.activeMeta.get(record.id)?.routeKey,
        source: { kind: request.source } as ToolSourceRef,
        tool: request.tool,
        wireName: request.wireName,
        category: request.category,
        arguments: parsedArguments,
        policy,
        deadlineAtMs: tracker.deadlineMs,
        unattended:
          typeof this.options.unattended === 'function'
            ? this.options.unattended(record)
            : this.options.unattended === true,
        signal: harnessController.signal,
      });
      if (state.permissionRequested) {
        tracker.recordPermissionWait(Math.max(0, this.clock() - started));
      }
      if (decision.decision === 'allow') return { decision: 'allow' };
      if (
        decision.reason === 'permission_timeout' ||
        decision.reason === 'deadline' ||
        decision.reason === 'cancelled'
      ) {
        state.permissionInterrupted = true;
        state.permissionErrorCode = permissionTimeoutErrorCode(decision.reason);
      }
      return { decision: 'deny', message: this.redact(decision.message || 'Permission denied') };
    };
    const runDeps: HarnessRunDeps = {
      ...this.options.harnessRunDeps,
      port: cancelPort.port,
      permissionHandler,
      onCanonicalEvent,
      ...(this.options.harnessRunDeps?.reporter !== undefined
        ? { reporter: this.options.harnessRunDeps.reporter }
        : {}),
    };
    let outcome;
    try {
      outcome = await raceWithAbort(
        adapter.run(harnessTask, runDeps),
        harnessController.signal,
        () =>
          capExceeded
            ? new GatewayError({
                code: 'llm_tool_limit',
                message: `Tool call limit of ${this.maxToolCalls} reached`,
                details: { limit: this.maxToolCalls },
              })
            : (workspaceLimitError ??
              new GatewayError({
                code: state.deadlineExceeded ? 'llm_timeout' : 'llm_cancelled',
                message: state.deadlineExceeded
                  ? 'Task wall-clock deadline exceeded'
                  : 'Task was cancelled',
              })),
        (error) => this.report('harness-late-error', error, record.id),
      );
    } finally {
      signal.removeEventListener('abort', abortHarnessFromParent);
      cancelPort.cleanup();
      state.harnessPortCleanup = null;
    }
    let eventToolCalls = 0;
    for (const event of outcome.events) {
      if (event.type === 'tool_call_started') {
        eventToolCalls += 1;
      } else if (event.type === 'tool_call_finished') {
        this.auditToolCall(state, {
          callId: event.callId,
          name: event.name,
          source: event.source,
          category: event.category,
          durationMs: event.durationMs,
          status: event.status,
        });
      }
    }
    const totalToolCalls = Math.max(outcome.toolCallCount, eventToolCalls);
    if (totalToolCalls > state.toolCalls.total) {
      state.toolCalls.total = totalToolCalls;
      this.logger.info('llm.harness.tool_summary', {
        taskId: record.id,
        total: totalToolCalls,
      });
    }
    if (totalToolCalls > this.maxToolCalls) {
      throw new GatewayError({
        code: 'llm_tool_limit',
        message: `Tool call limit of ${this.maxToolCalls} reached`,
        details: { limit: this.maxToolCalls },
      });
    }
    this.recordProviderUsage(tracker, outcome.usage, state, pricing);
    if (state.permissionErrorCode !== null) {
      throw new GatewayError({
        code: state.permissionErrorCode,
        message: permissionErrorMessage(state.permissionErrorCode),
      });
    }
    if (outcome.cancelled || signal.aborted) {
      throw new GatewayError({
        code: state.deadlineExceeded ? 'llm_timeout' : 'llm_cancelled',
        message: state.deadlineExceeded
          ? 'Task wall-clock deadline exceeded'
          : 'Task was cancelled',
      });
    }
    if (outcome.timedOut) {
      throw new GatewayError({ code: 'llm_timeout', message: 'Harness timed out' });
    }
    if (!outcome.ok || outcome.final === null) {
      const error = outcome.error
        ? gatewayErrorFromEnvelope(outcome.error)
        : new GatewayError({ code: 'internal', message: 'Harness produced no result' });
      throw error;
    }
    if (outcome.final.text.length > 0) state.outputEmitted = true;
    if (state.toolCalls.total > 0) state.toolCalled = true;
    await this.ensureWorkspaceQuota(state);
    let structured: JsonValue | undefined;
    if (record.request.responseSchema) {
      const initial = outcome.final.structured ?? outcome.final.text;
      structured = await this.validateStructuredResult(record, tracker, initial, async (prompt) => {
        if (signal.aborted) {
          throw new GatewayError({
            code: state.deadlineExceeded ? 'llm_timeout' : 'llm_cancelled',
            message: state.deadlineExceeded
              ? 'Task wall-clock deadline exceeded'
              : 'Task was cancelled',
          });
        }
        const repairTask: HarnessRunTask = {
          ...harnessTask,
          prompt,
          tier: 'no_tools',
          network: false,
          preapproved: [],
          mcpEndpoint: undefined,
          timeoutMs: Math.max(1, tracker.remainingWallMs()),
        };
        const repaired = await raceWithAbort(
          adapter.run(repairTask, {
            ...runDeps,
            port: createCancelablePort(basePort, signal, this.scheduler, killGraceMs).port,
          }),
          signal,
          () =>
            new GatewayError({
              code: state.deadlineExceeded ? 'llm_timeout' : 'llm_cancelled',
              message: state.deadlineExceeded
                ? 'Task wall-clock deadline exceeded'
                : 'Task was cancelled',
            }),
          (error) => this.report('harness-repair-late-error', error, record.id),
        );
        this.recordProviderUsage(tracker, repaired.usage, state, pricing);
        return repaired.final?.structured !== undefined
          ? repaired.final.structured
          : (repaired.final?.text ?? '');
      });
    }
    const text = finalResultText(outcome.final.text, structured);
    const result: TaskResult = {
      text,
      ...(structured !== undefined ? { structured } : {}),
      usage: tracker.totals(),
    };
    return { result, usage: result.usage };
  }

  private async attemptWithProvider(
    record: TaskRecord,
    state: GatewayActiveState,
    config: ProviderConfig,
    model: CatalogModel,
    capabilities: ProviderCapabilities,
    policy: ToolPolicy,
    toolkit: TaskToolkit | null,
    signal: AbortSignal,
  ): Promise<{ result: TaskResult; usage: TaskRecord['usage'] }> {
    const adapter = this.resolveHarnessAdapter(config);
    if (adapter) {
      return this.runHarnessAttempt(
        record,
        state,
        toolkit,
        config,
        model,
        capabilities,
        policy,
        signal,
      );
    }
    return this.runModelAttempt(
      record,
      state,
      toolkit,
      config,
      model,
      capabilities,
      policy,
      signal,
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

  private nativePreapprovals(toolkit: TaskToolkit | null, policy: ToolPolicy): ToolRef[] {
    if (!toolkit) return policy.preapproved;
    const entries = toolkit.entries();
    return policy.preapproved.map((ref) => {
      const entry = entries.find((candidate) =>
        matchesToolRef(ref, candidate.tool, candidate.wireName),
      );
      return entry ? { kind: 'tool' as const, name: entry.wireName } : ref;
    });
  }

  private async runTask(record: TaskRecord, context: TaskRunContext): Promise<TaskRunOutcome> {
    const controller = new AbortController();
    const state: GatewayActiveState = {
      taskId: record.id,
      callerId: record.callerId,
      routeKey: this.activeMeta.get(record.id)?.routeKey ?? this.deriveRouteKey(record.purpose),
      controller,
      deadlineTimer: null,
      deadlineExceeded: false,
      cancelled: false,
      signal: controller.signal,
      toolCalls: cloneToolSummary(record.toolCalls),
      permissionSummary: { ...record.permissionSummary },
      permissionRequested: false,
      permissionInterrupted: false,
      outputEmitted: false,
      toolCalled: false,
      usage: record.usage,
      workspace: null,
      toolkit: null,
      endpointToken: false,
      harnessPortCleanup: null,
      effectiveGrants: {},
      permissionErrorCode: null,
    };
    let cleanupParent: (() => void) | null = null;
    this.active.set(record.id, state);
    let grantsDenied = false;
    if (!this.activeMeta.has(record.id)) {
      const routeKey = state.routeKey;
      const metaResolution = this.computeEffectiveGrants(record, routeKey);
      if (metaResolution) {
        state.effectiveGrants = metaResolution;
      } else {
        grantsDenied = true;
      }
    } else {
      state.effectiveGrants = this.activeMeta.get(record.id)?.effectiveGrants ?? {};
    }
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
        const deadlineMs = Date.parse(record.deadlineAt);
        const remaining = Math.max(0, deadlineMs - this.clock());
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
        this.checkSpendingCap(state.usage);
        state.deadlineTimer = this.scheduler.setTimeout(() => {
          if (controller.signal.aborted) return;
          state.deadlineExceeded = true;
          controller.abort(
            new GatewayError({
              code: 'llm_timeout',
              message: 'Task wall-clock deadline exceeded',
            }),
          );
        }, remaining);
        const onParentAbort = (): void => {
          state.cancelled = true;
          if (!controller.signal.aborted) controller.abort(context.signal.reason);
        };
        if (context.signal.aborted) onParentAbort();
        else context.signal.addEventListener('abort', onParentAbort, { once: true });
        cleanupParent = (): void => context.signal.removeEventListener('abort', onParentAbort);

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
          await this.attachWorkspace(record, context, state, anyHarness);
          await this.ensureWorkspaceQuota(state);
        } catch (error) {
          return { kind: 'failed', error: this.envelopeFor(error) };
        }
        const toolkit = await this.buildToolkit(
          record,
          state,
          providerConfig,
          capabilities,
          controller.signal,
        );
        state.toolkit = toolkit;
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
              state,
              config,
              attemptModel,
              attemptCapabilities,
              attemptPolicy,
              activeToolkit,
              controller.signal,
            );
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
            state.deadlineExceeded ||
            (lastError.code === 'llm_timeout' && context.signal.aborted)
          ) {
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
          if (state.cancelled || context.signal.aborted) {
            return { kind: 'cancelled' };
          }
          const hasFallback = record.routeSnapshot.fallbacks.length > 0;
          const decision = this.retry.decide({
            error: lastError,
            attemptsMade: record.attempts,
            deadlineAt: record.deadlineAt,
            now: this.clock(),
            outputEmitted: state.outputEmitted,
            toolCalled: state.toolCalled,
            permissionInterrupted: state.permissionInterrupted,
            permissionRequested: state.permissionRequested,
            hasFallback,
            workspace: record.request.workspace,
          });
          if (decision.action === 'retry') {
            retryOutcome = true;
            await context
              .update({
                toolCalls: cloneToolSummary(state.toolCalls),
                permissionSummary: { ...state.permissionSummary },
                ...(state.usage !== null ? { usage: state.usage } : {}),
              })
              .catch((updateError) => this.report('retry-update', updateError, record.id));
            return { kind: 'retry', error: lastError, delayMs: decision.delayMs };
          }
          if (decision.action === 'fallback') {
            for (const [index, fallback] of record.routeSnapshot.fallbacks.entries()) {
              if (state.deadlineExceeded || context.signal.aborted) break;
              const runtime = this.fallbackRuntime(record, fallback);
              if (!runtime) continue;
              try {
                this.checkSpendingCap(state.usage);
                const fallbackToolkit = await this.buildToolkit(
                  record,
                  state,
                  runtime.config,
                  runtime.capabilities,
                  controller.signal,
                );
                if (activeToolkit && activeToolkit !== fallbackToolkit) activeToolkit.clear();
                activeToolkit = fallbackToolkit;
                state.toolkit = fallbackToolkit;
                result = await attemptOnce(
                  runtime.config,
                  runtime.model,
                  runtime.capabilities,
                  policy,
                  `fallback-${index + 1}`,
                );
                state.toolCalled = false;
                state.outputEmitted = false;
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
            .update({
              toolCalls: cloneToolSummary(state.toolCalls),
              permissionSummary: { ...state.permissionSummary },
              ...(state.usage !== null ? { usage: state.usage } : {}),
            })
            .catch((updateError) => this.report('failure-update', updateError, record.id));
          return { kind: 'failed', error };
        }
        await context.update({
          result: result.result,
          usage: result.usage,
          toolCalls: cloneToolSummary(state.toolCalls),
          permissionSummary: { ...state.permissionSummary },
          workspaceId: state.workspace?.workspaceId ?? record.workspaceId ?? null,
          error: null,
        });
        return { kind: 'done' };
      } catch (error) {
        if (state.deadlineExceeded) {
          const deadlineFailure = createLlmErrorEnvelope({
            code: 'llm_timeout',
            message: 'Task wall-clock deadline exceeded',
            retryable: false,
          });
          await context
            .update({
              toolCalls: cloneToolSummary(state.toolCalls),
              permissionSummary: { ...state.permissionSummary },
              ...(state.usage !== null ? { usage: state.usage } : {}),
            })
            .catch((updateError) => this.report('deadline-update', updateError, record.id));
          return { kind: 'failed', error: deadlineFailure };
        }
        if (state.cancelled || context.signal.aborted) return { kind: 'cancelled' };
        const failure = this.envelopeFor(error);
        await context
          .update({
            toolCalls: cloneToolSummary(state.toolCalls),
            permissionSummary: { ...state.permissionSummary },
            ...(state.usage !== null ? { usage: state.usage } : {}),
          })
          .catch((updateError) => this.report('failure-update', updateError, record.id));
        return { kind: 'failed', error: failure };
      } finally {
        if (state.deadlineTimer !== null) {
          this.scheduler.clearTimeout(state.deadlineTimer);
          state.deadlineTimer = null;
        }
        state.harnessPortCleanup?.();
        state.harnessPortCleanup = null;
        if (state.toolkit) {
          if (state.endpointToken && this.options.mcpEndpoint) {
            this.options.mcpEndpoint.endTask(record.id);
          }
          state.toolkit.clear();
        }
        if (state.workspace && this.options.workspace) {
          try {
            await this.options.workspace.release(record.id);
          } catch (error) {
            this.report('workspace-release', error, record.id);
          }
          state.workspace = null;
        }
        cleanupParent?.();
        cleanupParent = null;
        this.active.delete(record.id);
        if (!retryOutcome) {
          this.permissions.releaseTask(record.id);
          this.grants.unbindTask(record.id);
          this.activeMeta.delete(record.id);
          if (this.periodTracker && state.usage) {
            this.periodTracker.recordCost(
              {
                ...(state.usage.costUsd !== null ? { costUsd: state.usage.costUsd } : {}),
                costKnown: state.usage.costKnown,
              },
              this.clock(),
            );
          }
        }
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

  private computeEffectiveGrants(
    record: TaskRecord,
    routeKey: string,
  ): import('@ophinion/protocol/llm').ToolGrants | null {
    try {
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
    // eslint-disable-next-line sonarjs/cognitive-complexity
    this.shutdownPromise = (async () => {
      const activeIds = new Set<string>([...this.active.keys(), ...this.queueActiveIds()]);
      for (const taskId of activeIds) {
        const state = this.active.get(taskId);
        if (state) {
          state.cancelled = true;
          state.controller.abort();
          if (state.deadlineTimer !== null) {
            this.scheduler.clearTimeout(state.deadlineTimer);
            state.deadlineTimer = null;
          }
          state.harnessPortCleanup?.();
          state.harnessPortCleanup = null;
        }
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
      for (const buffer of this.eventBuffers.values()) buffer.close();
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

function toolResultStatus(result: ToolResult): 'succeeded' | 'denied' | 'failed' {
  if (!result.isError) return 'succeeded';
  if (result.errorCode === 'permission_denied' || result.errorCode === 'unauthorized')
    return 'denied';
  return 'failed';
}

function permissionTimeoutErrorCode(
  reason: 'permission_timeout' | 'deadline' | 'cancelled',
): LlmErrorCode {
  if (reason === 'deadline') return 'llm_timeout';
  if (reason === 'cancelled') return 'llm_cancelled';
  return 'llm_permission_timeout';
}

function permissionErrorMessage(code: LlmErrorCode): string {
  if (code === 'llm_timeout') return 'Task deadline reached while awaiting permission';
  if (code === 'llm_cancelled') return 'Task was cancelled while awaiting permission';
  return 'Permission request timed out';
}

function finalResultText(text: string, structured: JsonValue | undefined): string {
  if (text.length > 0) return text.slice(0, LLM_TASK_RESULT_MAX_LENGTH);
  if (structured !== undefined) {
    return JSON.stringify(structured).slice(0, LLM_TASK_RESULT_MAX_LENGTH);
  }
  return '';
}

function maxOutputTokensForRepair(
  tracker: TaskBudgetTracker,
  model: CatalogModel,
): number | undefined {
  const remaining = tracker.remainingOutputTokens;
  if (remaining !== null) {
    return Math.max(1, Math.min(remaining, model.maxOutputTokens ?? remaining));
  }
  return model.maxOutputTokens;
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
