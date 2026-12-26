// Client-side task routes, polling and cancellation for daemon LLM tasks. No provider or model
// requests happen here; all work goes through the `llm.settings.request` command surface.

import {
  LLM_ID_MAX_LENGTH,
  LLM_MODEL_ID_MAX_LENGTH,
  type TaskRecord,
  type TaskResult,
  type TaskRoute,
  type TaskStatus,
  type TaskSubmitRequest,
  type TaskSubmitResponse,
} from '@ophinion/protocol/llm';
import { LlmSettingsError } from './errors.js';
import { parseTaskQueryResult, parseTaskSubmitResult } from './validation.js';

export const LLM_ROUTE_ID_SEPARATOR = '/';
/**
 * Upper bound for an encoded route id: `encodeURIComponent` expands one config-id code unit to
 * at most 9 characters, plus the separator and the maximum model id.
 */
export const LLM_ROUTE_ID_MAX_LENGTH = LLM_ID_MAX_LENGTH * 9 + 1 + LLM_MODEL_ID_MAX_LENGTH;

export const DEFAULT_LLM_TASK_POLL_INITIAL_MS = 250;
export const DEFAULT_LLM_TASK_POLL_MAX_MS = 1_000;
export const DEFAULT_LLM_TASK_POLL_FACTOR = 2;

export interface LlmTaskClient {
  getTask(taskId: string): Promise<{ task: TaskRecord }>;
  /** Generic cancellation omits `chatStop`; explicit chat Stop passes `true`. */
  cancelTask(
    taskId: string,
    chatStop?: boolean,
  ): Promise<{ taskId: string; status: TaskStatus; cancelled: boolean }>;
}

export interface LlmTaskSubmitClient extends LlmTaskClient {
  submitTask(request: TaskSubmitRequest): Promise<TaskSubmitResponse>;
}

export interface LlmTaskPollBackoff {
  readonly initialMs?: number;
  readonly maxMs?: number;
  readonly factor?: number;
}

export interface LlmTaskWaitOptions {
  /** Aborting sends one best-effort `cancelTask` and rejects with `llm_cancelled`. */
  signal?: AbortSignal;
  /** Absolute deadline as an ISO timestamp; defaults to the task record's `deadlineAt`. */
  deadlineAt?: string;
  backoff?: LlmTaskPollBackoff;
  now?: () => number;
}

export interface LlmTaskRunOptions extends LlmTaskWaitOptions {
  /** Called once the daemon accepted the task, before waiting for its terminal result. */
  readonly onSubmitted?: (response: TaskSubmitResponse) => void;
}

export interface LlmTaskOutcome {
  readonly task: TaskRecord;
  readonly result: TaskResult;
}

const TERMINAL_TASK_STATUS_SET: ReadonlySet<TaskStatus> = new Set([
  'succeeded',
  'failed',
  'cancelled',
]);

export function isTerminalTaskStatus(status: TaskStatus): boolean {
  return TERMINAL_TASK_STATUS_SET.has(status);
}

function invalidRequest(message: string): LlmSettingsError {
  return new LlmSettingsError({ code: 'invalid_request', message, retryable: false });
}

function malformedResponse(error: unknown): LlmSettingsError {
  if (error instanceof LlmSettingsError) return error;
  return new LlmSettingsError({
    code: 'internal',
    message: error instanceof Error ? error.message : 'Malformed task response',
    retryable: false,
  });
}

/** Encodes a provider configuration id and model id into one bounded, injective option id. */
export function encodeLlmRouteId(configId: string, model: string): string {
  if (typeof configId !== 'string' || configId.trim().length === 0) {
    throw invalidRequest('Route configId must be a non-empty string');
  }
  if (configId.length > LLM_ID_MAX_LENGTH) {
    throw invalidRequest(`Route configId must be at most ${LLM_ID_MAX_LENGTH} characters`);
  }
  if (typeof model !== 'string' || model.trim().length === 0) {
    throw invalidRequest('Route model must be a non-empty string');
  }
  if (model.length > LLM_MODEL_ID_MAX_LENGTH) {
    throw invalidRequest(`Route model must be at most ${LLM_MODEL_ID_MAX_LENGTH} characters`);
  }
  let encodedConfigId: string;
  try {
    encodedConfigId = encodeURIComponent(configId);
  } catch {
    throw invalidRequest('Route configId cannot be encoded');
  }
  const routeId = `${encodedConfigId}${LLM_ROUTE_ID_SEPARATOR}${model}`;
  if (routeId.length > LLM_ROUTE_ID_MAX_LENGTH) {
    throw invalidRequest('Route id exceeds the maximum length');
  }
  return routeId;
}

