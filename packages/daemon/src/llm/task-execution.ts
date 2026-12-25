// Per-attempt task execution state: cancellation controller, wall-clock deadline timer, budget and
// usage accounting, tool-call audit, and finalization. Routing, retry and shutdown stay on the
// gateway facade; modules report attempt outcomes through this owner.

import {
  LLM_SECRET_VALUE_MAX_LENGTH,
  LLM_TASK_RESULT_MAX_LENGTH,
  type CatalogModel,
  type JsonValue,
  type LlmErrorCode,
  type LlmErrorEnvelope,
  type ModelPricing,
  type TaskRecord,
  type TaskResult,
  type TaskUsage,
  type ToolCallSummary,
  type TaskContentKind,
  type ToolCategory,
  type ToolCallsSummary,
  type ToolGrants,
  type ToolPolicy,
  type ToolRef,
  type ToolSourceRef,
} from '@ophinion/protocol/llm';
import { GatewayError, type SafeLogger } from './errors.js';
import type { TaskEvent } from './events.js';
import type { PermissionDecision } from './permissions.js';
import type { CanonicalMessage } from './providers/types.js';
import type { TaskQueueScheduler } from './task-queue.js';
import type { TaskToolkit } from './tools.js';
import {
  appendBoundedTaskContent,
  DEFAULT_TASK_CONTENT_MAX_ACCUMULATED_BYTES,
  TASK_CONTENT_MAX_CHARS,
} from './task-content-bounds.js';
import { estimateMessagesTokens, TaskBudgetTracker, type ProviderUsageReport } from './usage.js';
import type { WorkspaceHandle } from './workspace.js';

const CONTENT_ACCUMULATION_MAX_CHARS = TASK_CONTENT_MAX_CHARS + LLM_SECRET_VALUE_MAX_LENGTH;
const CONTENT_ACCUMULATION_MAX_BYTES =
  DEFAULT_TASK_CONTENT_MAX_ACCUMULATED_BYTES + LLM_SECRET_VALUE_MAX_LENGTH * 4;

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
  effectiveGrants: ToolGrants;
  permissionErrorCode: LlmErrorCode | null;
}

export interface AttemptPermissionRequest {
  source: ToolSourceRef;
  tool: ToolRef;
  wireName?: string | undefined;
  category?: ToolCategory | undefined;
  arguments?: unknown;
  policy: ToolPolicy;
  tracker: TaskBudgetTracker;
  signal: AbortSignal;
}

export type AttemptPermissionAuthorizer = (
  request: AttemptPermissionRequest,
) => Promise<PermissionDecision>;

export interface ProviderUsageDelta {
  taskId: string;
  attempt: number;
  call: string;
  usage: TaskUsage;
}

export interface TaskContentSegmentEvent {
  type: 'segment_start';
  taskId: string;
  attempt: number;
  segment: number;
}

export interface TaskContentDeltaEvent {
  type: 'delta';
  taskId: string;
  attempt: number;
  segment: number;
  kind: TaskContentKind;
  delta: string;
}

export type TaskContentEvent = TaskContentSegmentEvent | TaskContentDeltaEvent;

export interface TaskExecutionOptions {
  record: TaskRecord;
  routeKey: string;
  effectiveGrants: ToolGrants;
  clock: () => number;
  scheduler: TaskQueueScheduler;
  emitEvent: (taskId: string, event: TaskEvent) => void;
  logger: SafeLogger;
  /** Serialized, durable period admission; called immediately before each external dispatch. */
  admitPeriod: () => Promise<void>;
  /** Durable, replay-safe per-call usage settlement; called before budget errors propagate. */
  settleUsage: (delta: ProviderUsageDelta) => Promise<void>;
  /** Persists the cumulative task usage alongside incremental settlement. */
  persistUsage?: (usage: TaskRecord['usage']) => Promise<void>;
  /** Observes ephemeral live assistant content tagged with attempt and provider-call segment. */
  observeContent?: (event: TaskContentEvent) => void;
  redact?: (text: string) => string;
}

export interface TaskExecutionFinalizeOptions {
  retryOutcome: boolean;
  cleanupResources: () => Promise<void> | void;
  removeActive: () => void;
  releaseBindings: (usage: TaskRecord['usage']) => void;
}

function cloneToolSummary(summary: ToolCallsSummary): ToolCallsSummary {
  return { total: summary.total, events: summary.events.map((event) => ({ ...event })) };
}

export function nowIso(clock: () => number): string {
  return new Date(clock()).toISOString();
}

export function gatewayErrorFromEnvelope(envelope: LlmErrorEnvelope): GatewayError {
  return new GatewayError({
    code: envelope.code,
    message: envelope.message,
    retryable: envelope.retryable,
    ...(envelope.domainCode !== undefined ? { domainCode: envelope.domainCode } : {}),
    ...(envelope.details !== undefined ? { details: envelope.details } : {}),
  });
}

