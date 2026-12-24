import type { LlmErrorEnvelope, WorkspaceSpec } from '@ophinion/protocol/llm/descriptor';

export const DEFAULT_RETRY_MAX_ATTEMPTS = 3;
export const MAX_RETRY_ATTEMPTS = 16;
export const DEFAULT_RETRY_INITIAL_BACKOFF_MS = 1000;
export const DEFAULT_RETRY_MULTIPLIER = 2;
export const DEFAULT_RETRY_MAX_BACKOFF_MS = 30_000;
export const MAX_RETRY_BACKOFF_MS = 600_000;
export const DEFAULT_RETRY_JITTER_RATIO = 0.2;

const TRANSIENT_DOMAIN_CODES = [
  'transport',
  'network',
  'http_5xx',
  'upstream_5xx',
  'upstream_unavailable',
  'econnreset',
  'econnrefused',
  'etimedout',
] as const;

export interface RetryScheduler {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

const realScheduler: RetryScheduler = {
  setTimeout(callback, delayMs) {
    const timer = setTimeout(callback, delayMs);
    timer.unref?.();
    return timer;
  },
  clearTimeout(handle) {
    clearTimeout(handle as NodeJS.Timeout);
  },
};

export interface RetryPolicyOptions {
  maxAttempts?: number;
  initialBackoffMs?: number;
  multiplier?: number;
  maxBackoffMs?: number;
  jitterRatio?: number;
  clock?: () => number;
  scheduler?: RetryScheduler;
  random?: () => number;
  jitter?: (delayMs: number, context: { attempt: number; random: () => number }) => number;
}

export interface TransientClassificationOptions {
  /** Wall time remaining before the task deadline; llm_timeout retries only when positive. */
  deadlineRemainingMs?: number;
  transport?: boolean;
  httpStatus?: number;
}

export type WorkspaceRetryMode = 'none' | 'ephemeral' | 'shared';

export interface RetryDecisionInput {
  error: LlmErrorEnvelope;
  attemptsMade: number;
  deadlineAt: string;
  now?: number;
  outputEmitted?: boolean;
  toolCalled?: boolean;
  permissionInterrupted?: boolean;
  permissionRequested?: boolean;
  hasFallback?: boolean;
  workspace?: WorkspaceSpec;
}

export type RetryStopReason =
  | 'non_transient'
  | 'deadline_exceeded'
  | 'attempts_exhausted'
  | 'backoff_exceeds_deadline'
  | 'side_effect'
  | 'no_fallback';

export interface RetryRetryDecision {
  action: 'retry';
  delayMs: number;
  nextAttempt: number;
  workspaceMode: WorkspaceRetryMode;
  freshWorkspace: boolean;
  replayTools: false;
  replayPermissions: false;
  error: LlmErrorEnvelope;
}

export interface RetryFallbackDecision {
  action: 'fallback';
  reason: 'attempts_exhausted' | 'backoff_exceeds_deadline';
  workspaceMode: WorkspaceRetryMode;
  freshWorkspace: boolean;
  replayTools: false;
  replayPermissions: false;
  error: LlmErrorEnvelope;
}

export interface RetryStopDecision {
  action: 'stop';
  reason: RetryStopReason;
  error: LlmErrorEnvelope;
}

export type RetryDecision = RetryRetryDecision | RetryFallbackDecision | RetryStopDecision;

export function isTransientHttpStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

/**
 * Classifies only retryable failures: rate limits, unavailable/transport/5xx, interrupted tasks,
 * and timeout errors when the task deadline still has room.
 */
export function isTransientFailure(
  error: LlmErrorEnvelope,
  options: TransientClassificationOptions = {},
): boolean {
  if (error.retryable === false) return false;
  if (error.code === 'llm_rate_limited') return true;
  if (error.code === 'llm_unavailable') return true;
  if (error.code === 'llm_interrupted') return true;
  if (error.code === 'llm_timeout') {
    return (options.deadlineRemainingMs ?? 0) > 0;
  }
  if (options.transport === true) return true;
  if (options.httpStatus !== undefined && isTransientHttpStatus(options.httpStatus)) return true;
  if (error.domainCode !== undefined) {
    return (TRANSIENT_DOMAIN_CODES as readonly string[]).includes(error.domainCode);
  }
  return false;
}

export function workspaceRetryMode(workspace?: WorkspaceSpec): WorkspaceRetryMode {
  if (!workspace) return 'none';
  return workspace.kind === 'shared' ? 'shared' : 'ephemeral';
}

export function isRetryableWorkspaceFresh(workspace?: WorkspaceSpec): boolean {
  return workspaceRetryMode(workspace) !== 'shared';
}

export class RetryController {
  private readonly maxAttempts: number;
  private readonly initialBackoffMs: number;
  private readonly multiplier: number;
  private readonly maxBackoffMs: number;
  private readonly jitterRatio: number;
  private readonly clock: () => number;
  private readonly scheduler: RetryScheduler;
  private readonly random: () => number;
  private readonly jitter: (
    delayMs: number,
    context: { attempt: number; random: () => number },
  ) => number;

