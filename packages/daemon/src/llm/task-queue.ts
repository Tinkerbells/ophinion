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

export interface TaskQueueState {
  get(taskId: string): TaskRecord | undefined;
  list(): readonly TaskRecord[];
  save(record: TaskRecord): Promise<void>;
  clearPermissionsForTask?(taskId: string): Promise<void>;
}

export interface TaskRunContext {
  readonly taskId: string;
  readonly attempt: number;
  readonly signal: AbortSignal;
  update(patch: Partial<TaskRecord>): Promise<TaskRecord>;
}

export type TaskRunOutcome =
  | { kind: 'done' }
  | { kind: 'cancelled' }
  | { kind: 'failed'; error: LlmErrorEnvelope }
  | { kind: 'retry'; error: LlmErrorEnvelope; delayMs: number };

export type TaskQueueRunner = (
  task: TaskRecord,
  context: TaskRunContext,
) => Promise<TaskRunOutcome>;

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
  shutdown: boolean;
}

interface ActiveRun {
  taskId: string;
  controller: AbortController;
  permissionTimer: unknown | null;
  permissionRequestId: string | undefined;
  settled: boolean;
}

interface InFlightAttempt {
  taskId: string;
  attempt: number;
  startedAtMs: number;
  deadlineMs: number;
  freshWorkspace: boolean;
}

const NO_DEADLINE = Number.NaN;