/** Decodes an option id produced by {@link encodeLlmRouteId}; models may contain slashes. */
export function decodeLlmRouteId(routeId: string): TaskRoute {
  if (
    typeof routeId !== 'string' ||
    routeId.length === 0 ||
    routeId.length > LLM_ROUTE_ID_MAX_LENGTH
  ) {
    throw invalidRequest('Route id is malformed');
  }
  const separatorIndex = routeId.indexOf(LLM_ROUTE_ID_SEPARATOR);
  if (separatorIndex <= 0 || separatorIndex === routeId.length - 1) {
    throw invalidRequest('Route id is malformed');
  }
  const configPart = routeId.slice(0, separatorIndex);
  const model = routeId.slice(separatorIndex + 1);
  let configId: string;
  try {
    configId = decodeURIComponent(configPart);
    if (encodeURIComponent(configId) !== configPart) {
      throw invalidRequest('Route id is malformed');
    }
  } catch (error) {
    if (error instanceof LlmSettingsError) throw error;
    throw invalidRequest('Route id is malformed');
  }
  if (
    configId.length === 0 ||
    configId.length > LLM_ID_MAX_LENGTH ||
    configId.trim().length === 0 ||
    model.length > LLM_MODEL_ID_MAX_LENGTH ||
    model.trim().length === 0
  ) {
    throw invalidRequest('Route id is malformed');
  }
  return { configId, model };
}

function positiveOption(value: number | undefined, fallback: number, label: string): number {
  const resolved = value ?? fallback;
  if (typeof resolved !== 'number' || !Number.isFinite(resolved) || resolved <= 0) {
    throw new RangeError(`${label} must be a positive finite number`);
  }
  return resolved;
}

function parseDeadlineOption(deadlineAt: string | undefined): number | null {
  if (deadlineAt === undefined) return null;
  if (typeof deadlineAt !== 'string' || deadlineAt.length === 0) {
    throw invalidRequest('Task deadlineAt must be a valid timestamp');
  }
  const parsed = Date.parse(deadlineAt);
  if (!Number.isFinite(parsed)) {
    throw invalidRequest('Task deadlineAt must be a valid timestamp');
  }
  return parsed;
}

function cancelledTaskError(): LlmSettingsError {
  return new LlmSettingsError({
    code: 'llm_cancelled',
    message: 'The task was cancelled.',
    retryable: false,
  });
}

function timedOutTaskError(): LlmSettingsError {
  return new LlmSettingsError({
    code: 'llm_timeout',
    message: 'The task timed out.',
    retryable: false,
  });
}

type WaitOutcome<T> =
  | { readonly kind: 'value'; readonly value: T }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'error'; readonly error: unknown };

function racePromise<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  timeoutMs: number | null,
): Promise<WaitOutcome<T>> {
  if (signal?.aborted) {
    void promise.then(
      () => undefined,
      () => undefined,
    );
    return Promise.resolve({ kind: 'aborted' });
  }
  if (timeoutMs !== null && timeoutMs <= 0) {
    void promise.then(
      () => undefined,
      () => undefined,
    );
    return Promise.resolve({ kind: 'timeout' });
  }
  return new Promise<WaitOutcome<T>>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function cleanup(): void {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
    function finish(outcome: WaitOutcome<T>): void {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    }
    function onAbort(): void {
      finish({ kind: 'aborted' });
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    if (timeoutMs !== null) {
      timer = setTimeout(() => finish({ kind: 'timeout' }), timeoutMs);
    }
    promise.then(
      (value) => finish({ kind: 'value', value }),
      (error: unknown) => finish({ kind: 'error', error }),
    );
  });
}

