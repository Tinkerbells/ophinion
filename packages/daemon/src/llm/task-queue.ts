import { createLlmErrorEnvelope } from '@ophinion/protocol/llm/errors';
import {
  LLM_TASK_MAX_WALL_MS,
  type LlmErrorEnvelope,
  type TaskRecord,
  type TaskStatus,
} from '@ophinion/protocol/llm/descriptor';

export const DEFAULT_QUEUE_CONCURRENCY = 4;
export const MAX_QUEUE_CONCURRENCY = 64;
export const DEFAULT_QUEUE_CAPACITY = 1000;
export const MAX_QUEUE_CAPACITY = 100_000;
export const DEFAULT_MAX_ATTEMPTS = 3;
export const MAX_ATTEMPTS = 64;
export const DEFAULT_PERMISSION_TIMEOUT_MS = 60_000;

const TERMINAL_STATUSES: ReadonlySet<TaskStatus> = new Set(['succeeded', 'failed', 'cancelled']);

/** Fixed-capacity FIFO ring buffer; consume/push are O(1) and never use Array.shift. */
export class BoundedRingQueue<T> {
  private readonly buffer: (T | undefined)[];
  private head = 0;
  private count = 0;

  constructor(readonly capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new RangeError('BoundedRingQueue capacity must be a positive integer');
    }
    this.buffer = new Array<T | undefined>(capacity).fill(undefined);
  }

  get size(): number {
    return this.count;
  }

  get isFull(): boolean {
    return this.count >= this.capacity;
  }

  get isEmpty(): boolean {
    return this.count === 0;
  }

  push(value: T): boolean {
    if (this.count >= this.capacity) return false;
    this.buffer[(this.head + this.count) % this.capacity] = value;
    this.count += 1;
    return true;
  }

  shift(): T | undefined {
    if (this.count === 0) return undefined;
    const value = this.buffer[this.head];
    this.buffer[this.head] = undefined;
    this.head = (this.head + 1) % this.capacity;
    this.count -= 1;
    if (this.count === 0) this.head = 0;
    return value;
  }

  peek(): T | undefined {
    return this.count === 0 ? undefined : this.buffer[this.head];
  }

  remove(value: T): boolean {
    if (this.count === 0) return false;
    let found = -1;
    for (let index = 0; index < this.count; index += 1) {
      const slot = (this.head + index) % this.capacity;
      if (this.buffer[slot] === value) {
        found = index;
        break;
      }
    }
    if (found < 0) return false;
    for (let index = found; index < this.count - 1; index += 1) {
      const from = (this.head + index + 1) % this.capacity;
      const to = (this.head + index) % this.capacity;
      this.buffer[to] = this.buffer[from];
    }
    const last = (this.head + this.count - 1) % this.capacity;
    this.buffer[last] = undefined;
    this.count -= 1;
    if (this.count === 0) this.head = 0;
    return true;
  }

  clear(): void {
    for (let index = 0; index < this.count; index += 1) {
      this.buffer[(this.head + index) % this.capacity] = undefined;
    }
    this.head = 0;
    this.count = 0;
  }

  toArray(): T[] {
    const values: T[] = [];
    for (let index = 0; index < this.count; index += 1) {
      const value = this.buffer[(this.head + index) % this.capacity];
      if (value !== undefined) values.push(value);
    }
    return values;
  }

  *[Symbol.iterator](): IterableIterator<T> {
    for (let index = 0; index < this.count; index += 1) {
      const value = this.buffer[(this.head + index) % this.capacity];
      if (value !== undefined) yield value;
    }
  }
}