function isTerminal(status: TaskStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

function deadlineMsFor(record: TaskRecord): number {
  const parsed = Date.parse(record.deadlineAt);
  return Number.isFinite(parsed) ? parsed : NO_DEADLINE;
}

/**
 * Bounded task scheduler: FIFO ready ring, concurrency-limited active map, per-task retry and
 * permission timers, serialized pumping, cancellation and restart recovery.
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

  private readonly ready: BoundedRingQueue<string>;
  private readonly queuedIds = new Set<string>();
  private readonly active = new Map<string, ActiveRun>();
  private readonly retryTimers = new Map<string, unknown>();
  private readonly localRecords = new Map<string, TaskRecord>();
  private readonly maxLocalTerminalRecords: number;
  private pumping = false;
  private pumpRequested = false;
  private pumpChain: Promise<void> = Promise.resolve();
  private shutdownRequested = false;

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

  get isShutdown(): boolean {
    return this.shutdownRequested;
  }

  get stats(): TaskQueueStats {
    let awaitingPermission = 0;
    for (const run of this.active.values()) {
      if (this.currentRecord(run.taskId)?.status === 'awaiting_permission') {
        awaitingPermission += 1;
      }
    }
    return {
      queued: this.ready.size,
      active: this.active.size,
      awaitingPermission,
      retryTimers: this.retryTimers.size,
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

  private currentRecord(taskId: string): TaskRecord | undefined {
    return this.localRecords.get(taskId) ?? this.state?.get(taskId);
  }

  async recover(tasks?: readonly TaskRecord[]): Promise<RecoverySummary> {
    if (this.shutdownRequested) {
      throw new Error('Cannot recover a shut down TaskQueue');
    }
    const summary: RecoverySummary = { queued: 0, retried: 0, failed: 0, skipped: 0 };
    const source = tasks ?? this.state?.list() ?? [];
    for (const task of source) {
      if (task.status === 'queued') {
        await this.recoverQueued(task, summary);
      } else if (task.status === 'running' || task.status === 'awaiting_permission') {
        await this.recoverInterrupted(task, summary);
      } else {
        summary.skipped += 1;
      }
    }
    await this.pump();
    return summary;
  }

  private async recoverQueued(task: TaskRecord, summary: RecoverySummary): Promise<void> {
    if (this.ready.isFull) {
      await this.failRecovered(task, 'queue_full', 'Task queue was full during recovery');
      summary.failed += 1;
      return;
    }
    if (this.isExpired(task)) {
      await this.failRecovered(task, 'llm_timeout', 'Task deadline expired before recovery');
      summary.failed += 1;
      return;
    }
    if (this.queuedIds.has(task.id) || this.active.has(task.id)) {
      summary.skipped += 1;
      return;
    }
    this.localRecords.set(task.id, task);
    this.queuedIds.add(task.id);
    this.ready.push(task.id);
    summary.queued += 1;
  }

  private async recoverInterrupted(task: TaskRecord, summary: RecoverySummary): Promise<void> {
    await this.clearStalePermissions(task.id);
    const deadlineMs = deadlineMsFor(task);
    const now = this.clock();
    const deadlineRemains = Number.isFinite(deadlineMs) && now < deadlineMs;
    const attemptsRemain = task.attempts < this.maxAttempts;
    if (!deadlineRemains || !attemptsRemain || this.ready.isFull) {
      await this.failRecovered(task, 'llm_interrupted', 'Task was interrupted by a daemon restart');
      summary.failed += 1;
      return;
    }
    const workspaceId = task.request.workspace?.kind === 'ephemeral' ? null : task.workspaceId;
    const recovered: TaskRecord = {
      ...task,
      status: 'queued',
      startedAt: null,
      finishedAt: null,
      error: createLlmErrorEnvelope({
        code: 'llm_interrupted',
        message: 'Task was interrupted by a daemon restart and is retried',
        retryable: true,
      }),
      workspaceId,
    };
    await this.saveRecord(recovered);
    this.queuedIds.add(task.id);
    this.ready.push(task.id);
    summary.retried += 1;
  }

  private isExpired(record: TaskRecord): boolean {
    const deadlineMs = deadlineMsFor(record);
    return !Number.isFinite(deadlineMs) || this.clock() >= deadlineMs;
  }

  private async clearStalePermissions(taskId: string): Promise<void> {
    if (!this.state?.clearPermissionsForTask) return;
    try {
      await this.state.clearPermissionsForTask(taskId);
    } catch (error) {
      this.report(error, { operation: 'clear-permissions', taskId });
    }
  }

  private async failRecovered(
    task: TaskRecord,
    code: 'queue_full' | 'llm_timeout' | 'llm_interrupted',
    message: string,
  ): Promise<void> {
    const fixedMessages: Record<'queue_full' | 'llm_timeout', string> = {
      queue_full: 'Task queue was full during recovery',
      llm_timeout: 'Task deadline expired before recovery',
    };
    let messageToUse = message;
    if (code !== 'llm_interrupted') messageToUse = fixedMessages[code];
    const finished: TaskRecord = {
      ...task,
      status: 'failed',
      finishedAt: new Date(this.clock()).toISOString(),
      error: createLlmErrorEnvelope({ code, message: messageToUse, retryable: false }),
    };
    await this.saveRecord(finished).catch((error) => {
      this.report(error, { operation: 'recovery-save', taskId: task.id });
    });
  }

  enqueue(taskId: string): EnqueueResult {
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
    if (this.queuedIds.has(taskId) || this.active.has(taskId) || this.retryTimers.has(taskId)) {
      return { ok: true, deduplicated: true };
    }
    if (this.ready.isFull) {
      return {
        ok: false,
        error: createLlmErrorEnvelope({
          code: 'queue_full',
          message: `Task queue capacity ${this.queueCapacity} reached`,
          retryable: true,
        }),
      };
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
    if (!this.ready.push(taskId)) {
      return {
        ok: false,
        error: createLlmErrorEnvelope({
          code: 'queue_full',
          message: `Task queue capacity ${this.queueCapacity} reached`,
          retryable: true,
        }),
      };
    }
    this.localRecords.set(taskId, record);
    this.queuedIds.add(taskId);
    void this.pump().catch((error) => this.report(error, { operation: 'pump', taskId }));
    return { ok: true, deduplicated: false };
  }

  /** Serialized pump: only one loop drains the ready ring at a time. */
  pump(): Promise<void> {
    if (this.shutdownRequested) return Promise.resolve();
    if (this.pumping) {
      this.pumpRequested = true;
      return this.pumpChain;
    }
    this.pumping = true;
    const chain = this.pumpLoop().finally(() => {
      this.pumping = false;
      if (this.pumpRequested && !this.shutdownRequested) {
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
        this.active.size < this.concurrency &&
        this.ready.size > 0
      ) {
        const taskId = this.ready.shift();
        if (taskId === undefined) break;
        this.queuedIds.delete(taskId);
        await this.launch(taskId);
      }
    } while (this.pumpRequested && !this.shutdownRequested);
  }

  private async launch(taskId: string): Promise<void> {
    const record = this.currentRecord(taskId);
    if (!record || record.status !== 'queued') return;
    const now = this.clock();
    const deadlineMs = deadlineMsFor(record);
    if (!Number.isFinite(deadlineMs) || now >= deadlineMs) {
      await this.finalizeTerminal(record, {
        status: 'failed',
        finishedAt: new Date(now).toISOString(),
        error: createLlmErrorEnvelope({
          code: 'llm_timeout',
          message: 'Task deadline expired before launch',
          retryable: false,
        }),
      });
      return;
    }
    if (this.active.size >= this.concurrency) {
      this.queuedIds.add(taskId);
      this.ready.push(taskId);
      return;
    }
    const attemptNumber = record.attempts + 1;
    const freshWorkspace = record.request.workspace?.kind === 'ephemeral';
    const nextRecord: TaskRecord = {
      ...record,
      status: 'running',
      attempts: attemptNumber,
      startedAt: new Date(now).toISOString(),
      finishedAt: null,
      error: null,
      ...(freshWorkspace ? { workspaceId: null } : {}),
    };
    const run: ActiveRun = {
      taskId,
      controller: new AbortController(),
      permissionTimer: null,
      permissionRequestId: undefined,
      settled: false,
    };
    this.active.set(taskId, run);
    try {
      await this.saveRecord(nextRecord);
    } catch (error) {
      this.report(error, { operation: 'launch-save', taskId });
      this.active.delete(taskId);
      run.controller.abort();
      return;
    }
    const attempt: InFlightAttempt = {
      taskId,
      attempt: attemptNumber,
      startedAtMs: now,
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
        const current = this.currentRecord(run.taskId);
        if (!current) throw new Error(`Task ${run.taskId} disappeared while running`);
        const activeRun = this.active.get(run.taskId);
        if (activeRun !== run || run.settled) return current;
        const updated: TaskRecord = { ...current, ...patch, id: current.id };
        await this.saveRecord(updated);
        return updated;
      },
    };
  }

  private async handleOutcome(run: ActiveRun, outcome: TaskRunOutcome): Promise<void> {
    if (run.settled || this.active.get(run.taskId) !== run) return;
    run.settled = true;
    this.clearPermissionTimer(run);
    const current = this.currentRecord(run.taskId);
    this.active.delete(run.taskId);
    if (!current) {
      this.releaseAndPump();
      return;
    }
    try {
      switch (outcome.kind) {
        case 'done': {
          if (!isTerminal(current.status)) {
            await this.saveRecord({
              ...current,
              status: 'succeeded',
              finishedAt: new Date(this.clock()).toISOString(),
              error: null,
            });
          }
          break;
        }
        case 'cancelled': {
          await this.saveRecord({
            ...current,
            status: 'cancelled',
            finishedAt: new Date(this.clock()).toISOString(),
            error: createLlmErrorEnvelope({
              code: 'llm_cancelled',
              message: 'Task was cancelled',
              retryable: false,
            }),
          });
          break;
        }
        case 'failed': {
          await this.saveRecord({
            ...current,
            status: 'failed',
            finishedAt: new Date(this.clock()).toISOString(),
            error: outcome.error,
          });
          break;
        }
        case 'retry': {
          await this.handleRetryOutcome(current, outcome);
          break;
        }
      }
    } catch (error) {
      this.report(error, { operation: 'outcome-save', taskId: run.taskId });
    } finally {
      this.releaseAndPump();
    }
  }

  private async handleRetryOutcome(
    current: TaskRecord,
    outcome: Extract<TaskRunOutcome, { kind: 'retry' }>,
  ): Promise<void> {
    const now = this.clock();
    const deadlineMs = deadlineMsFor(current);
    const delayMs = Math.max(0, Math.floor(outcome.delayMs));
    const canRetry =
      current.attempts < this.maxAttempts &&
      Number.isFinite(deadlineMs) &&
      now + delayMs < deadlineMs &&
      (this.retryTimers.has(current.id) || this.retryTimers.size < this.maxRetryTimers);
    if (!canRetry) {
      await this.saveRecord({
        ...current,
        status: 'failed',
        finishedAt: new Date(now).toISOString(),
        error: outcome.error,
      });
      return;
    }
    const workspaceId =
      current.request.workspace?.kind === 'ephemeral' ? null : current.workspaceId;
    const queued: TaskRecord = {
      ...current,
      status: 'queued',
      finishedAt: null,
      error: outcome.error,
      workspaceId,
    };
    await this.saveRecord(queued);
    const scheduled = this.scheduleRetryTimer(current.id, delayMs);
    if (!scheduled) {
      await this.saveRecord({
        ...queued,
        status: 'failed',
        finishedAt: new Date(now).toISOString(),
        error: outcome.error,
      });
    }
  }

  private scheduleRetryTimer(taskId: string, delayMs: number): boolean {
    if (this.shutdownRequested) return false;
    if (!this.retryTimers.has(taskId) && this.retryTimers.size >= this.maxRetryTimers) {
      return false;
    }
    if (this.retryTimers.has(taskId)) this.clearRetryTimer(taskId);
    const handle = this.scheduler.setTimeout(() => {
      this.retryTimers.delete(taskId);
      if (this.shutdownRequested) return;
      const result = this.enqueue(taskId);
      if (!result.ok && result.error) {
        const record = this.currentRecord(taskId);
        if (record && record.status === 'queued') {
          void this.finalizeTerminal(record, {
            status: 'failed',
            finishedAt: new Date(this.clock()).toISOString(),
            error: result.error,
          }).catch((error) => this.report(error, { operation: 'retry-enqueue', taskId }));
        }
      }
    }, delayMs);
    this.retryTimers.set(taskId, handle);
    return true;
  }

  private clearRetryTimer(taskId: string): void {
    const handle = this.retryTimers.get(taskId);
    if (handle === undefined) return;
    this.retryTimers.delete(taskId);
    this.scheduler.clearTimeout(handle);
  }

  private clearPermissionTimer(run: ActiveRun): void {
    if (run.permissionTimer === null) return;
    this.scheduler.clearTimeout(run.permissionTimer);
    run.permissionTimer = null;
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
    const current = this.currentRecord(taskId);
    if (!current) return false;
    if (current.status !== 'running' && current.status !== 'awaiting_permission') return false;
    this.clearPermissionTimer(run);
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
    await this.saveRecord({ ...current, status: 'awaiting_permission' });
    run.permissionRequestId = options.requestId;
    run.permissionTimer = this.scheduler.setTimeout(() => {
      run.permissionTimer = null;
      void this.handlePermissionTimeout(run).catch((error) =>
        this.report(error, { operation: 'permission-timeout', taskId }),
      );
    }, boundedTimeout);
    return true;
  }

  async resolvePermission(taskId: string): Promise<boolean> {
    const run = this.active.get(taskId);
    if (!run || run.settled) return false;
    this.clearPermissionTimer(run);
    run.permissionRequestId = undefined;
    const current = this.currentRecord(taskId);
    if (!current) return false;
    if (current.status === 'awaiting_permission') {
      await this.saveRecord({ ...current, status: 'running' });
    }
    return true;
  }

  private async handlePermissionTimeout(run: ActiveRun): Promise<void> {
    if (run.settled || this.active.get(run.taskId) !== run) return;
    run.settled = true;
    this.clearPermissionTimer(run);
    const current = this.currentRecord(run.taskId);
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
        finishedAt: new Date(now).toISOString(),
        error,
        permissionSummary: {
          ...current.permissionSummary,
          timedOut: current.permissionSummary.timedOut + 1,
        },
      };
      try {
        await this.saveRecord(timedOutRecord);
      } catch (saveError) {
        this.report(saveError, { operation: 'permission-timeout-save', taskId: run.taskId });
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
    if (this.shutdownRequested) return false;

    const hadRetryTimer = this.retryTimers.has(taskId);
    if (hadRetryTimer) {
      this.clearRetryTimer(taskId);
    }
    const wasQueued = this.queuedIds.has(taskId);
    if (wasQueued) {
      this.ready.remove(taskId);
      this.queuedIds.delete(taskId);
    }
    const run = this.active.get(taskId);
    if (run) {
      run.settled = true;
      this.clearPermissionTimer(run);
      this.active.delete(taskId);
      run.controller.abort();
    }
    if (!wasQueued && !run && !hadRetryTimer) return false;

    const current = this.currentRecord(taskId);
    if (current && !isTerminal(current.status)) {
      const cancelled: TaskRecord = {
        ...current,
        status: 'cancelled',
        finishedAt: new Date(this.clock()).toISOString(),
        error: createLlmErrorEnvelope({
          code: 'llm_cancelled',
          message: 'Task was cancelled',
          retryable: false,
        }),
      };
      await this.saveRecord(cancelled);
    }
    this.releaseAndPump();
    return true;
  }

  async scheduleRetry(taskId: string, delayMs: number): Promise<boolean> {
    if (this.shutdownRequested) return false;
    const record = this.currentRecord(taskId);
    if (!record) return false;
    if (this.active.has(taskId) || this.queuedIds.has(taskId) || this.retryTimers.has(taskId)) {
      return false;
    }
    const now = this.clock();
    const deadlineMs = deadlineMsFor(record);
    if (!Number.isFinite(deadlineMs) || now + Math.max(0, delayMs) >= deadlineMs) return false;
    if (!this.scheduleRetryTimer(taskId, Math.max(0, Math.floor(delayMs)))) return false;
    return true;
  }

  shutdown(): void {
    if (this.shutdownRequested) return;
    this.shutdownRequested = true;
    for (const handle of this.retryTimers.values()) this.scheduler.clearTimeout(handle);
    this.retryTimers.clear();
    this.ready.clear();
    this.queuedIds.clear();
    for (const run of this.active.values()) {
      run.settled = true;
      this.clearPermissionTimer(run);
      run.controller.abort();
    }
    this.active.clear();
    this.localRecords.clear();
    this.pumpRequested = false;
  }

  private async finalizeTerminal(record: TaskRecord, patch: Partial<TaskRecord>): Promise<void> {
    const updated: TaskRecord = { ...record, ...patch };
    await this.saveRecord(updated).catch((error) => {
      this.report(error, { operation: 'finalize-save', taskId: record.id });
    });
  }

  private async finishFailed(run: ActiveRun, error: LlmErrorEnvelope): Promise<void> {
    if (this.active.get(run.taskId) !== run) return;
    run.settled = true;
    this.clearPermissionTimer(run);
    this.active.delete(run.taskId);
    const current = this.currentRecord(run.taskId);
    if (current) {
      await this.saveRecord({
        ...current,
        status: 'failed',
        finishedAt: new Date(this.clock()).toISOString(),
        error,
      }).catch((saveError) => {
        this.report(saveError, { operation: 'finish-failed-save', taskId: run.taskId });
      });
    }
    this.releaseAndPump();
  }

  private async saveRecord(record: TaskRecord): Promise<void> {
    this.localRecords.set(record.id, record);
    if (this.state) {
      try {
        await this.state.save(record);
      } catch (error) {
        this.report(error, { operation: 'save', taskId: record.id });
        throw error;
      }
    }
    this.onStateChange?.(record);
    if (isTerminal(record.status)) {
      if (this.state) {
        this.localRecords.delete(record.id);
      } else {
        this.trimLocalTerminalRecords();
      }
    }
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