function waitDelay(ms: number, signal?: AbortSignal): Promise<'elapsed' | 'aborted'> {
  if (signal?.aborted) return Promise.resolve('aborted');
  if (ms <= 0) return Promise.resolve('elapsed');
  return new Promise<'elapsed' | 'aborted'>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => finish('elapsed'), ms);
    function cleanup(): void {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
    function finish(result: 'elapsed' | 'aborted'): void {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    }
    function onAbort(): void {
      finish('aborted');
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function readPolledTask(value: unknown): TaskRecord {
  try {
    return parseTaskQueryResult(value).task;
  } catch (error) {
    throw malformedResponse(error);
  }
}

function readSubmittedTask(value: unknown): TaskSubmitResponse {
  try {
    return parseTaskSubmitResult(value);
  } catch (error) {
    throw malformedResponse(error);
  }
}

type PollStepOutcome =
  | { readonly kind: 'task'; readonly task: TaskRecord }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'error'; readonly error: unknown };

async function pollTaskStep(
  client: LlmTaskClient,
  taskId: string,
  signal: AbortSignal | undefined,
  remainingMs: number | null,
): Promise<PollStepOutcome> {
  const outcome = await racePromise(client.getTask(taskId), signal, remainingMs);
  if (outcome.kind === 'value') {
    return { kind: 'task', task: readPolledTask(outcome.value) };
  }
  return outcome;
}

function terminalTaskResult(task: TaskRecord): TaskRecord {
  if (task.status === 'succeeded') {
    if (task.result === null) {
      throw new LlmSettingsError({
        code: 'internal',
        message: 'The task succeeded without a result.',
        retryable: false,
      });
    }
    return task;
  }
  if (task.status === 'failed') {
    throw new LlmSettingsError(
      task.error ?? { code: 'internal', message: 'The task failed.', retryable: false },
    );
  }
  if (task.status === 'cancelled') {
    const envelope = task.error;
    throw new LlmSettingsError(
      envelope?.code === 'llm_cancelled'
        ? envelope
        : {
            code: 'llm_cancelled',
            message: envelope?.message ?? 'The task was cancelled.',
            retryable: false,
          },
    );
  }
  throw new LlmSettingsError({
    code: 'internal',
    message: 'The task is not terminal.',
    retryable: false,
  });
}

function assertTaskId(taskId: string): void {
  if (typeof taskId !== 'string' || taskId.length === 0 || taskId.length > LLM_ID_MAX_LENGTH) {
    throw invalidRequest('Task id must be a non-empty string');
  }
}

interface TaskCancelHandle {
  cancel(): void;
  finish(): void;
}

function createTaskCancelHandle(client: LlmTaskClient, taskId: string): TaskCancelHandle {
  let sent = false;
  let finished = false;
  return {
    cancel(): void {
      if (sent || finished) return;
      sent = true;
      try {
        void client.cancelTask(taskId).catch(() => undefined);
      } catch {
        // Cancellation is best-effort; the wait already ended.
      }
    },
    finish(): void {
      finished = true;
    },
  };
}

function deadlineRemaining(deadlineMs: number | null, now: () => number): number | null {
  return deadlineMs === null ? null : deadlineMs - now();
}

function assertTimeRemaining(remaining: number | null): void {
  if (remaining !== null && remaining <= 0) throw timedOutTaskError();
}

function nextPollDelay(delayMs: number, factor: number, maxMs: number): number {
  return Math.min(maxMs, Math.max(delayMs, Math.round(delayMs * factor)));
}

function requirePolledTask(
  step: PollStepOutcome,
  signal: AbortSignal | undefined,
  cancel: TaskCancelHandle,
): TaskRecord {
  if (step.kind === 'aborted' || signal?.aborted) {
    cancel.cancel();
    throw cancelledTaskError();
  }
  if (step.kind === 'timeout') throw timedOutTaskError();
  if (step.kind === 'error') throw step.error;
  return step.task;
}

interface ResolvedWaitOptions {
  readonly signal: AbortSignal | undefined;
  readonly now: () => number;
  readonly initialMs: number;
  readonly maxMs: number;
  readonly factor: number;
  readonly deadlineMs: number | null;
}

function resolveWaitOptions(options: LlmTaskWaitOptions): ResolvedWaitOptions {
  const initialMs = positiveOption(
    options.backoff?.initialMs,
    DEFAULT_LLM_TASK_POLL_INITIAL_MS,
    'backoff.initialMs',
  );
  const maxMs = positiveOption(
    options.backoff?.maxMs,
    DEFAULT_LLM_TASK_POLL_MAX_MS,
    'backoff.maxMs',
  );
  const factor = positiveOption(
    options.backoff?.factor,
    DEFAULT_LLM_TASK_POLL_FACTOR,
    'backoff.factor',
  );
  if (factor < 1) throw new RangeError('backoff.factor must be at least 1');
  return {
    signal: options.signal,
    now: options.now ?? Date.now,
    initialMs,
    maxMs,
    factor,
    deadlineMs: parseDeadlineOption(options.deadlineAt),
  };
}

/**
 * Polls `getTask` with bounded backoff until the task reaches a terminal status, the local
 * deadline passes, or the signal aborts. Aborting sends one best-effort `cancelTask`; late poll
 * and cancellation responses are ignored. Terminal failures throw `LlmSettingsError` with the
 * record's validated envelope; success returns the terminal record.
 */
export async function waitForLlmTask(
  client: LlmTaskClient,
  taskId: string,
  options: LlmTaskWaitOptions = {},
): Promise<TaskRecord> {
  assertTaskId(taskId);
  const {
    signal,
    now,
    initialMs,
    maxMs,
    factor,
    deadlineMs: initialDeadlineMs,
  } = resolveWaitOptions(options);
  let deadlineMs = initialDeadlineMs;
  let delayMs = Math.min(initialMs, maxMs);
  const cancel = createTaskCancelHandle(client, taskId);
  const onAbort = (): void => cancel.cancel();

  if (signal) {
    if (signal.aborted) {
      cancel.cancel();
      throw cancelledTaskError();
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    while (true) {
      if (signal?.aborted) {
        cancel.cancel();
        throw cancelledTaskError();
      }
      const remaining = deadlineRemaining(deadlineMs, now);
      assertTimeRemaining(remaining);
      const pollOutcome = await pollTaskStep(client, taskId, signal, remaining);
      const task = requirePolledTask(pollOutcome, signal, cancel);
      if (deadlineMs === null) deadlineMs = Date.parse(task.deadlineAt);

      if (isTerminalTaskStatus(task.status)) {
        cancel.finish();
        return terminalTaskResult(task);
      }

      const afterPollRemaining = deadlineRemaining(deadlineMs, now);
      assertTimeRemaining(afterPollRemaining);
      const sleepMs = afterPollRemaining === null ? delayMs : Math.min(delayMs, afterPollRemaining);
      const sleepOutcome = await waitDelay(sleepMs, signal);
      if (sleepOutcome === 'aborted' || signal?.aborted) {
        cancel.cancel();
        throw cancelledTaskError();
      }
      delayMs = nextPollDelay(delayMs, factor, maxMs);
    }
  } finally {
    cancel.finish();
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Submits one task and waits for its terminal result. Aborting before or during submission
 * rejects immediately; a task that is accepted later is cancelled and its late response ignored.
 */
export async function runLlmTask(
  client: LlmTaskSubmitClient,
  request: TaskSubmitRequest,
  options: LlmTaskRunOptions = {},
): Promise<LlmTaskOutcome> {
  const signal = options.signal;
  if (signal?.aborted) throw cancelledTaskError();
  const waitOptions: LlmTaskRunOptions = {
    ...options,
    deadlineAt: options.deadlineAt ?? request.deadlineAt,
  };
  const resolved = resolveWaitOptions(waitOptions);
  if (resolved.deadlineMs !== null && resolved.deadlineMs - resolved.now() <= 0) {
    throw timedOutTaskError();
  }
  const submitPromise = client.submitTask(request);
  const submitOutcome = await racePromise(submitPromise, signal, null);
  if (submitOutcome.kind === 'aborted' || signal?.aborted) {
    void submitPromise.then(
      (submitted) => {
        try {
          void client.cancelTask(submitted.taskId).catch(() => undefined);
        } catch {
          // Ignore cleanup failures after the turn was cancelled.
        }
      },
      () => undefined,
    );
    throw cancelledTaskError();
  }
  if (submitOutcome.kind === 'error') throw submitOutcome.error;
  if (submitOutcome.kind !== 'value') throw timedOutTaskError();

  const submitted = readSubmittedTask(submitOutcome.value);
  options.onSubmitted?.(submitted);
  const task = await waitForLlmTask(client, submitted.taskId, waitOptions);
  if (task.result === null) {
    throw new LlmSettingsError({
      code: 'internal',
      message: 'The task succeeded without a result.',
      retryable: false,
    });
  }
  return { task, result: task.result };
}