  constructor(options: RetryPolicyOptions = {}) {
    const maxAttempts = options.maxAttempts ?? DEFAULT_RETRY_MAX_ATTEMPTS;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_RETRY_ATTEMPTS) {
      throw new RangeError(`Retry maxAttempts must be an integer in [1, ${MAX_RETRY_ATTEMPTS}]`);
    }
    this.maxAttempts = maxAttempts;
    const initialBackoffMs = options.initialBackoffMs ?? DEFAULT_RETRY_INITIAL_BACKOFF_MS;
    if (!Number.isFinite(initialBackoffMs) || initialBackoffMs < 0) {
      throw new RangeError('Retry initialBackoffMs must be non-negative and finite');
    }
    this.initialBackoffMs = initialBackoffMs;
    const multiplier = options.multiplier ?? DEFAULT_RETRY_MULTIPLIER;
    if (!Number.isFinite(multiplier) || multiplier < 1 || multiplier > 16) {
      throw new RangeError('Retry multiplier must be in [1, 16]');
    }
    this.multiplier = multiplier;
    const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_RETRY_MAX_BACKOFF_MS;
    if (!Number.isFinite(maxBackoffMs) || maxBackoffMs < 0 || maxBackoffMs > MAX_RETRY_BACKOFF_MS) {
      throw new RangeError('Retry maxBackoffMs is out of bounds');
    }
    this.maxBackoffMs = maxBackoffMs;
    const jitterRatio = options.jitterRatio ?? DEFAULT_RETRY_JITTER_RATIO;
    if (!Number.isFinite(jitterRatio) || jitterRatio < 0 || jitterRatio > 1) {
      throw new RangeError('Retry jitterRatio must be in [0, 1]');
    }
    this.jitterRatio = jitterRatio;
    this.clock = options.clock ?? Date.now;
    this.scheduler = options.scheduler ?? realScheduler;
    this.random = options.random ?? Math.random;
    this.jitter =
      options.jitter ??
      ((delayMs, { random }) => {
        const factor = 1 + (random() * 2 - 1) * this.jitterRatio;
        return delayMs * factor;
      });
  }

  get attemptsLimit(): number {
    return this.maxAttempts;
  }

  delayForAttempt(attemptsMade: number): number {
    if (!Number.isInteger(attemptsMade) || attemptsMade < 1) {
      throw new RangeError('attemptsMade must be a positive integer');
    }
    const exponent = Math.max(0, attemptsMade - 1);
    const base = Math.min(this.maxBackoffMs, this.initialBackoffMs * this.multiplier ** exponent);
    const jittered = this.jitter(base, { attempt: attemptsMade, random: this.random });
    if (!Number.isFinite(jittered)) return this.maxBackoffMs;
    return Math.max(0, Math.min(this.maxBackoffMs, Math.round(jittered)));
  }

  classify(error: LlmErrorEnvelope, options: TransientClassificationOptions = {}): boolean {
    return isTransientFailure(error, options);
  }

  decide(input: RetryDecisionInput): RetryDecision {
    if (!Number.isInteger(input.attemptsMade) || input.attemptsMade < 1) {
      throw new RangeError('attemptsMade must be a positive integer');
    }
    const nowMs = input.now ?? this.clock();
    const deadlineMs = Date.parse(input.deadlineAt);
    if (!Number.isFinite(deadlineMs)) {
      throw new RangeError('deadlineAt must be a valid ISO timestamp');
    }
    const remainingMs = Math.max(0, deadlineMs - nowMs);
    const mode = workspaceRetryMode(input.workspace);
    const freshWorkspace = isRetryableWorkspaceFresh(input.workspace);

    if (remainingMs <= 0) {
      return { action: 'stop', reason: 'deadline_exceeded', error: input.error };
    }
    if (!isTransientFailure(input.error, { deadlineRemainingMs: remainingMs })) {
      return { action: 'stop', reason: 'non_transient', error: input.error };
    }

    if (input.attemptsMade < this.maxAttempts) {
      const delayMs = this.delayForAttempt(input.attemptsMade);
      if (delayMs < remainingMs) {
        return {
          action: 'retry',
          delayMs,
          nextAttempt: input.attemptsMade + 1,
          workspaceMode: mode,
          freshWorkspace,
          replayTools: false,
          replayPermissions: false,
          error: input.error,
        };
      }
      if (input.hasFallback && !this.hasBlockingSideEffect(input) && remainingMs > 0) {
        return {
          action: 'fallback',
          reason: 'backoff_exceeds_deadline',
          workspaceMode: mode,
          freshWorkspace,
          replayTools: false,
          replayPermissions: false,
          error: input.error,
        };
      }
      return { action: 'stop', reason: 'backoff_exceeds_deadline', error: input.error };
    }

    if (input.hasFallback) {
      if (this.hasBlockingSideEffect(input)) {
        return { action: 'stop', reason: 'side_effect', error: input.error };
      }
      return {
        action: 'fallback',
        reason: 'attempts_exhausted',
        workspaceMode: mode,
        freshWorkspace,
        replayTools: false,
        replayPermissions: false,
        error: input.error,
      };
    }
    return { action: 'stop', reason: 'attempts_exhausted', error: input.error };
  }

  private hasBlockingSideEffect(input: RetryDecisionInput): boolean {
    return (
      input.outputEmitted === true ||
      input.toolCalled === true ||
      input.permissionInterrupted === true ||
      input.permissionRequested === true
    );
  }

  /**
   * Schedules a timer through the injected scheduler. Returns a cancel function; the caller owns
   * timer bounds (TaskQueue keeps the bounded retry timer map).
   */
  scheduleRetry(
    decision: RetryRetryDecision,
    callback: () => void,
    signal?: AbortSignal,
  ): () => void {
    if (signal?.aborted) return () => undefined;
    const handle = this.scheduler.setTimeout(() => {
      if (signal?.aborted) return;
      callback();
    }, decision.delayMs);
    let cancelled = false;
    const onAbort = (): void => {
      if (cancelled) return;
      cancelled = true;
      this.scheduler.clearTimeout(handle);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    return () => {
      if (cancelled) return;
      cancelled = true;
      this.scheduler.clearTimeout(handle);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
  }
}

export function createRetryController(options?: RetryPolicyOptions): RetryController {
  return new RetryController(options);
}