export function raceWithAbort<T>(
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

export function permissionTimeoutErrorCode(
  reason: 'permission_timeout' | 'deadline' | 'cancelled',
): LlmErrorCode {
  if (reason === 'deadline') return 'llm_timeout';
  if (reason === 'cancelled') return 'llm_cancelled';
  return 'llm_permission_timeout';
}

export function permissionErrorMessage(code: LlmErrorCode): string {
  if (code === 'llm_timeout') return 'Task deadline reached while awaiting permission';
  if (code === 'llm_cancelled') return 'Task was cancelled while awaiting permission';
  return 'Permission request timed out';
}

export function finalResultText(text: string, structured: JsonValue | undefined): string {
  if (text.length > 0) return text.slice(0, LLM_TASK_RESULT_MAX_LENGTH);
  if (structured !== undefined) {
    return JSON.stringify(structured).slice(0, LLM_TASK_RESULT_MAX_LENGTH);
  }
  return '';
}

export class TaskExecution implements GatewayActiveState {
  readonly record: TaskRecord;
  readonly taskId: string;
  readonly callerId: string;
  readonly routeKey: string;
  readonly controller = new AbortController();
  readonly signal: AbortSignal;
  deadlineTimer: unknown | null = null;
  deadlineExceeded = false;
  cancelled = false;
  toolCalls: ToolCallsSummary;
  permissionSummary: TaskRecord['permissionSummary'];
  permissionRequested = false;
  permissionInterrupted = false;
  outputEmitted = false;
  toolCalled = false;
  usage: TaskRecord['usage'];
  workspace: WorkspaceHandle | null = null;
  toolkit: TaskToolkit | null = null;
  effectiveGrants: ToolGrants;
  permissionErrorCode: LlmErrorCode | null = null;
  private readonly clock: () => number;
  private readonly scheduler: TaskQueueScheduler;
  private readonly emitEvent: (taskId: string, event: TaskEvent) => void;
  private readonly logger: SafeLogger;
  private readonly admitPeriod: () => Promise<void>;
  private readonly settleUsage: (delta: ProviderUsageDelta) => Promise<void>;
  private readonly persistUsage: ((usage: TaskRecord['usage']) => Promise<void>) | undefined;
  private readonly observeContent: ((event: TaskContentEvent) => void) | undefined;
  private readonly redact: (text: string) => string;
  private parentCleanup: (() => void) | null = null;
  private abortCleanup: (() => void) | null = null;
  private providerCallSequence = 0;
  private contentSegment = 0;
  private contentSegmentText = '';
  private contentSegmentBytes = 0;
  private contentSegmentEmittedText = false;

  constructor(options: TaskExecutionOptions) {
    this.record = options.record;
    this.taskId = options.record.id;
    this.callerId = options.record.callerId;
    this.routeKey = options.routeKey;
    this.effectiveGrants = options.effectiveGrants;
    this.clock = options.clock;
    this.scheduler = options.scheduler;
    this.emitEvent = options.emitEvent;
    this.logger = options.logger;
    this.admitPeriod = options.admitPeriod;
    this.settleUsage = options.settleUsage;
    this.persistUsage = options.persistUsage;
    this.observeContent = options.observeContent;
    this.redact = options.redact ?? ((text) => text);
    this.signal = this.controller.signal;
    this.toolCalls = cloneToolSummary(options.record.toolCalls);
    this.permissionSummary = { ...options.record.permissionSummary };
    this.usage = options.record.usage;
  }

  remainingMs(deadlineAt: string): number {
    const deadlineMs = Date.parse(deadlineAt);
    return Math.max(0, deadlineMs - this.clock());
  }

  start(remainingMs: number, parentSignal: AbortSignal): void {
    this.deadlineTimer = this.scheduler.setTimeout(() => {
      if (this.controller.signal.aborted) return;
      this.deadlineExceeded = true;
      this.controller.abort(
        new GatewayError({
          code: 'llm_timeout',
          message: 'Task wall-clock deadline exceeded',
        }),
      );
    }, remainingMs);
    const onParentAbort = (): void => {
      this.cancelled = true;
      if (!this.controller.signal.aborted) this.controller.abort(parentSignal.reason);
    };
    if (parentSignal.aborted) onParentAbort();
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });
    this.parentCleanup = (): void => parentSignal.removeEventListener('abort', onParentAbort);
  }

  cancel(): void {
    this.cancelled = true;
    this.controller.abort();
  }

  cancelForShutdown(): void {
    this.cancelled = true;
    this.controller.abort();
    this.clearDeadlineTimer();
    this.abortCleanup?.();
    this.abortCleanup = null;
  }

  setAbortCleanup(cleanup: (() => void) | null): void {
    this.abortCleanup = cleanup;
  }

  abortError(): GatewayError {
    return new GatewayError({
      code: this.deadlineExceeded ? 'llm_timeout' : 'llm_cancelled',
      message: this.deadlineExceeded ? 'Task wall-clock deadline exceeded' : 'Task was cancelled',
    });
  }

  throwIfAborted(): void {
    if (this.signal.aborted) throw this.abortError();
  }

  throwRunUpdateAbort(contextSignal: AbortSignal): void {
    if (this.deadlineExceeded) {
      throw new GatewayError({
        code: 'llm_timeout',
        message: 'Task wall-clock deadline exceeded',
      });
    }
    if (this.cancelled || contextSignal.aborted) {
      throw new GatewayError({ code: 'llm_cancelled', message: 'Task was cancelled' });
    }
  }

  notePermissionRequested(): void {
    this.permissionRequested = true;
    this.permissionSummary.requested += 1;
  }

  notePermissionDecision(decision: PermissionDecision): void {
    if (decision.decision === 'allow') this.permissionSummary.allowed += 1;
    else if (decision.reason === 'permission_timeout' || decision.reason === 'deadline') {
      this.permissionSummary.timedOut += 1;
    } else this.permissionSummary.denied += 1;
    if (
      decision.decision === 'deny' &&
      (decision.reason === 'permission_timeout' ||
        decision.reason === 'deadline' ||
        decision.reason === 'cancelled')
    ) {
      this.permissionInterrupted = true;
    }
  }

  notePermissionInterrupted(code: LlmErrorCode): void {
    this.permissionInterrupted = true;
    this.permissionErrorCode = code;
  }

  markOutputEmitted(): void {
    this.outputEmitted = true;
  }

  markToolCalled(): void {
    this.toolCalled = true;
  }

  resetRunFlags(): void {
    this.toolCalled = false;
    this.outputEmitted = false;
  }

  snapshotToolCalls(): ToolCallsSummary {
    return cloneToolSummary(this.toolCalls);
  }

  contextUpdatePatch(): Partial<TaskRecord> {
    return {
      toolCalls: cloneToolSummary(this.toolCalls),
      permissionSummary: { ...this.permissionSummary },
      ...(this.usage !== null ? { usage: this.usage } : {}),
    };
  }

  auditToolCall(summary: ToolCallSummary, startedAt?: string): void {
    this.toolCalls.total += 1;
    if (this.toolCalls.events.length < 64) this.toolCalls.events.push({ ...summary });
    this.emitEvent(this.taskId, {
      kind: 'tool_call_started',
      taskId: this.taskId,
      callId: summary.callId ?? `call-${this.toolCalls.total}`,
      name: summary.name,
      source: summary.source.kind,
      category: summary.category,
      at: startedAt ?? nowIso(this.clock),
    });
    this.emitEvent(this.taskId, {
      kind: 'tool_call_finished',
      taskId: this.taskId,
      callId: summary.callId ?? `call-${this.toolCalls.total}`,
      name: summary.name,
      source: summary.source.kind,
      category: summary.category,
      durationMs: summary.durationMs,
      status: summary.status,
      at: nowIso(this.clock),
    });
    this.logger.info('llm.tool.call', {
      taskId: this.taskId,
      callId: summary.callId,
      name: summary.name,
      source: summary.source.kind,
      category: summary.category,
      durationMs: summary.durationMs,
      status: summary.status,
    });
  }

  pricingFor(model: CatalogModel | undefined): ModelPricing | null {
    return model?.pricing ?? null;
  }

  createBudgetTracker(model: CatalogModel): TaskBudgetTracker {
    const pricing = this.pricingFor(model);
    return new TaskBudgetTracker({
      budget: this.record.budget,
      deadlineAt: this.record.deadlineAt,
      acceptedAtMs: Date.parse(this.record.createdAt),
      clock: this.clock,
      pricing,
      ...(this.usage !== null ? { initialUsage: this.usage } : {}),
    });
  }

  /** Single admission gate checked immediately before every external provider dispatch. */
  async beginDispatch(
    tracker: TaskBudgetTracker,
    messages: readonly CanonicalMessage[],
    phase: string,
  ): Promise<string> {
    this.throwIfAborted();
    const deadlineError = tracker.checkDeadline();
    if (deadlineError) throw gatewayErrorFromEnvelope(deadlineError);
    const outputError = tracker.checkRemainingOutput();
    if (outputError) throw gatewayErrorFromEnvelope(outputError);
    const costError = tracker.checkRemainingCost();
    if (costError) throw gatewayErrorFromEnvelope(costError);
    this.estimateInputBudget(tracker, messages);
    await this.admitPeriod();
    this.throwIfAborted();
    const afterAdmissionDeadline = tracker.checkDeadline();
    if (afterAdmissionDeadline) throw gatewayErrorFromEnvelope(afterAdmissionDeadline);
    this.providerCallSequence += 1;
    this.contentSegment = this.providerCallSequence;
    this.contentSegmentText = '';
    this.contentSegmentBytes = 0;
    this.contentSegmentEmittedText = false;
    this.emitContentEvent({
      type: 'segment_start',
      taskId: this.taskId,
      attempt: this.record.attempts,
      segment: this.contentSegment,
    });
    return `${phase}-${this.providerCallSequence}`;
  }

  /** Emits one redacted live content delta for the active provider-call segment. */
  emitContentDelta(kind: TaskContentKind, delta: string): void {
    if (delta.length === 0 || this.contentSegment === 0 || this.signal.aborted) return;
    const redacted = this.redact(delta);
    if (redacted.length === 0) return;
    if (kind === 'text') {
      const appended = appendBoundedTaskContent(
        this.contentSegmentText,
        this.contentSegmentBytes,
        redacted,
        {
          maxChars: CONTENT_ACCUMULATION_MAX_CHARS,
          maxBytes: CONTENT_ACCUMULATION_MAX_BYTES,
        },
      );
      this.contentSegmentText = appended.text;
      this.contentSegmentBytes = appended.bytes;
      this.contentSegmentEmittedText = true;
    }
    const eventDelta =
      redacted.length > TASK_CONTENT_MAX_CHARS
        ? redacted.slice(0, TASK_CONTENT_MAX_CHARS)
        : redacted;
    this.emitContentEvent({
      type: 'delta',
      taskId: this.taskId,
      attempt: this.record.attempts,
      segment: this.contentSegment,
      kind,
      delta: eventDelta,
    });
  }

  /**
   * Reconciles a successful terminal result with the final segment's streamed assistant text.
   * Redaction runs over the combined segment text so split secrets cannot reach the result;
   * providers without streamed text keep their final-only result and reasoning is never included.
   */
  reconcileResult(result: TaskResult): TaskResult {
    if (!this.contentSegmentEmittedText) return result;
    const redacted = this.redact(this.contentSegmentText);
    const candidate = finalResultText(redacted, result.structured);
    const text = appendBoundedTaskContent('', 0, candidate, {
      maxChars: TASK_CONTENT_MAX_CHARS,
      maxBytes: DEFAULT_TASK_CONTENT_MAX_ACCUMULATED_BYTES,
    }).text;
    if (text === result.text) return result;
    return { ...result, text };
  }

  private emitContentEvent(event: TaskContentEvent): void {
    if (!this.observeContent) return;
    try {
      this.observeContent(event);
    } catch (error) {
      this.logger.error('llm.task.content_observer', error, { taskId: this.taskId });
    }
  }

  async recordProviderUsage(
    tracker: TaskBudgetTracker,
    usage: TaskUsage | null | undefined,
    pricing: ModelPricing | null,
    call: string,
  ): Promise<TaskBudgetTracker> {
    const report: ProviderUsageReport = usage
      ? {
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          totalTokens: usage.totalTokens,
          reportedCostUsd: usage.costKnown ? usage.costUsd : null,
        }
      : {};
    const update = tracker.recordAttemptUsage(report, { pricing });
    this.usage = update.totals;
    const settlement = this.settleUsage({
      taskId: this.taskId,
      attempt: this.record.attempts,
      call,
      usage: update.attempt,
    });
    const persistence = this.persistUsage?.(this.usage) ?? Promise.resolve();
    const [settlementResult, persistenceResult] = await Promise.allSettled([
      settlement,
      persistence,
    ]);
    if (settlementResult.status === 'rejected') throw settlementResult.reason;
    if (persistenceResult.status === 'rejected') throw persistenceResult.reason;
    if (update.error) throw gatewayErrorFromEnvelope(update.error);
    return tracker;
  }

  estimateInputBudget(tracker: TaskBudgetTracker, messages: readonly CanonicalMessage[]): void {
    const estimate = estimateMessagesTokens(messages);
    const error = tracker.checkInputTokens(estimate);
    if (error) throw gatewayErrorFromEnvelope(error);
  }

  async finalize(options: TaskExecutionFinalizeOptions): Promise<void> {
    this.clearDeadlineTimer();
    this.abortCleanup?.();
    this.abortCleanup = null;
    await options.cleanupResources();
    this.parentCleanup?.();
    this.parentCleanup = null;
    options.removeActive();
    if (!options.retryOutcome) options.releaseBindings(this.usage);
  }

  private clearDeadlineTimer(): void {
    if (this.deadlineTimer !== null) {
      this.scheduler.clearTimeout(this.deadlineTimer);
      this.deadlineTimer = null;
    }
  }
}
