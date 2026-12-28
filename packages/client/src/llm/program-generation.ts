// Client-side polling and cancellation for durable program generation requests. No provider or
// model requests happen here; all work goes through the `llm.settings.request` command surface.

import type {
  ProgramGenerationRecord,
  ProgramGenerationRequest,
  ProgramGenerationStatus,
} from '@ophinion/protocol/program';
import { ProgramGenerationRecordSchema } from '@ophinion/protocol/program';
import { LlmSettingsError } from './errors.js';

export const DEFAULT_PROGRAM_GENERATION_POLL_INITIAL_MS = 150;
export const DEFAULT_PROGRAM_GENERATION_POLL_MAX_MS = 1_000;
export const DEFAULT_PROGRAM_GENERATION_POLL_FACTOR = 2;
export const PROGRAM_GENERATION_RUN_MAX_WALL_MS = 120_000;

const MAX_PROGRAM_GENERATION_POLLS = 1_000;
const MAX_TIMER_MS = 2_147_483_647;

const TERMINAL_PROGRAM_GENERATION_STATUS_SET: ReadonlySet<ProgramGenerationStatus> = new Set([
  'ready',
  'failed',
  'cancelled',
  'applied',
  'rejected',
]);

export function isTerminalProgramGenerationStatus(status: ProgramGenerationStatus): boolean {
  return TERMINAL_PROGRAM_GENERATION_STATUS_SET.has(status);
}

export interface ProgramGenerationClient {
  submitProgramGeneration(request: ProgramGenerationRequest): Promise<ProgramGenerationRecord>;
  getProgramGeneration(generationId: string): Promise<ProgramGenerationRecord>;
  cancelProgramGeneration(generationId: string): Promise<ProgramGenerationRecord>;
}

export interface ProgramGenerationPollBackoff {
  readonly initialMs?: number;
  readonly maxMs?: number;
  readonly factor?: number;
}

export interface ProgramGenerationRunOptions {
  /** Aborting sends one best-effort `cancelProgramGeneration` and rejects with the abort reason. */
  signal?: AbortSignal;
  /** Absolute deadline as an ISO timestamp; defaults to the request deadline or a bounded max. */
  deadlineAt?: string;
  now?: () => number;
  /** Injectable sleep for deterministic tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  backoff?: ProgramGenerationPollBackoff;
  /** Called once the daemon accepted the generation request. */
  onSubmitted?: (record: ProgramGenerationRecord) => void;
  /** Called for every polled generation record, including the terminal record. */
  onStatus?: (record: ProgramGenerationRecord) => void;
}

export class ProgramGenerationTimeoutError extends Error {
  readonly code = 'llm_timeout';

  constructor(message = 'Program generation timed out.') {
    super(message);
    this.name = 'ProgramGenerationTimeoutError';
  }
}

function invalidRequest(message: string): LlmSettingsError {
  return new LlmSettingsError({ code: 'invalid_request', message, retryable: false });
}

function malformedResponse(): LlmSettingsError {
  return new LlmSettingsError({
    code: 'internal',
    message: 'Malformed program generation response.',
    retryable: false,
  });
}

function readRecord(value: unknown): ProgramGenerationRecord {
  const parsed = ProgramGenerationRecordSchema.safeParse(value);
  if (!parsed.success) throw malformedResponse();
  return parsed.data;
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new Error('Aborted');
}