export interface TaskQueueScheduler {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

const realScheduler: TaskQueueScheduler = {
  setTimeout(callback, delayMs) {
    const timer = setTimeout(callback, delayMs);
    timer.unref?.();
    return timer;
  },
  clearTimeout(handle) {
    clearTimeout(handle as NodeJS.Timeout);
  },
};

export type TaskQueueErrorReporter = (
  error: unknown,
  context: { operation: string; taskId?: string },
) => void;

const defaultReporter: TaskQueueErrorReporter = (error, context) => {
  console.error('[task-queue]', context.operation, context.taskId ?? '', error);
};

export type TaskQueueStallReason = 'pump' | 'transition-reconcile';

export interface TaskQueueStall {
  reason: TaskQueueStallReason;
  queued: number;
  active: number;
  pendingTransitions: number;
  occurredAt: string;
}

export interface TaskQueueStorageFailure {
  state: 'degraded';
  admissionPaused: true;
  /** Bounded, path-free recovery reason exposed to callers and projections. */
  reason: string;
  operation: string;
  taskId?: string;
  pendingTransitions: number;
  occurredAt: string;
}

export interface TaskQueueState {
  get(taskId: string): TaskRecord | undefined;
  list(): readonly TaskRecord[];
  save(record: TaskRecord): Promise<void>;
  claimCancellation?(taskId: string): void;
  recoverTerminal?(task: TaskRecord): TaskRecord | undefined;
  clearPermissionsForTask?(taskId: string): Promise<void>;
  /** Re-reads durable state from disk to reconcile ambiguous writes. */
  reload?(): Promise<void>;
}

export interface TaskRunContext {
  readonly taskId: string;
  readonly attempt: number;
  readonly signal: AbortSignal;
  update(patch: Partial<TaskRecord>): Promise<TaskRecord>;
}

export type TaskRunOutcome =
  | {
      kind: 'done';
      update?: Pick<
        TaskRecord,
        'result' | 'usage' | 'toolCalls' | 'permissionSummary' | 'workspaceId'
      >;
    }
  | { kind: 'cancelled' }
  | { kind: 'failed'; error: LlmErrorEnvelope }
  | { kind: 'retry'; error: LlmErrorEnvelope; delayMs: number };

export type TaskQueueRunner = (
  task: TaskRecord,
  context: TaskRunContext,
) => Promise<TaskRunOutcome>;

export interface TaskCapacityReservation {
  readonly taskId: string;
}

export interface TaskQueueOptions {
  state?: TaskQueueState;
  concurrency?: number;
  queueCapacity?: number;
  maxRetryTimers?: number;
  maxAttempts?: number;
  permissionTimeoutMs?: number;
  clock?: () => number;
  scheduler?: TaskQueueScheduler;
  reporter?: TaskQueueErrorReporter;
  runTask: TaskQueueRunner;
  onStateChange?: (task: TaskRecord) => void;
  onPermissionTimeout?: (task: TaskRecord, requestId: string | undefined) => void;
  onStorageError?: (failure: TaskQueueStorageFailure) => void;
  onStorageRecovered?: () => void;
  /** Reports a queue that could not make progress; never carries task content. */
  onStall?: (stall: TaskQueueStall) => void;
}

export interface EnqueueResult {
  ok: boolean;
  deduplicated?: boolean;
  error?: LlmErrorEnvelope;
}

export interface RecoverySummary {
  queued: number;
  retried: number;
  failed: number;
  skipped: number;
}

export interface TaskQueueStats {
  queued: number;
  active: number;
  awaitingPermission: number;
  retryTimers: number;
  delayed: number;
  pendingTransitions: number;
  storagePaused: boolean;
  shutdown: boolean;
}

interface ActiveRun {
  taskId: string;
  controller: AbortController;
  permissionTimer: unknown | null;
  permissionDeadlineMs: number | null;
  permissionRequestId: string | undefined;
  settled: boolean;
  /** Provider start time used in confirmed terminal/update records. */
  startedAt: string;
}

interface InFlightAttempt {
  taskId: string;
  attempt: number;
  startedAtMs: number;
  startedAtIso: string;
  deadlineMs: number;
  freshWorkspace: boolean;
}

interface DelayedHeapEntry {
  taskId: string;
  dueAtMs: number;
  token: number;
}

interface PendingUpdateWait {
  fallback: TaskRecord;
  resolve(record: TaskRecord): void;
  cleanup(): void;
}

interface SaveRecordOptions {
  operation?: string;
  /** Retain the transition for replay after storage recovers; false for launch writes. */
  retainOnFailure?: boolean;
}

const NO_DEADLINE = Number.NaN;

interface PrelaunchPersistenceFailure {
  attempts: number;
  startedAt: string | null;
}

function isTerminal(status: TaskStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

function deadlineMsFor(record: TaskRecord): number {
  const parsed = Date.parse(record.deadlineAt);
  return Number.isFinite(parsed) ? parsed : NO_DEADLINE;
}

function nextAttemptMs(record: TaskRecord): number | null {
  if (typeof record.nextAttemptAt !== 'string' || record.nextAttemptAt.length === 0) return null;
  const parsed = Date.parse(record.nextAttemptAt);
  return Number.isFinite(parsed) ? parsed : null;
}

function recordFingerprint(record: TaskRecord): string {
  return JSON.stringify({ ...record, schemaVersion: 0 });
}

function delayedBefore(a: DelayedHeapEntry, b: DelayedHeapEntry): boolean {
  if (a.dueAtMs !== b.dueAtMs) return a.dueAtMs < b.dueAtMs;
  return a.token < b.token;
}

function policyMayUseTools(policy: TaskRecord['routeSnapshot']['toolPolicy']): boolean {
  if (policy.web === true || policy.network === true) return true;
  if ((policy.mcpServers?.length ?? 0) > 0 || (policy.mcpTools?.length ?? 0) > 0) return true;
  if (policy.coreTools === true) return true;
  if (Array.isArray(policy.coreTools) && policy.coreTools.length > 0) return true;
  if ((policy.pluginTools?.length ?? 0) > 0) return true;
  return policy.harnessTier === 'workspace' || policy.harnessTier === 'host';
}

function taskMayUseTools(record: TaskRecord): boolean {
  if (policyMayUseTools(record.routeSnapshot.toolPolicy)) return true;
  const policy = record.request.toolPolicy;
  if (policy !== undefined && policyMayUseTools(policy)) return true;
  const tools = record.request.tools;
  if (tools === undefined) return false;
  if (tools.web === true || tools.network === true) return true;
  if ((tools.mcpServers?.length ?? 0) > 0) return true;
  if ((tools.coreTools?.length ?? 0) > 0 || (tools.pluginTools?.length ?? 0) > 0) return true;
  if ((tools.categories?.length ?? 0) > 0) return true;
  return tools.harnessTier === 'workspace' || tools.harnessTier === 'host';
}

/**
 * Bounded task scheduler: FIFO ready ring, concurrency-limited active map, per-task retry and
 * permission timers, serialized pumping, cancellation, paged restart recovery and durable
 * transition confirmation.
 */
export class TaskQueue {
  private readonly state: TaskQueueState | undefined;
  private readonly concurrency: number;
  private readonly queueCapacity: number;
  private readonly maxRetryTimers: number;
  private readonly maxAttempts: number;
  private readonly permissionTimeoutMs: number;
  private readonly clock: () => number;
  private readonly scheduler: TaskQueueScheduler;
  private readonly reporter: TaskQueueErrorReporter;
  private readonly runTask: TaskQueueRunner;
  private readonly onStateChange: ((task: TaskRecord) => void) | undefined;
  private readonly onPermissionTimeout:
    ((task: TaskRecord, requestId: string | undefined) => void) | undefined;
  private readonly onStorageError: ((failure: TaskQueueStorageFailure) => void) | undefined;
  private readonly onStorageRecovered: (() => void) | undefined;
  private readonly onStall: ((stall: TaskQueueStall) => void) | undefined;

  private readonly ready: BoundedRingQueue<string>;
  private readonly queuedIds = new Set<string>();
  private readonly recoveryQueue: string[] = [];
  private recoveryHead = 0;
  private readonly recoveryIds = new Set<string>();
  private readonly delayed = new Map<string, number>();
  private readonly delayedTokens = new Map<string, number>();
  private readonly delayedHeap: DelayedHeapEntry[] = [];
  private delayedTokenSeq = 0;
  private readonly active = new Map<string, ActiveRun>();
  private readonly retryTimers = new Map<string, unknown>();
  private readonly localRecords = new Map<string, TaskRecord>();
  private readonly pendingTransitions = new Map<string, TaskRecord>();
  private readonly cancelling = new Set<string>();
  private readonly pendingUpdateWaits = new Map<string, Set<PendingUpdateWait>>();
  /** In-process only: launch writes that failed before the provider was invoked. */
  private readonly prelaunchPersistenceFailures = new Map<string, PrelaunchPersistenceFailure>();
  private readonly transitionChains = new Map<string, Promise<void>>();
  private storageFailureState: Omit<TaskQueueStorageFailure, 'pendingTransitions'> | null = null;
  /** Allows recovery writes while admission and visible storage failure stay paused. */
  private storageReconciling = false;
  private readonly maxLocalTerminalRecords: number;
  private pumping = false;
  private pumpRequested = false;
  private pumpChain: Promise<void> = Promise.resolve();
  private preferRecovery = false;
  private deferringDelayBatch = 0;
  private reopening = false;
  private reloading = false;
  private shutdownRequested = false;
  private readonly capacityReservations = new Set<TaskCapacityReservation>();
  private admissionsHeld = false;

  constructor(options: TaskQueueOptions) {
    if (typeof options.runTask !== 'function') {
      throw new TypeError('TaskQueue requires a runTask function');
    }
    this.state = options.state;
    this.concurrency = this.validateBound(
      options.concurrency ?? DEFAULT_QUEUE_CONCURRENCY,
      MAX_QUEUE_CONCURRENCY,
      'concurrency',
    );
    this.queueCapacity = this.validateBound(
      options.queueCapacity ?? DEFAULT_QUEUE_CAPACITY,
      MAX_QUEUE_CAPACITY,
      'queueCapacity',
    );
    this.maxAttempts = this.validateBound(
      options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
      MAX_ATTEMPTS,
      'maxAttempts',
    );
    const maxRetryTimers = options.maxRetryTimers ?? this.queueCapacity + this.concurrency;
    if (!Number.isInteger(maxRetryTimers) || maxRetryTimers < 1) {
      throw new RangeError('TaskQueue maxRetryTimers must be a positive integer');
    }
    this.maxRetryTimers = maxRetryTimers;
    const permissionTimeoutMs = options.permissionTimeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS;
    if (
      !Number.isFinite(permissionTimeoutMs) ||
      permissionTimeoutMs <= 0 ||
      permissionTimeoutMs > LLM_TASK_MAX_WALL_MS
    ) {
      throw new RangeError('TaskQueue permissionTimeoutMs is out of bounds');
    }
    this.permissionTimeoutMs = Math.floor(permissionTimeoutMs);
    this.clock = options.clock ?? Date.now;
    this.scheduler = options.scheduler ?? realScheduler;
    this.reporter = options.reporter ?? defaultReporter;
    this.runTask = options.runTask;
    this.onStateChange = options.onStateChange;
    this.onPermissionTimeout = options.onPermissionTimeout;
    this.onStorageError = options.onStorageError;
    this.onStorageRecovered = options.onStorageRecovered;
    this.onStall = options.onStall;
    this.ready = new BoundedRingQueue<string>(this.queueCapacity);
    this.maxLocalTerminalRecords = Math.max(this.queueCapacity, 64);
  }

  private validateBound(value: number, max: number, name: string): number {
    if (!Number.isInteger(value) || value < 1 || value > max) {
      throw new RangeError(`TaskQueue ${name} must be an integer in [1, ${max}]`);
    }
    return value;
  }

  private report(error: unknown, context: { operation: string; taskId?: string }): void {
    this.reporter(error, context);
  }

  private notifyStall(reason: TaskQueueStallReason): void {
    if (!this.onStall) return;
    const stats = this.stats;
    try {
      this.onStall({
        reason,
        queued: stats.queued,
        active: stats.active,
        pendingTransitions: stats.pendingTransitions,
        occurredAt: new Date(this.clock()).toISOString(),
      });
    } catch (error) {
      this.report(error, { operation: 'stall-callback' });
    }
  }

  get isShutdown(): boolean {
    return this.shutdownRequested;
  }

  get storageFailure(): TaskQueueStorageFailure | undefined {
    if (this.storageFailureState === null) return undefined;
    return { ...this.storageFailureState, pendingTransitions: this.pendingTransitions.size };
  }

  get isAdmissionPaused(): boolean {
    return this.storageFailureState !== null;
  }

  get pendingTransitionCount(): number {
    return this.pendingTransitions.size;
  }

  get stats(): TaskQueueStats {
    let awaitingPermission = 0;
    for (const run of this.active.values()) {
      if (this.currentRecord(run.taskId)?.status === 'awaiting_permission') {
        awaitingPermission += 1;
      }
    }
    return {
      queued: this.ready.size + this.recoveryIds.size + this.retryTimers.size + this.delayed.size,
      active: this.active.size,
      awaitingPermission,
      retryTimers: this.retryTimers.size,
      delayed: this.delayed.size,
      pendingTransitions: this.pendingTransitions.size,
      storagePaused: this.storageFailureState !== null,
      shutdown: this.shutdownRequested,
    };
  }

  get pendingPermissionCount(): number {
    let count = 0;
    for (const run of this.active.values()) {
      if (run.permissionTimer !== null) count += 1;
    }
    return count;
  }

  getTrackedTask(taskId: string): TaskRecord | undefined {
    return this.currentRecord(taskId);
  }

  getTask(taskId: string): TaskRecord | undefined {
    return this.currentRecord(taskId) ?? this.state?.get(taskId);
  }

  /** Confirmed reads only: pending transitions never leak into visible task state. */
  private currentRecord(taskId: string): TaskRecord | undefined {
    return this.localRecords.get(taskId) ?? this.state?.get(taskId);
  }

  private transitionBase(taskId: string): TaskRecord | undefined {
    return this.pendingTransitions.get(taskId) ?? this.currentRecord(taskId);
  }

  private hasOwner(taskId: string): boolean {
    return (
      this.queuedIds.has(taskId) ||
      this.recoveryIds.has(taskId) ||
      this.active.has(taskId) ||
      this.retryTimers.has(taskId) ||
      this.delayed.has(taskId) ||
      this.pendingTransitions.has(taskId)
    );
  }

  /**
   * Counts every distinct non-terminal task id the queue currently owns. Normal collections are
   * disjoint and counted in O(1); pending transitions are deduplicated only in the rare
   * degraded/reopening path.
   */
  private ownedTaskCount(): number {
    let count =
      this.queuedIds.size +
      this.recoveryIds.size +
      this.active.size +
      this.retryTimers.size +
      this.delayed.size;
    if (this.pendingTransitions.size === 0) return count;
    for (const taskId of this.pendingTransitions.keys()) {
      if (
        this.queuedIds.has(taskId) ||
        this.recoveryIds.has(taskId) ||
        this.active.has(taskId) ||
        this.retryTimers.has(taskId) ||
        this.delayed.has(taskId)
      ) {
        continue;
      }
      count += 1;
    }
    return count;
  }

  async recover(tasks?: readonly TaskRecord[]): Promise<RecoverySummary> {
    if (this.shutdownRequested) {
      throw new Error('Cannot recover a shut down TaskQueue');
    }
    const summary: RecoverySummary = { queued: 0, retried: 0, failed: 0, skipped: 0 };
    const source = tasks ?? this.state?.list() ?? [];
    this.deferringDelayBatch += 1;
    try {
      for (const task of source) await this.recoverTask(task, summary);
    } finally {
      this.deferringDelayBatch -= 1;
    }
    this.drainDelayedTimers();
    await this.pump();
    return summary;
  }

  private async recoverTask(task: TaskRecord, summary: RecoverySummary): Promise<void> {
    if (this.storageFailureState !== null || isTerminal(task.status) || this.hasOwner(task.id)) {
      summary.skipped += 1;
      return;
    }
    const terminal = this.restoreTerminal(task);
    if (terminal) {
      await terminal;
      summary.skipped += 1;
      return;
    }
    if (task.status === 'queued') {
      const outcome = await this.restoreQueuedTask(task);
      summary[outcome] += 1;
      return;
    }
    if (task.status === 'running' || task.status === 'awaiting_permission') {
      const outcome = await this.recoverInterrupted(task);
      summary[outcome] += 1;
      return;
    }
    summary.skipped += 1;
  }

  private restoreTerminal(task: TaskRecord): Promise<void> | undefined {
    const terminal = this.state?.recoverTerminal?.(task);
    if (terminal) return this.finalizeTerminal(terminal);
    return undefined;
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity -- bounded expiry/attempt/delay branches
  private async restoreQueuedTask(task: TaskRecord): Promise<'queued' | 'failed' | 'skipped'> {
    if (this.hasOwner(task.id)) return 'skipped';
    if (this.isExpired(task)) {
      const saved = await this.failRecovered(
        task,
        createLlmErrorEnvelope({
          code: 'llm_timeout',
          message: 'Task deadline expired before recovery',
          retryable: false,
        }),
      );
      return saved ? 'failed' : 'skipped';
    }
    if (task.attempts >= this.maxAttempts) {
      const saved = await this.failRecovered(
        task,
        task.error ??
          createLlmErrorEnvelope({
            code: 'llm_interrupted',
            message: 'Task attempts were exhausted before recovery',
            retryable: false,
          }),
      );
      return saved ? 'failed' : 'skipped';
    }
    const dueMs = nextAttemptMs(task);
    if (dueMs !== null) {
      const deadlineMs = deadlineMsFor(task);
      if (Number.isFinite(deadlineMs) && dueMs >= deadlineMs) {
        const saved = await this.failRecovered(
          task,
          task.error ??
            createLlmErrorEnvelope({
              code: 'llm_timeout',
              message: 'Task deadline expires before the retry is due',
              retryable: false,
            }),
        );
        return saved ? 'failed' : 'skipped';
      }
      if (dueMs > this.clock()) {
        this.deferTask(task.id, dueMs);
        return 'queued';
      }
    }
    this.addRecoveryEligible(task.id);
    return 'queued';
  }

  private async recoverInterrupted(task: TaskRecord): Promise<'retried' | 'failed' | 'skipped'> {
    const prelaunch = this.prelaunchPersistenceFailures.get(task.id);
    const knownPrelaunch =
      task.status === 'running' &&
      prelaunch !== undefined &&
      prelaunch.attempts === task.attempts &&
      prelaunch.startedAt === (task.startedAt ?? null);
    const effectiveAttempts = knownPrelaunch ? Math.max(0, task.attempts - 1) : task.attempts;
    if (!(await this.clearStalePermissions(task.id))) return 'skipped';
    const uncertainToolEffects =
      task.status === 'awaiting_permission' ||
      task.toolCalls.total > 0 ||
      task.permissionSummary.requested > 0 ||
      task.permissionSummary.allowed > 0 ||
      task.permissionSummary.denied > 0 ||
      (!knownPrelaunch && (task.request.chat?.tutor !== undefined || taskMayUseTools(task)));
    if (uncertainToolEffects) {
      const saved = await this.failRecovered(
        task,
        createLlmErrorEnvelope({
          code: 'llm_interrupted',
          message: 'Task was interrupted by a daemon restart after uncertain tool effects',
          retryable: false,
        }),
      );
      return saved ? 'failed' : 'skipped';
    }
    const deadlineMs = deadlineMsFor(task);
    const now = this.clock();
    const deadlineRemains = Number.isFinite(deadlineMs) && now < deadlineMs;
    const attemptsRemain = effectiveAttempts < this.maxAttempts;
    if (!deadlineRemains || !attemptsRemain) {
      const saved = await this.failRecovered(
        task,
        createLlmErrorEnvelope({
          code: 'llm_interrupted',
          message: 'Task was interrupted by a daemon restart',
          retryable: false,
        }),
      );
      return saved ? 'failed' : 'skipped';
    }
    const workspaceId = task.request.workspace?.kind === 'ephemeral' ? null : task.workspaceId;
    const recovered: TaskRecord = {
      ...task,
      status: 'queued',
      attempts: effectiveAttempts,
      startedAt: null,
      finishedAt: null,
      nextAttemptAt: null,
      error: createLlmErrorEnvelope({
        code: 'llm_interrupted',
        message: 'Task was interrupted by a daemon restart and is retried',
        retryable: true,
      }),
      workspaceId,
    };
    try {
      await this.saveRecord(recovered, { operation: 'recovery-save' });
    } catch {
      return 'skipped';
    }
    this.addRecoveryEligible(task.id);
    return 'retried';
  }

  private isExpired(record: TaskRecord): boolean {
    const deadlineMs = deadlineMsFor(record);
    return !Number.isFinite(deadlineMs) || this.clock() >= deadlineMs;
  }

  private async clearStalePermissions(taskId: string): Promise<boolean> {
    if (!this.state?.clearPermissionsForTask) return true;
    try {
      await this.state.clearPermissionsForTask(taskId);
      return true;
    } catch (error) {
      this.recordStorageFailure(error, { operation: 'clear-permissions', taskId }, true);
      return false;
    }
  }

  private async failRecovered(task: TaskRecord, error: LlmErrorEnvelope): Promise<boolean> {
    this.prelaunchPersistenceFailures.delete(task.id);
    const finished: TaskRecord = {
      ...task,
      status: 'failed',
      finishedAt: new Date(this.clock()).toISOString(),
      nextAttemptAt: null,
      error,
    };
    try {
      await this.saveRecord(finished, { operation: 'recovery-save' });
      return true;
    } catch {
      return false;
    }
  }

  private addRecoveryEligible(taskId: string): boolean {
    if (this.shutdownRequested) return false;
    if (this.queuedIds.has(taskId) || this.recoveryIds.has(taskId)) return false;
    if (this.active.has(taskId) || this.retryTimers.has(taskId) || this.delayed.has(taskId)) {
      return false;
    }
    this.recoveryIds.add(taskId);
    this.recoveryQueue.push(taskId);
    return true;
  }

  private removeRecoveryEligible(taskId: string): boolean {
    return this.recoveryIds.delete(taskId);
  }

  private nextEligibleId(): string | undefined {
    const hasReady = this.ready.size > 0;
    const hasRecovery = this.peekRecoveryEligible() !== undefined;
    if (!hasReady && !hasRecovery) return undefined;
    const takeRecovery = hasRecovery && (!hasReady || this.preferRecovery);
    if (takeRecovery) {
      const taskId = this.shiftRecoveryEligible();
      if (taskId !== undefined) {
        this.preferRecovery = false;
        return taskId;
      }
    }
    if (hasReady) {
      const taskId = this.ready.shift();
      if (taskId !== undefined) {
        this.queuedIds.delete(taskId);
        this.preferRecovery = true;
        return taskId;
      }
    }
    const fallback = this.shiftRecoveryEligible();
    if (fallback !== undefined) this.preferRecovery = false;
    return fallback;
  }

  private peekRecoveryEligible(): string | undefined {
    while (this.recoveryHead < this.recoveryQueue.length) {
      const taskId = this.recoveryQueue[this.recoveryHead];
      if (taskId !== undefined && this.recoveryIds.has(taskId)) return taskId;
      this.recoveryHead += 1;
    }
    this.recoveryQueue.length = 0;
    this.recoveryHead = 0;
    return undefined;
  }

  private shiftRecoveryEligible(): string | undefined {
    const taskId = this.peekRecoveryEligible();
    if (taskId === undefined) return undefined;
    this.recoveryHead += 1;
    this.recoveryIds.delete(taskId);
    this.compactRecoveryQueue();
    return taskId;
  }

  private compactRecoveryQueue(): void {
    if (this.recoveryHead < 1024 && this.recoveryHead * 2 < this.recoveryQueue.length) return;
    if (this.recoveryHead >= this.recoveryQueue.length) {
      this.recoveryQueue.length = 0;
      this.recoveryHead = 0;
      return;
    }
    this.recoveryQueue.splice(0, this.recoveryHead);
    this.recoveryHead = 0;
  }

  /** Bounded synchronous capacity reservation so callers persist only accepted tasks. */
  reserveCapacity(
    taskId: string,
  ): { ok: true; reservation: TaskCapacityReservation } | { ok: false; error: LlmErrorEnvelope } {
    if (this.shutdownRequested) {
      return {
        ok: false,
        error: createLlmErrorEnvelope({
          code: 'llm_cancelled',
          message: 'Task queue is shut down',
          retryable: false,
        }),
      };
    }
    const failure = this.storageFailure;
    if (failure !== undefined) return { ok: false, error: this.storageErrorEnvelope(failure) };
    if (this.hasOwner(taskId)) {
      return {
        ok: false,
        error: createLlmErrorEnvelope({
          code: 'conflict',
          message: `Task ${taskId} is already owned by the queue`,
          retryable: false,
        }),
      };
    }
    if (this.capacityReservations.size >= this.queueCapacity || this.ready.isFull) {
      return { ok: false, error: this.queueFullError() };
    }
    if (this.ownedTaskCount() + this.capacityReservations.size >= this.queueCapacity) {
      return { ok: false, error: this.queueFullError() };
    }
    const reservation: TaskCapacityReservation = { taskId };
    this.capacityReservations.add(reservation);
    return { ok: true, reservation };
  }

  releaseCapacityReservation(reservation: TaskCapacityReservation): boolean {
    return this.capacityReservations.delete(reservation);
  }

  private queueFullError(): LlmErrorEnvelope {
    return createLlmErrorEnvelope({
      code: 'queue_full',
      message: `Task queue capacity ${this.queueCapacity} reached`,
      retryable: true,
    });
  }

  enqueue(taskId: string, reservation?: TaskCapacityReservation): EnqueueResult {
    const hasReservation =
      reservation !== undefined &&
      reservation.taskId === taskId &&
      this.capacityReservations.delete(reservation);
    if (this.shutdownRequested) {
      return {
        ok: false,
        error: createLlmErrorEnvelope({
          code: 'llm_cancelled',
          message: 'Task queue is shut down',
          retryable: false,
        }),
      };
    }
    if (!hasReservation) {
      const failure = this.storageFailure;
      if (failure !== undefined) {
        return {
          ok: false,
          error: this.storageErrorEnvelope(failure),
        };
      }
    }
    if (this.hasOwner(taskId)) {
      return { ok: true, deduplicated: true };
    }
    if (!hasReservation) {
      if (
        this.ownedTaskCount() + this.capacityReservations.size >= this.queueCapacity ||
        this.ready.isFull
      ) {
        return {
          ok: false,
          error: this.queueFullError(),
        };
      }
    }
    const record = this.currentRecord(taskId);
    if (!record) {
      return {
        ok: false,
        error: createLlmErrorEnvelope({
          code: 'not_found',
          message: `Task ${taskId} was not found`,
          retryable: false,
        }),
      };
    }
    if (record.status !== 'queued') {
      return {
        ok: false,
        error: createLlmErrorEnvelope({
          code: 'conflict',
          message: `Task ${taskId} is not queued`,
          retryable: false,
        }),
      };
    }
    const dueMs = nextAttemptMs(record);
    if (dueMs !== null && dueMs > this.clock()) {
      this.localRecords.set(taskId, record);
      this.deferTask(taskId, dueMs);
      return { ok: true, deduplicated: false };
    }
    if (!this.ready.push(taskId)) {
      return {
        ok: false,
        error: this.queueFullError(),
      };
    }
    this.localRecords.set(taskId, record);
    this.queuedIds.add(taskId);
    void this.pump().catch((error) => this.report(error, { operation: 'pump', taskId }));
    return { ok: true, deduplicated: false };
  }

  private storageErrorEnvelope(failure: TaskQueueStorageFailure): LlmErrorEnvelope {
    return createLlmErrorEnvelope({
      code: 'llm_unavailable',
      message: `Task storage is unavailable (${failure.operation})`,
      retryable: true,
      details: {
        reason: 'storage_unavailable',
        operation: failure.operation,
        ...(failure.taskId !== undefined ? { taskId: failure.taskId } : {}),
      },
    });
  }

  /** Serialized pump: only one loop drains ready/recovery work at a time. */
  pump(): Promise<void> {
    if (this.shutdownRequested) return Promise.resolve();
    if (this.reopening) {
      this.pumpRequested = true;
      return Promise.resolve();
    }
    if (this.pumping) {
      this.pumpRequested = true;
      return this.pumpChain;
    }
    this.pumping = true;
    const chain = this.pumpLoop()
      .catch((error) => {
        this.notifyStall('pump');
        throw error;
      })
      .finally(() => {
        this.pumping = false;
        if (this.pumpRequested && !this.shutdownRequested && !this.reopening) {
          this.pumpRequested = false;
          void this.pump().catch((error) => this.report(error, { operation: 'pump' }));
        }
      });
    this.pumpChain = chain;
    return chain;
  }

  private async pumpLoop(): Promise<void> {
    do {
      this.pumpRequested = false;
      while (
        !this.shutdownRequested &&
        !this.reopening &&
        !this.admissionsHeld &&
        this.storageFailureState === null &&
        this.active.size < this.concurrency
      ) {
        const taskId = this.nextEligibleId();
        if (taskId === undefined) break;
        await this.launch(taskId);
      }
    } while (this.pumpRequested && !this.shutdownRequested && !this.reopening);
  }

  /** Pauses new launches while recovery drains gateway-side pending writes. */
  holdAdmission(): void {
    this.admissionsHeld = true;
  }

  /** Releases a recovery admission hold and resumes pumping queued work. */
  resumeAdmission(): void {
    if (!this.admissionsHeld) return;
    this.admissionsHeld = false;
    void this.pump().catch((error) => this.report(error, { operation: 'pump' }));
  }

  private launchPreflightError(
    record: TaskRecord,
    nowMs: number,
    resumingPrelaunch: boolean,
  ): LlmErrorEnvelope | undefined {
    const deadlineMs = deadlineMsFor(record);
    if (!Number.isFinite(deadlineMs) || nowMs >= deadlineMs) {
      return createLlmErrorEnvelope({
        code: 'llm_timeout',
        message: 'Task deadline expired before launch',
        retryable: false,
      });
    }
    const attempts = resumingPrelaunch ? Math.max(1, record.attempts) : record.attempts;
    const exhausted = resumingPrelaunch
      ? attempts > this.maxAttempts
      : attempts >= this.maxAttempts;
    if (!exhausted) return undefined;
    return (
      record.error ??
      createLlmErrorEnvelope({
        code: 'llm_interrupted',
        message: 'Task attempts were exhausted before launch',
        retryable: false,
      })
    );
  }

  private async launch(taskId: string): Promise<void> {
    const record = this.currentRecord(taskId);
    if (!record) return;
    const prelaunch = this.prelaunchPersistenceFailures.get(taskId);
    const resumingPrelaunch =
      record.status === 'running' &&
      prelaunch !== undefined &&
      prelaunch.attempts === record.attempts &&
      prelaunch.startedAt === (record.startedAt ?? null);
    if (record.status !== 'queued' && !resumingPrelaunch) return;
    const now = this.clock();
    const block = this.launchPreflightError(record, now, resumingPrelaunch);
    if (block) {
      await this.finalizeTerminal(record, {
        status: 'failed',
        finishedAt: new Date(now).toISOString(),
        nextAttemptAt: null,
        error: block,
      });
      return;
    }
    const deadlineMs = deadlineMsFor(record);
    if (this.active.size >= this.concurrency) {
      this.queuedIds.add(taskId);
      this.ready.push(taskId);
      return;
    }
    const attemptNumber = resumingPrelaunch ? Math.max(1, record.attempts) : record.attempts + 1;
    const startedAt = new Date(now).toISOString();
    const freshWorkspace = record.request.workspace?.kind === 'ephemeral';
    const nextRecord: TaskRecord = {
      ...record,
      status: 'running',
      attempts: attemptNumber,
      startedAt,
      finishedAt: null,
      nextAttemptAt: null,
      error: null,
      ...(freshWorkspace ? { workspaceId: null } : {}),
    };
    const run: ActiveRun = {
      taskId,
      controller: new AbortController(),
      permissionTimer: null,
      permissionDeadlineMs: null,
      permissionRequestId: undefined,
      settled: false,
      startedAt,
    };
    this.active.set(taskId, run);
    try {
      await this.saveRecord(nextRecord, { operation: 'launch-save', retainOnFailure: false });
    } catch {
      this.active.delete(taskId);
      run.controller.abort();
      if (!run.settled && !this.shutdownRequested) {
        this.prelaunchPersistenceFailures.set(taskId, {
          attempts: nextRecord.attempts,
          startedAt: nextRecord.startedAt ?? null,
        });
        this.addRecoveryEligible(taskId);
      }
      return;
    }
    if (run.settled || this.active.get(taskId) !== run) return;
    this.prelaunchPersistenceFailures.delete(taskId);
    const attempt: InFlightAttempt = {
      taskId,
      attempt: attemptNumber,
      startedAtMs: now,
      startedAtIso: startedAt,
      deadlineMs,
      freshWorkspace,
    };
    const context = this.createRunContext(run, attempt);
    const execution = Promise.resolve()
      .then(() => this.runTask(nextRecord, context))
      .then((outcome) => this.handleOutcome(run, outcome))
      .catch((error) => {
        this.report(error, { operation: 'run-task', taskId });
        if (!run.settled) {
          const failure = createLlmErrorEnvelope({
            code: 'internal',
            message: 'Task runner failed unexpectedly',
            retryable: false,
          });
          return this.finishFailed(run, failure);
        }
        return undefined;
      });
    execution.catch((error) => this.report(error, { operation: 'execution', taskId }));
  }

  private createRunContext(run: ActiveRun, attempt: InFlightAttempt): TaskRunContext {
    return {
      taskId: run.taskId,
      attempt: attempt.attempt,
      signal: run.controller.signal,
      update: async (patch) => {
        const base = this.transitionBase(run.taskId);
        if (!base) throw new Error(`Task ${run.taskId} disappeared while running`);
        const activeRun = this.active.get(run.taskId);
        if (activeRun !== run || run.settled) return base;
        const updated: TaskRecord = { ...base, ...patch, id: base.id };
        if (updated.startedAt == null && updated.status !== 'queued') {
          updated.startedAt = attempt.startedAtIso;
        }
        try {
          await this.saveRecord(updated, { operation: 'update-save' });
          return updated;
        } catch {
          if (this.shutdownRequested || run.settled || this.active.get(run.taskId) !== run) {
            return this.transitionBase(run.taskId) ?? updated;
          }
          return this.waitForUpdatePersistence(run, updated);
        }
      },
    };
  }

  private async handleOutcome(run: ActiveRun, outcome: TaskRunOutcome): Promise<void> {
    if (run.settled || this.active.get(run.taskId) !== run) return;
    run.settled = true;
    this.clearPermissionTimer(run);
    const current = this.transitionBase(run.taskId);
    this.active.delete(run.taskId);
    if (!current) {
      this.releaseAndPump();
      return;
    }
    const startedAt = current.startedAt ?? run.startedAt;
    try {
      switch (outcome.kind) {
        case 'done': {
          if (!isTerminal(current.status)) {
            await this.saveRecord(
              {
                ...current,
                ...outcome.update,
                status: 'succeeded',
                startedAt,
                finishedAt: new Date(this.clock()).toISOString(),
                nextAttemptAt: null,
                error: null,
              },
              { operation: 'outcome-save' },
            );
          }
          break;
        }
        case 'cancelled': {
          await this.saveRecord(
            {
              ...current,
              status: 'cancelled',
              startedAt,
              finishedAt: new Date(this.clock()).toISOString(),
              nextAttemptAt: null,
              error: createLlmErrorEnvelope({
                code: 'llm_cancelled',
                message: 'Task was cancelled',
                retryable: false,
              }),
            },
            { operation: 'outcome-save' },
          );
          break;
        }
        case 'failed': {
          await this.saveRecord(
            {
              ...current,
              status: 'failed',
              startedAt,
              finishedAt: new Date(this.clock()).toISOString(),
              nextAttemptAt: null,
              error: outcome.error,
            },
            { operation: 'outcome-save' },
          );
          break;
        }
        case 'retry': {
          await this.handleRetryOutcome(current, outcome, startedAt);
          break;
        }
      }
    } catch {
      // saveRecord already reported the failure and retained the pending transition.
    } finally {
      this.releaseAndPump();
    }
  }

  private async handleRetryOutcome(
    current: TaskRecord,
    outcome: Extract<TaskRunOutcome, { kind: 'retry' }>,
    startedAt: string,
  ): Promise<void> {
    const now = this.clock();
    const deadlineMs = deadlineMsFor(current);
    const delayMs = Math.max(0, Math.floor(outcome.delayMs));
    const dueAtMs = now + delayMs;
    const canRetry =
      current.attempts < this.maxAttempts && Number.isFinite(deadlineMs) && dueAtMs < deadlineMs;
    if (!canRetry) {
      await this.saveRecord(
        {
          ...current,
          status: 'failed',
          startedAt,
          finishedAt: new Date(now).toISOString(),
          nextAttemptAt: null,
          error: outcome.error,
        },
        { operation: 'outcome-save' },
      );
      return;
    }
    const workspaceId =
      current.request.workspace?.kind === 'ephemeral' ? null : current.workspaceId;
    const queued: TaskRecord = {
      ...current,
      status: 'queued',
      startedAt,
      finishedAt: null,
      nextAttemptAt: new Date(dueAtMs).toISOString(),
      error: outcome.error,
      workspaceId,
    };
    await this.saveRecord(queued, { operation: 'retry-save' });
    this.deferTask(current.id, dueAtMs);
  }

  private deferTask(taskId: string, dueAtMs: number): void {
    if (this.shutdownRequested) return;
    // A transition that has not persisted yet owns the task; scheduling it early would leave a
    // timer behind if the pending transition later resolves to cancellation or failure.
    if (this.pendingTransitions.has(taskId)) return;
    const record = this.currentRecord(taskId);
    if (!record || record.status !== 'queued') return;
    if (this.queuedIds.has(taskId) || this.recoveryIds.has(taskId) || this.active.has(taskId)) {
      return;
    }
    if (this.retryTimers.has(taskId)) return;
    this.addDelayed(taskId, dueAtMs);
    if (this.deferringDelayBatch === 0) this.drainDelayedTimers();
  }

  private addDelayed(taskId: string, dueAtMs: number): void {
    const token = ++this.delayedTokenSeq;
    this.delayed.set(taskId, dueAtMs);
    this.delayedTokens.set(taskId, token);
    this.pushDelayedHeap({ taskId, dueAtMs, token });
    if (this.delayedHeap.length > this.delayed.size * 2 + 64) this.rebuildDelayedHeap();
  }

  private removeDelayed(taskId: string): boolean {
    const removed = this.delayed.delete(taskId);
    this.delayedTokens.delete(taskId);
    return removed;
  }

  private pushDelayedHeap(entry: DelayedHeapEntry): void {
    const heap = this.delayedHeap;
    heap.push(entry);
    let index = heap.length - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      const parentEntry = heap[parent];
      if (parentEntry === undefined || !delayedBefore(entry, parentEntry)) break;
      heap[index] = parentEntry;
      heap[parent] = entry;
      index = parent;
    }
  }

  private popDelayedHeap(): void {
    const heap = this.delayedHeap;
    const last = heap.pop();
    if (last === undefined || heap.length === 0) return;
    heap[0] = last;
    let index = 0;
    for (;;) {
      const left = index * 2 + 1;
      if (left >= heap.length) break;
      const right = left + 1;
      let smallest = left;
      const leftEntry = heap[left];
      const rightEntry = right < heap.length ? heap[right] : undefined;
      if (
        rightEntry !== undefined &&
        leftEntry !== undefined &&
        delayedBefore(rightEntry, leftEntry)
      ) {
        smallest = right;
      }
      const current = heap[index];
      const child = heap[smallest];
      if (current === undefined || child === undefined || !delayedBefore(child, current)) break;
      heap[index] = child;
      heap[smallest] = current;
      index = smallest;
    }
  }

  private rebuildDelayedHeap(): void {
    this.delayedHeap.length = 0;
    for (const [taskId, dueAtMs] of this.delayed) {
      const token = this.delayedTokens.get(taskId) ?? ++this.delayedTokenSeq;
      this.delayedTokens.set(taskId, token);
      this.pushDelayedHeap({ taskId, dueAtMs, token });
    }
  }

  private peekValidDelayed(): DelayedHeapEntry | undefined {
    while (this.delayedHeap.length > 0) {
      const top = this.delayedHeap[0];
      if (top !== undefined && this.delayedTokens.get(top.taskId) === top.token) return top;
      this.popDelayedHeap();
    }
    return undefined;
  }

  private shiftValidDelayed(): DelayedHeapEntry | undefined {
    const top = this.peekValidDelayed();
    if (top === undefined) return undefined;
    this.popDelayedHeap();
    this.delayed.delete(top.taskId);
    this.delayedTokens.delete(top.taskId);
    return top;
  }

  private drainDelayedTimers(): void {
    if (this.shutdownRequested) return;
    while (this.retryTimers.size < this.maxRetryTimers) {
      const entry = this.shiftValidDelayed();
      if (entry === undefined) break;
      const { taskId, dueAtMs } = entry;
      if (
        this.queuedIds.has(taskId) ||
        this.recoveryIds.has(taskId) ||
        this.active.has(taskId) ||
        this.retryTimers.has(taskId)
      ) {
        continue;
      }
      const record = this.currentRecord(taskId);
      if (!record || record.status !== 'queued') continue;
      if (dueAtMs <= this.clock()) {
        this.addRecoveryEligible(taskId);
        continue;
      }
      if (!this.scheduleRetryTimer(taskId, dueAtMs)) this.addDelayed(taskId, dueAtMs);
    }
  }

  private scheduleRetryTimer(taskId: string, dueAtMs: number): boolean {
    if (this.shutdownRequested) return false;
    if (!this.retryTimers.has(taskId) && this.retryTimers.size >= this.maxRetryTimers) {
      this.addDelayed(taskId, dueAtMs);
      return false;
    }
    if (this.retryTimers.has(taskId)) this.clearRetryTimer(taskId);
    const delayMs = Math.max(0, dueAtMs - this.clock());
    const handle = this.scheduler.setTimeout(() => {
      this.handleRetryTimer(taskId);
    }, delayMs);
    this.retryTimers.set(taskId, handle);
    return true;
  }

  private handleRetryTimer(taskId: string): void {
    this.retryTimers.delete(taskId);
    if (this.shutdownRequested) return;
    this.drainDelayedTimers();
    const record = this.currentRecord(taskId);
    if (!record || record.status !== 'queued') return;
    if (this.hasOwner(taskId)) return;
    const dueMs = nextAttemptMs(record);
    if (dueMs !== null && dueMs > this.clock()) {
      this.deferTask(taskId, dueMs);
      return;
    }
    this.addRecoveryEligible(taskId);
    this.releaseAndPump();
  }

  private clearRetryTimer(taskId: string): void {
    const handle = this.retryTimers.get(taskId);
    if (handle === undefined) return;
    this.retryTimers.delete(taskId);
    this.scheduler.clearTimeout(handle);
    this.drainDelayedTimers();
  }

  private clearPermissionTimer(run: ActiveRun): void {
    if (run.permissionTimer !== null) {
      this.scheduler.clearTimeout(run.permissionTimer);
      run.permissionTimer = null;
    }
    run.permissionDeadlineMs = null;
  }

  private armPermissionTimer(run: ActiveRun, deadlineMs: number): void {
    if (run.permissionTimer !== null) {
      this.scheduler.clearTimeout(run.permissionTimer);
      run.permissionTimer = null;
    }
    if (run.settled) return;
    run.permissionDeadlineMs = deadlineMs;
    const delayMs = Math.max(1, Math.ceil(deadlineMs - this.clock()));
    run.permissionTimer = this.scheduler.setTimeout(() => {
      run.permissionTimer = null;
      run.permissionDeadlineMs = null;
      void this.handlePermissionTimeout(run).catch((error) =>
        this.report(error, { operation: 'permission-timeout', taskId: run.taskId }),
      );
    }, delayMs);
  }

  private releaseAndPump(): void {
    if (this.shutdownRequested) return;
    void this.pump().catch((error) => this.report(error, { operation: 'pump' }));
  }

  async markAwaitingPermission(
    taskId: string,
    options: { requestId?: string; timeoutMs?: number } = {},
  ): Promise<boolean> {
    const run = this.active.get(taskId);
    if (!run || run.settled) return false;
    const current = this.transitionBase(taskId);
    if (!current) return false;
    if (current.status !== 'running' && current.status !== 'awaiting_permission') return false;
    this.clearPermissionTimer(run);
    run.permissionRequestId = options.requestId;
    const now = this.clock();
    const deadlineMs = deadlineMsFor(current);
    const remaining = Number.isFinite(deadlineMs) ? deadlineMs - now : 0;
    if (remaining <= 0) {
      await this.handlePermissionTimeout(run);
      return false;
    }
    const requestedTimeout = options.timeoutMs ?? this.permissionTimeoutMs;
    const boundedTimeout = Math.max(
      1,
      Math.floor(Math.min(requestedTimeout, this.permissionTimeoutMs, remaining)),
    );
    const permissionDeadlineMs = now + boundedTimeout;
    try {
      await this.saveRecord(
        {
          ...current,
          status: 'awaiting_permission',
          startedAt: current.startedAt ?? run.startedAt,
        },
        { operation: 'permission-save' },
      );
    } catch (error) {
      // A failed durable mark still leaves the active run waiting; keep its timeout bounded.
      if (!run.settled && this.active.get(taskId) === run) {
        this.armPermissionTimer(run, permissionDeadlineMs);
      }
      throw error;
    }
    if (run.settled || this.active.get(taskId) !== run) return false;
    this.armPermissionTimer(run, permissionDeadlineMs);
    return true;
  }

  async resolvePermission(taskId: string): Promise<boolean> {
    const run = this.active.get(taskId);
    if (!run || run.settled) return false;
    const previousDeadlineMs = run.permissionDeadlineMs;
    this.clearPermissionTimer(run);
    const current = this.transitionBase(taskId);
    if (!current) return false;
    if (current.status === 'awaiting_permission') {
      try {
        await this.saveRecord(
          { ...current, status: 'running', startedAt: current.startedAt ?? run.startedAt },
          { operation: 'permission-save' },
        );
      } catch (error) {
        if (previousDeadlineMs !== null && !run.settled && this.active.get(taskId) === run) {
          this.armPermissionTimer(run, previousDeadlineMs);
        }
        throw error;
      }
    }
    run.permissionRequestId = undefined;
    return true;
  }

  private async handlePermissionTimeout(run: ActiveRun): Promise<void> {
    if (run.settled || this.active.get(run.taskId) !== run) return;
    run.settled = true;
    this.clearPermissionTimer(run);
    const current = this.transitionBase(run.taskId);
    const now = this.clock();
    const deadlineMs = current ? deadlineMsFor(current) : NO_DEADLINE;
    const deadlineExpired = !Number.isFinite(deadlineMs) || now >= deadlineMs;
    const error = createLlmErrorEnvelope({
      code: deadlineExpired ? 'llm_timeout' : 'llm_permission_timeout',
      message: deadlineExpired
        ? 'Task deadline expired while waiting for permission'
        : 'Permission request timed out',
      retryable: false,
    });
    this.active.delete(run.taskId);
    run.controller.abort();
    let timedOutRecord: TaskRecord | undefined;
    if (current) {
      timedOutRecord = {
        ...current,
        status: 'failed',
        startedAt: current.startedAt ?? run.startedAt,
        finishedAt: new Date(now).toISOString(),
        nextAttemptAt: null,
        error,
        permissionSummary: {
          ...current.permissionSummary,
          timedOut: current.permissionSummary.timedOut + 1,
        },
      };
      try {
        await this.saveRecord(timedOutRecord, { operation: 'permission-timeout-save' });
      } catch {
        // saveRecord already reported and retained the pending transition.
      }
    }
    if (timedOutRecord && this.onPermissionTimeout) {
      try {
        this.onPermissionTimeout(timedOutRecord, run.permissionRequestId);
      } catch (callbackError) {
        this.report(callbackError, {
          operation: 'permission-timeout-callback',
          taskId: run.taskId,
        });
      }
    }
    this.releaseAndPump();
  }

  async cancel(taskId: string): Promise<boolean> {
    if (this.shutdownRequested || this.cancelling.has(taskId)) return false;
    const pending = this.pendingTransitions.get(taskId);
    if (pending && isTerminal(pending.status)) return false;
    this.cancelling.add(taskId);
    try {
      this.state?.claimCancellation?.(taskId);
      return await this.cancelOwned(taskId);
    } finally {
      this.cancelling.delete(taskId);
    }
  }

  private async cancelOwned(taskId: string): Promise<boolean> {
    this.prelaunchPersistenceFailures.delete(taskId);
    let run: ActiveRun | undefined;
    const clearOwnership = (): boolean => {
      let owned = false;
      if (this.retryTimers.has(taskId)) {
        this.clearRetryTimer(taskId);
        owned = true;
      }
      if (this.removeDelayed(taskId)) owned = true;
      if (this.queuedIds.has(taskId)) {
        this.ready.remove(taskId);
        this.queuedIds.delete(taskId);
        owned = true;
      }
      if (this.removeRecoveryEligible(taskId)) owned = true;
      const activeRun = this.active.get(taskId);
      if (activeRun) {
        activeRun.settled = true;
        this.clearPermissionTimer(activeRun);
        this.active.delete(taskId);
        activeRun.controller.abort();
        run = activeRun;
        owned = true;
      }
      return owned;
    };
    let owned = clearOwnership();
    // Wait for an in-flight transition so cancellation retains already persisted updates.
    const inFlightTransition = this.transitionChains.get(taskId);
    if (inFlightTransition) await inFlightTransition;
    // A completing retry transition may have armed a timer or queue entry while we waited.
    if (clearOwnership()) owned = true;

    const pending = this.pendingTransitions.get(taskId);
    if (pending && isTerminal(pending.status)) return false;
    const current = this.currentRecord(taskId);
    if (!owned && pending === undefined && !(current && !isTerminal(current.status))) {
      return false;
    }

    const base = pending ?? current;
    let settledRecord: TaskRecord | undefined;
    let confirmed = true;
    let applied = false;
    if (base && (pending !== undefined || (current && !isTerminal(current.status)))) {
      const cancelled: TaskRecord = {
        ...base,
        status: 'cancelled',
        startedAt: base.startedAt ?? run?.startedAt ?? null,
        finishedAt: new Date(this.clock()).toISOString(),
        nextAttemptAt: null,
        result: null,
        error: createLlmErrorEnvelope({
          code: 'llm_cancelled',
          message: 'Task was cancelled',
          retryable: false,
        }),
      };
      try {
        await this.saveRecord(cancelled, { operation: 'cancel-save' });
        settledRecord = this.currentRecord(taskId) ?? cancelled;
        applied = true;
      } catch {
        settledRecord = this.transitionBase(taskId) ?? cancelled;
        confirmed = false;
      }
    }
    // A competing retry transition may have armed a timer while cancellation was saving.
    clearOwnership();
    this.settleUpdateWaits(taskId, settledRecord);
    this.releaseAndPump();
    return confirmed && applied;
  }

  async scheduleRetry(taskId: string, delayMs: number): Promise<boolean> {
    if (this.shutdownRequested) return false;
    const record = this.currentRecord(taskId);
    if (!record) return false;
    if (this.hasOwner(taskId)) return false;
    const now = this.clock();
    const deadlineMs = deadlineMsFor(record);
    const boundedDelay = Math.max(0, Math.floor(delayMs));
    const dueAtMs = now + boundedDelay;
    if (!Number.isFinite(deadlineMs) || dueAtMs >= deadlineMs) return false;
    const updated: TaskRecord = {
      ...record,
      status: 'queued',
      finishedAt: null,
      nextAttemptAt: new Date(dueAtMs).toISOString(),
    };
    try {
      await this.saveRecord(updated, { operation: 'retry-save' });
    } catch {
      return false;
    }
    this.deferTask(taskId, dueAtMs);
    return true;
  }

  /**
   * Reconciles pending transitions after storage recovers: reloads durable state, replays or
   * deduplicates unresolved transitions, then reopens launches and admission. Live provider runs
   * are never awaited, so an in-flight update can safely wait for persistence.
   */
  async reopenStorage(): Promise<boolean> {
    if (this.shutdownRequested) return false;
    if (this.reopening) return false;
    this.reopening = true;
    this.reloading = true;
    let success = false;
    try {
      success = await this.reopenStorageLocked();
      return success;
    } finally {
      this.reloading = false;
      this.reopening = false;
      if (success && !this.shutdownRequested) {
        await this.pump().catch((error) => this.report(error, { operation: 'pump' }));
      }
    }
  }

  private async reopenStorageLocked(): Promise<boolean> {
    await this.pumpChain;
    await this.drainTransitionChains();
    if (!(await this.reloadDurableState())) return false;
    if (this.state) this.localRecords.clear();
    if (!(await this.reconcilePendingTransitions())) return false;
    // Admission stays paused while unmanaged durable work is reconciled; only recovery writes
    // are allowed through saveRecord during this window.
    this.reloading = false;
    this.storageReconciling = true;
    try {
      if (!(await this.reconcileUnmanagedTasks())) return false;
    } finally {
      this.storageReconciling = false;
    }
    this.restoreStorageAvailability();
    return this.storageFailureState === null;
  }

  private restoreStorageAvailability(): void {
    const hadFailure = this.storageFailureState !== null;
    this.reloading = false;
    this.storageReconciling = false;
    this.storageFailureState = null;
    if (!hadFailure) return;
    try {
      this.onStorageRecovered?.();
    } catch (error) {
      this.report(error, { operation: 'storage-recovered-callback' });
    }
  }

  private async drainTransitionChains(): Promise<void> {
    while (this.transitionChains.size > 0) {
      await Promise.all([...this.transitionChains.values()]);
    }
  }

  private async reloadDurableState(): Promise<boolean> {
    try {
      if (this.state?.reload) await this.state.reload();
      return true;
    } catch (error) {
      this.recordStorageFailure(error, { operation: 'reconcile-load' }, true);
      return false;
    }
  }

  private async reconcilePendingBatch(): Promise<'failed' | 'progressed' | 'stalled'> {
    let progressed = false;
    for (const taskId of [...this.pendingTransitions.keys()]) {
      const outcome = await this.reconcilePendingTransition(taskId);
      if (outcome === 'failed') return 'failed';
      if (outcome === 'progressed') progressed = true;
    }
    return progressed ? 'progressed' : 'stalled';
  }

  private async reconcilePendingTransitions(): Promise<boolean> {
    for (let round = 0; round < 1024; round += 1) {
      await this.drainTransitionChains();
      if (this.pendingTransitions.size === 0) return true;
      const result = await this.reconcilePendingBatch();
      if (result === 'failed') return false;
      if (result === 'progressed') continue;
      await this.drainTransitionChains();
      break;
    }
    const remaining = this.pendingTransitions.size > 0;
    if (remaining) {
      this.notifyStall('transition-reconcile');
      this.recordStorageFailure(
        new Error('Pending task transitions could not be reconciled'),
        { operation: 'reconcile' },
        true,
      );
    }
    return !remaining;
  }

  private async reconcilePendingTransition(taskId: string): Promise<'progressed' | 'failed'> {
    const latest = this.pendingTransitions.get(taskId);
    if (!latest) return 'progressed';
    if (this.state) {
      const durable = this.state.get(taskId);
      if (durable && recordFingerprint(durable) === recordFingerprint(latest)) {
        if (!(await this.replayTerminalPermissionCleanup(durable))) return 'failed';
        if (this.pendingTransitions.get(taskId) === latest) {
          this.pendingTransitions.delete(taskId);
        }
        this.publishConfirmed(durable);
        return 'progressed';
      }
    }
    let cleanupFailed = false;
    try {
      await this.serializeTransition(taskId, async () => {
        if (this.pendingTransitions.get(taskId) !== latest) return;
        if (this.state) await this.state.save(latest);
        if (!(await this.replayTerminalPermissionCleanup(latest))) {
          cleanupFailed = true;
          return;
        }
        if (this.pendingTransitions.get(taskId) === latest) {
          this.pendingTransitions.delete(taskId);
        }
        this.publishConfirmed(latest);
      });
      return cleanupFailed ? 'failed' : 'progressed';
    } catch (error) {
      this.recordStorageFailure(error, { operation: 'reopen-save', taskId }, true);
      return 'failed';
    }
  }

  private async replayTerminalPermissionCleanup(record: TaskRecord): Promise<boolean> {
    if (!isTerminal(record.status) || !this.state?.clearPermissionsForTask) return true;
    try {
      await this.state.clearPermissionsForTask(record.id);
      return true;
    } catch (error) {
      this.recordStorageFailure(error, { operation: 'clear-permissions', taskId: record.id }, true);
      return false;
    }
  }

  private async reconcileUnmanagedTasks(): Promise<boolean> {
    const source = this.state?.list() ?? [];
    this.deferringDelayBatch += 1;
    try {
      for (const task of source) {
        if (this.storageFailureState !== null && !this.storageReconciling) return false;
        if (isTerminal(task.status)) continue;
        if (this.hasOwner(task.id) || this.active.has(task.id)) continue;
        const terminal = this.restoreTerminal(task);
        if (terminal) {
          await terminal;
        } else if (task.status === 'queued') {
          await this.restoreQueuedTask(task);
        } else if (task.status === 'running' || task.status === 'awaiting_permission') {
          await this.recoverInterrupted(task);
        }
      }
      return this.storageFailureState === null || this.storageReconciling;
    } finally {
      this.deferringDelayBatch -= 1;
      if (
        this.deferringDelayBatch === 0 &&
        (this.storageFailureState === null || this.storageReconciling)
      ) {
        this.drainDelayedTimers();
      }
    }
  }

  private recordStorageFailure(
    error: unknown,
    context: { operation: string; taskId?: string },
    report: boolean,
  ): TaskQueueStorageFailure {
    if (report) this.report(error, context);
    const failureBase: Omit<TaskQueueStorageFailure, 'pendingTransitions'> = {
      state: 'degraded',
      admissionPaused: true,
      reason: 'Task storage is unavailable',
      operation: context.operation,
      ...(context.taskId !== undefined ? { taskId: context.taskId } : {}),
      occurredAt: new Date(this.clock()).toISOString(),
    };
    const previous = this.storageFailureState;
    this.storageFailureState = failureBase;
    this.storageReconciling = false;
    const failure: TaskQueueStorageFailure = {
      ...failureBase,
      pendingTransitions: this.pendingTransitions.size,
    };
    if (
      this.onStorageError &&
      (previous === null ||
        previous.operation !== failure.operation ||
        previous.taskId !== failure.taskId)
    ) {
      try {
        this.onStorageError(failure);
      } catch (callbackError) {
        this.report(callbackError, { operation: 'storage-error-callback', taskId: context.taskId });
      }
    }
    return failure;
  }

  /** Lets the gateway report an out-of-band store write failure (submission or permissions). */
  noteStorageFailure(
    error: unknown,
    context: { operation: string; taskId?: string },
  ): TaskQueueStorageFailure {
    return this.recordStorageFailure(error, context, true);
  }

  private serializeTransition(taskId: string, operation: () => Promise<void>): Promise<void> {
    const previous = this.transitionChains.get(taskId) ?? Promise.resolve();
    const run = previous.then(operation, operation);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.transitionChains.set(taskId, tail);
    void tail.then(() => {
      if (this.transitionChains.get(taskId) === tail) this.transitionChains.delete(taskId);
    });
    return run;
  }

  private async handleUpdateDeadline(run: ActiveRun, expected: TaskRecord): Promise<void> {
    const taskId = run.taskId;
    if (run.settled || this.active.get(taskId) !== run) return;
    run.settled = true;
    this.clearPermissionTimer(run);
    this.active.delete(taskId);
    const base = this.pendingTransitions.get(taskId) ?? expected;
    const failed: TaskRecord = {
      ...base,
      status: 'failed',
      startedAt: base.startedAt ?? run.startedAt,
      finishedAt: new Date(this.clock()).toISOString(),
      nextAttemptAt: null,
      error: createLlmErrorEnvelope({
        code: 'llm_timeout',
        message: 'Task wall-clock deadline exceeded',
        retryable: false,
      }),
    };
    try {
      await this.saveRecord(failed, { operation: 'deadline-save' });
    } catch {
      // saveRecord already retained the failed transition for replay.
    }
    this.settleUpdateWaits(taskId, failed);
    run.controller.abort();
    this.releaseAndPump();
  }

  private waitForUpdatePersistence(run: ActiveRun, expected: TaskRecord): Promise<TaskRecord> {
    const taskId = run.taskId;
    if (this.shutdownRequested || run.settled || this.pendingTransitions.get(taskId) !== expected) {
      return Promise.resolve(this.transitionBase(taskId) ?? expected);
    }
    const deadlineMs = deadlineMsFor(expected);
    const remaining = deadlineMs - this.clock();
    if (Number.isFinite(deadlineMs) && remaining <= 0) {
      return this.handleUpdateDeadline(run, expected).then(
        () => this.transitionBase(taskId) ?? expected,
      );
    }
    return new Promise<TaskRecord>((resolvePromise) => {
      let timer: unknown | null = null;
      let cleaned = false;
      const onAbort = (): void => {
        this.settleUpdateWaits(taskId, this.transitionBase(taskId) ?? expected);
      };
      const cleanup = (): void => {
        if (cleaned) return;
        cleaned = true;
        if (timer !== null) {
          this.scheduler.clearTimeout(timer);
          timer = null;
        }
        run.controller.signal.removeEventListener('abort', onAbort);
      };
      const finish = (record: TaskRecord): void => {
        cleanup();
        resolvePromise(record);
      };
      const wait: PendingUpdateWait = { fallback: expected, resolve: finish, cleanup };
      let waits = this.pendingUpdateWaits.get(taskId);
      if (!waits) {
        waits = new Set();
        this.pendingUpdateWaits.set(taskId, waits);
      }
      waits.add(wait);
      if (run.controller.signal.aborted) {
        onAbort();
        return;
      }
      run.controller.signal.addEventListener('abort', onAbort, { once: true });
      if (Number.isFinite(deadlineMs)) {
        timer = this.scheduler.setTimeout(
          () => {
            timer = null;
            void this.handleUpdateDeadline(run, expected).catch((error) =>
              this.report(error, { operation: 'update-deadline', taskId }),
            );
          },
          Math.max(1, Math.ceil(remaining)),
        );
      }
    });
  }

  private settleUpdateWaits(taskId: string, record?: TaskRecord): void {
    const waits = this.pendingUpdateWaits.get(taskId);
    if (!waits) return;
    this.pendingUpdateWaits.delete(taskId);
    const resolved = record ?? this.transitionBase(taskId);
    for (const wait of waits) {
      wait.cleanup();
      wait.resolve(resolved ?? wait.fallback);
    }
  }

  private saveRecord(record: TaskRecord, options: SaveRecordOptions = {}): Promise<void> {
    const retainOnFailure = options.retainOnFailure !== false;
    const operation = options.operation ?? 'save';
    return this.serializeTransition(record.id, async () => {
      if ((this.storageFailureState !== null && !this.storageReconciling) || this.reloading) {
        if (retainOnFailure) this.pendingTransitions.set(record.id, record);
        else this.pendingTransitions.delete(record.id);
        throw new Error('Task storage is unavailable');
      }
      try {
        if (this.state) await this.state.save(record);
      } catch (error) {
        if (retainOnFailure) this.pendingTransitions.set(record.id, record);
        else this.pendingTransitions.delete(record.id);
        this.recordStorageFailure(error, { operation, taskId: record.id }, true);
        throw error;
      }
      if (this.pendingTransitions.get(record.id) === record) {
        this.pendingTransitions.delete(record.id);
      }
      this.publishConfirmed(record);
    });
  }

  private publishConfirmed(record: TaskRecord): void {
    this.localRecords.set(record.id, record);
    if (isTerminal(record.status)) {
      if (this.state) this.localRecords.delete(record.id);
      else this.trimLocalTerminalRecords();
    }
    this.settleUpdateWaits(record.id, record);
    try {
      this.onStateChange?.(record);
    } catch (error) {
      this.report(error, { operation: 'state-change-callback', taskId: record.id });
    }
  }

  shutdown(): void {
    if (this.shutdownRequested) return;
    this.shutdownRequested = true;
    for (const handle of this.retryTimers.values()) this.scheduler.clearTimeout(handle);
    this.retryTimers.clear();
    this.delayed.clear();
    this.delayedTokens.clear();
    this.delayedHeap.length = 0;
    this.ready.clear();
    this.queuedIds.clear();
    this.recoveryIds.clear();
    this.recoveryQueue.length = 0;
    this.recoveryHead = 0;
    this.capacityReservations.clear();
    this.admissionsHeld = false;
    for (const run of this.active.values()) {
      run.settled = true;
      this.clearPermissionTimer(run);
      run.controller.abort();
    }
    for (const taskId of [...this.pendingUpdateWaits.keys()]) {
      this.settleUpdateWaits(
        taskId,
        this.pendingTransitions.get(taskId) ?? this.currentRecord(taskId),
      );
    }
    this.active.clear();
    this.localRecords.clear();
    this.prelaunchPersistenceFailures.clear();
    this.pumpRequested = false;
  }

  private async finalizeTerminal(record: TaskRecord, patch?: Partial<TaskRecord>): Promise<void> {
    this.prelaunchPersistenceFailures.delete(record.id);
    const updated: TaskRecord = patch ? { ...record, ...patch } : record;
    try {
      await this.saveRecord(updated, { operation: 'finalize-save' });
    } catch {
      // saveRecord already reported and retained the pending transition.
    }
  }

  private async finishFailed(run: ActiveRun, error: LlmErrorEnvelope): Promise<void> {
    if (this.active.get(run.taskId) !== run) return;
    run.settled = true;
    this.clearPermissionTimer(run);
    this.active.delete(run.taskId);
    const current = this.transitionBase(run.taskId);
    if (current) {
      try {
        await this.saveRecord(
          {
            ...current,
            status: 'failed',
            startedAt: current.startedAt ?? run.startedAt,
            finishedAt: new Date(this.clock()).toISOString(),
            nextAttemptAt: null,
            error,
          },
          { operation: 'finish-failed-save' },
        );
      } catch {
        // saveRecord already reported and retained the pending transition.
      }
    }
    this.releaseAndPump();
  }

  private trimLocalTerminalRecords(): void {
    let terminalCount = 0;
    for (const record of this.localRecords.values()) {
      if (isTerminal(record.status)) terminalCount += 1;
    }
    if (terminalCount <= this.maxLocalTerminalRecords) return;
    let toRemove = terminalCount - this.maxLocalTerminalRecords;
    for (const [taskId, record] of [...this.localRecords]) {
      if (toRemove <= 0) break;
      if (isTerminal(record.status)) {
        this.localRecords.delete(taskId);
        toRemove -= 1;
      }
    }
  }
}