function timeoutError(): ProgramGenerationTimeoutError {
  return new ProgramGenerationTimeoutError();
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
      const delay = Math.min(Math.max(0, Math.ceil(timeoutMs)), MAX_TIMER_MS);
      timer = setTimeout(() => finish({ kind: 'timeout' }), delay);
    }
    promise.then(
      (value) => finish({ kind: 'value', value }),
      (error: unknown) => finish({ kind: 'error', error }),
    );
  });
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => {
        cleanup();
        resolve();
      },
      Math.min(ms, MAX_TIMER_MS),
    );
    function cleanup(): void {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
    function onAbort(): void {
      cleanup();
      reject(signal ? abortError(signal) : new Error('Aborted'));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function positiveOption(value: number | undefined, fallback: number, label: string): number {
  const resolved = value ?? fallback;
  if (typeof resolved !== 'number' || !Number.isFinite(resolved) || resolved <= 0) {
    throw new RangeError(`${label} must be a positive finite number`);
  }
  return resolved;
}

interface ResolvedBackoff {
  readonly initialMs: number;
  readonly maxMs: number;
  readonly factor: number;
}

function resolveBackoff(backoff: ProgramGenerationPollBackoff | undefined): ResolvedBackoff {
  const initialMs = positiveOption(
    backoff?.initialMs,
    DEFAULT_PROGRAM_GENERATION_POLL_INITIAL_MS,
    'backoff.initialMs',
  );
  const maxMs = positiveOption(
    backoff?.maxMs,
    DEFAULT_PROGRAM_GENERATION_POLL_MAX_MS,
    'backoff.maxMs',
  );
  const factor = positiveOption(
    backoff?.factor,
    DEFAULT_PROGRAM_GENERATION_POLL_FACTOR,
    'backoff.factor',
  );
  if (factor < 1) throw new RangeError('backoff.factor must be at least 1');
  return { initialMs, maxMs, factor };
}

function resolveDeadline(
  request: ProgramGenerationRequest,
  deadlineAt: string | undefined,
  now: () => number,
): number {
  const raw = deadlineAt ?? request.deadlineAt;
  if (raw === undefined) return now() + PROGRAM_GENERATION_RUN_MAX_WALL_MS;
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) {
    throw invalidRequest('Program generation deadlineAt must be a valid timestamp');
  }
  return parsed;
}

function nextPollDelay(delayMs: number, factor: number, maxMs: number): number {
  return Math.min(maxMs, Math.max(delayMs, Math.round(delayMs * factor)));
}

interface CancellationState {
  generationId: string | null;
  cancelled: boolean;
}

function cancelKnown(client: ProgramGenerationClient, state: CancellationState): void {
  if (state.cancelled || state.generationId === null) return;
  state.cancelled = true;
  try {
    void client.cancelProgramGeneration(state.generationId).catch(() => undefined);
  } catch {
    // Cancellation is best-effort; the run has already ended.
  }
}

function lateAcceptedId(value: unknown): string | undefined {
  try {
    return readRecord(value).id;
  } catch {
    if (typeof value === 'object' && value !== null && 'id' in value) {
      return typeof value.id === 'string' && value.id.length > 0 ? value.id : undefined;
    }
    return undefined;
  }
}

function cancelLateSubmission(
  client: ProgramGenerationClient,
  state: CancellationState,
  value: unknown,
): void {
  if (state.cancelled) return;
  const id = lateAcceptedId(value);
  if (id === undefined) return;
  state.cancelled = true;
  try {
    void client.cancelProgramGeneration(id).catch(() => undefined);
  } catch {
    // Ignore cleanup failures after the run was cancelled or timed out.
  }
}

function ensureNotAborted(
  signal: AbortSignal | undefined,
  client: ProgramGenerationClient,
  state: CancellationState,
): void {
  if (!signal?.aborted) return;
  cancelKnown(client, state);
  throw abortError(signal);
}

function ensureTimeRemaining(
  remainingMs: number,
  client: ProgramGenerationClient,
  state: CancellationState,
): number {
  if (remainingMs <= 0) {
    cancelKnown(client, state);
    throw timeoutError();
  }
  return remainingMs;
}

function settleWaitOutcome<T>(
  outcome: WaitOutcome<T>,
  signal: AbortSignal | undefined,
  client: ProgramGenerationClient,
  state: CancellationState,
): T {
  if (outcome.kind === 'aborted' || signal?.aborted) {
    cancelKnown(client, state);
    if (signal) throw abortError(signal);
    throw new Error('Aborted');
  }
  if (outcome.kind === 'timeout') {
    cancelKnown(client, state);
    throw timeoutError();
  }
  if (outcome.kind === 'error') throw outcome.error;
  return outcome.value;
}

async function submitGeneration(
  client: ProgramGenerationClient,
  request: ProgramGenerationRequest,
  signal: AbortSignal | undefined,
  remaining: () => number,
  state: CancellationState,
): Promise<ProgramGenerationRecord> {
  const submitPromise = client.submitProgramGeneration(request);
  const outcome = await racePromise(submitPromise, signal, remaining());
  if (outcome.kind === 'value') {
    const record = readRecord(outcome.value);
    state.generationId = record.id;
    return record;
  }
  if (outcome.kind === 'error' && !signal?.aborted) throw outcome.error;
  void submitPromise.then(
    (value) => cancelLateSubmission(client, state, value),
    () => undefined,
  );
  if (signal?.aborted) throw abortError(signal);
  throw timeoutError();
}

/**
 * Submits one program generation request and polls `getProgramGeneration` with bounded backoff
 * until the record reaches a terminal status (`ready`, `failed`, `cancelled`, `applied`,
 * `rejected`), the local deadline passes, or the signal aborts. Terminal failed/cancelled records
 * resolve with the record; transport and malformed responses reject. Aborting or timing out cancels
 * a known generation id best-effort.
 */
export async function runProgramGeneration(
  client: ProgramGenerationClient,
  request: ProgramGenerationRequest,
  options: ProgramGenerationRunOptions = {},
): Promise<ProgramGenerationRecord> {
  const signal = options.signal;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const { initialMs, maxMs, factor } = resolveBackoff(options.backoff);
  const deadlineMs = resolveDeadline(request, options.deadlineAt, now);
  const remaining = (): number => deadlineMs - now();
  const state: CancellationState = { generationId: null, cancelled: false };

  ensureTimeRemaining(remaining(), client, state);
  ensureNotAborted(signal, client, state);

  const submitted = await submitGeneration(client, request, signal, remaining, state);
  ensureNotAborted(signal, client, state);
  options.onSubmitted?.(submitted);
  ensureNotAborted(signal, client, state);
  if (isTerminalProgramGenerationStatus(submitted.status)) {
    options.onStatus?.(submitted);
    ensureNotAborted(signal, client, state);
    return submitted;
  }

  let delayMs = Math.min(initialMs, maxMs);
  for (let polls = 0; polls < MAX_PROGRAM_GENERATION_POLLS; polls += 1) {
    ensureNotAborted(signal, client, state);
    const beforePoll = ensureTimeRemaining(remaining(), client, state);
    const pollValue = settleWaitOutcome(
      await racePromise(client.getProgramGeneration(submitted.id), signal, beforePoll),
      signal,
      client,
      state,
    );
    const record = readRecord(pollValue);
    options.onStatus?.(record);
    ensureNotAborted(signal, client, state);
    if (isTerminalProgramGenerationStatus(record.status)) return record;

    const beforeSleep = ensureTimeRemaining(remaining(), client, state);
    const sleepMs = Math.min(delayMs, beforeSleep);
    settleWaitOutcome(
      await racePromise(sleep(sleepMs, signal), signal, remaining()),
      signal,
      client,
      state,
    );
    delayMs = nextPollDelay(delayMs, factor, maxMs);
  }
  cancelKnown(client, state);
  throw timeoutError();
}
