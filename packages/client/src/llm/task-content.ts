// Client live task-content binding over the `llm.taskContent` sync stream. The partition is
// ephemeral: it is opened transiently so neither disk nor the sync cache retains task content.

import {
  LLM_ID_MAX_LENGTH,
  LLM_TASK_RESULT_MAX_LENGTH,
  TASK_CONTENT_KINDS,
  TASK_STATUSES,
  llmSyncResources,
  type TaskContentDelta,
  type TaskContentKind,
  type TaskContentSnapshot,
  type TaskRecord,
  type TaskStatus,
} from '@ophinion/protocol/llm';
import type { SyncedStoreRegistry, SyncReducer, SyncStore } from '../sync/index.js';
import { isTerminalTaskStatus } from './tasks.js';

const TASK_STATUS_SET: ReadonlySet<string> = new Set(TASK_STATUSES);
const TASK_CONTENT_KIND_SET: ReadonlySet<string> = new Set(TASK_CONTENT_KINDS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(label: string, detail: string): never {
  throw new Error(`Malformed ${label}: ${detail}`);
}

function requireNonNegativeInteger(value: unknown, label: string, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    invalid(label, `${field} must be a non-negative integer`);
  }
  return value;
}

function requirePositiveInteger(value: unknown, label: string, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    invalid(label, `${field} must be a positive integer`);
  }
  return value;
}

function requireBoundedText(value: unknown, label: string, field: string): string {
  if (typeof value !== 'string' || value.length > LLM_TASK_RESULT_MAX_LENGTH) {
    invalid(label, `${field} is malformed`);
  }
  return value;
}

function requireTaskStatus(value: unknown, label: string): TaskStatus {
  if (typeof value !== 'string' || !TASK_STATUS_SET.has(value)) {
    invalid(label, 'status is unknown');
  }
  return value as TaskStatus;
}

function requireTaskContentKind(value: unknown, label: string): TaskContentKind {
  if (typeof value !== 'string' || !TASK_CONTENT_KIND_SET.has(value)) {
    invalid(label, 'kind is unknown');
  }
  return value as TaskContentKind;
}

/** Structural validation for a task-content snapshot; throws on malformed payloads. */
export function parseTaskContentSnapshot(value: unknown): TaskContentSnapshot {
  const label = 'task content snapshot';
  if (!isRecord(value)) invalid(label, 'payload is not an object');
  return {
    attempt: requireNonNegativeInteger(value.attempt, label, 'attempt'),
    segment: requireNonNegativeInteger(value.segment, label, 'segment'),
    seq: requireNonNegativeInteger(value.seq, label, 'seq'),
    text: requireBoundedText(value.text, label, 'text'),
    reasoning: requireBoundedText(value.reasoning, label, 'reasoning'),
    status: requireTaskStatus(value.status, label),
    truncated: (() => {
      if (typeof value.truncated !== 'boolean') invalid(label, 'truncated must be a boolean');
      return value.truncated;
    })(),
  };
}

/** Structural validation for one task-content delta; throws on malformed payloads. */
export function parseTaskContentDelta(value: unknown): TaskContentDelta {
  const label = 'task content delta';
  if (!isRecord(value)) invalid(label, 'payload is not an object');
  return {
    attempt: requireNonNegativeInteger(value.attempt, label, 'attempt'),
    segment: requireNonNegativeInteger(value.segment, label, 'segment'),
    seq: requirePositiveInteger(value.seq, label, 'seq'),
    kind: requireTaskContentKind(value.kind, label),
    delta: requireBoundedText(value.delta, label, 'delta'),
  };
}

/** Accumulated live content for one task, folded from snapshots and ordered deltas. */
export interface TaskContentState {
  readonly attempt: number;
  readonly segment: number;
  readonly seq: number;
  readonly text: string;
  readonly reasoning: string;
  readonly status: TaskStatus;
  readonly truncated: boolean;
}

export type TaskContentResult = Pick<TaskRecord, 'status' | 'result'>;

export interface TaskContentReducerOptions {
  /** Reports a malformed live frame without interrupting the subscription. */
  readonly onMalformed?: (error: unknown) => void;
}

export interface TaskContentReducer extends SyncReducer<
  TaskContentSnapshot,
  TaskContentDelta,
  TaskContentDelta,
  TaskContentState
> {
  /** Replaces live accumulation with the authoritative terminal task result. */
  applyResult(state: TaskContentState | null, task: TaskContentResult): TaskContentState;
}

function positionOf(value: {
  readonly attempt: number;
  readonly segment: number;
  readonly seq: number;
}): readonly [number, number, number] {
  return [value.attempt, value.segment, value.seq];
}

function comparePosition(
  left: { readonly attempt: number; readonly segment: number; readonly seq: number },
  right: { readonly attempt: number; readonly segment: number; readonly seq: number },
): number {
  const leftPosition = positionOf(left);
  const rightPosition = positionOf(right);
  for (let index = 0; index < leftPosition.length; index += 1) {
    const diff = leftPosition[index]! - rightPosition[index]!;
    if (diff !== 0) return diff;
  }
  return 0;
}

function applyValidatedDelta(state: TaskContentState, delta: TaskContentDelta): TaskContentState {
  if (isTerminalTaskStatus(state.status)) return state;
  if (comparePosition(delta, state) <= 0) return state;
  const resets = delta.attempt !== state.attempt || delta.segment !== state.segment;
  const baseText = resets ? '' : state.text;
  const baseReasoning = resets ? '' : state.reasoning;
  const text = delta.kind === 'text' ? baseText + delta.delta : baseText;
  const reasoning = delta.kind === 'reasoning' ? baseReasoning + delta.delta : baseReasoning;
  return {
    attempt: delta.attempt,
    segment: delta.segment,
    seq: delta.seq,
    text,
    reasoning,
    status: state.status,
    truncated: resets ? false : state.truncated,
  };
}

/**
 * Creates an immutable task-content reducer. Snapshots replace accumulated state, deltas apply in
 * (attempt, segment, seq) order, and a newer attempt or segment resets accumulated content.
 */
export function createTaskContentReducer(
  options: TaskContentReducerOptions = {},
): TaskContentReducer {
  return {
    applySnapshot: (snapshot) => {
      const parsed = parseTaskContentSnapshot(snapshot);
      return {
        attempt: parsed.attempt,
        segment: parsed.segment,
        seq: parsed.seq,
        text: parsed.text,
        reasoning: parsed.reasoning,
        status: parsed.status,
        truncated: parsed.truncated,
      };
    },
    applyDelta: (state, delta) => applyValidatedDelta(state, parseTaskContentDelta(delta)),
    applyLive: (state, event) => {
      let parsed: TaskContentDelta;
      try {
        parsed = parseTaskContentDelta(event);
      } catch (error) {
        options.onMalformed?.(error);
        return state;
      }
      return applyValidatedDelta(state, parsed);
    },
    applyResult: (state, task) => {
      if (!isTerminalTaskStatus(task.status)) {
        throw new Error('Malformed task content result: task is not terminal');
      }
      const text = task.status === 'succeeded' ? (task.result?.text ?? '') : (state?.text ?? '');
      return {
        attempt: state?.attempt ?? 0,
        segment: state?.segment ?? 0,
        seq: state?.seq ?? 0,
        text,
        reasoning: state?.reasoning ?? '',
        status: task.status,
        truncated: state?.truncated ?? false,
      };
    },
  };
}

/** Shared reducer identity so one task partition can be opened repeatedly. */
export const taskContentReducer = createTaskContentReducer();

export interface TaskContentStream {
  readonly taskId: string;
  getState(): TaskContentState | null;
  subscribe(listener: (state: TaskContentState) => void): () => void;
  /** Snaps to the authoritative terminal result, closes the stream and notifies listeners. */
  completeWithTask(task: TaskContentResult): TaskContentState;
  close(): void;
  readonly closed: boolean;
}

function assertTaskId(taskId: string): void {
  if (
    typeof taskId !== 'string' ||
    taskId.length === 0 ||
    taskId.length > LLM_ID_MAX_LENGTH ||
    taskId.trim().length === 0
  ) {
    throw new Error('Malformed task content request: taskId must be a bounded non-empty id');
  }
}

/**
 * Opens the transient `llm.taskContent` partition for one task over a synced store registry.
 * The live subscription starts on the first listener and is released on close or completion.
 */
export function openTaskContentStream(
  registry: SyncedStoreRegistry,
  taskId: string,
): TaskContentStream {
  assertTaskId(taskId);
  const store: SyncStore<TaskContentState> = registry.store(
    llmSyncResources.taskContent,
    { taskId },
    { reducer: taskContentReducer, transient: true },
  );
  const listeners = new Set<(state: TaskContentState) => void>();
  let finalState: TaskContentState | null = null;
  let lastState: TaskContentState | null = null;
  let unsubscribeStore: (() => void) | null = null;
  let closed = false;

  const currentState = (): TaskContentState | null =>
    finalState ?? store.getSnapshot().data ?? lastState;

  const notify = (): void => {
    const state = currentState();
    if (state === null || state === lastState) return;
    lastState = state;
    for (const listener of Array.from(listeners)) {
      if (closed) return;
      if (listeners.has(listener)) listener(state);
    }
  };

  const start = (): void => {
    if (closed || unsubscribeStore !== null) return;
    unsubscribeStore = store.subscribe(() => {
      notify();
    });
  };

  const release = (): void => {
    const unsubscribe = unsubscribeStore;
    unsubscribeStore = null;
    if (unsubscribe === null) return;
    try {
      unsubscribe();
    } catch {
      // The registry may already be clearing its partitions.
    }
  };

  return {
    taskId,
    get closed() {
      return closed;
    },
    getState: currentState,
    subscribe(listener) {
      if (closed) return () => {};
      listeners.add(listener);
      start();
      const state = currentState();
      if (state !== null) {
        lastState = state;
        listener(state);
      }
      return () => {
        listeners.delete(listener);
      };
    },
    completeWithTask(task) {
      if (finalState !== null) return finalState;
      const next = taskContentReducer.applyResult(currentState(), task);
      finalState = next;
      closed = true;
      release();
      lastState = next;
      const snapshot = Array.from(listeners);
      listeners.clear();
      for (const listener of snapshot) listener(next);
      return next;
    },
    close() {
      if (closed && unsubscribeStore === null) return;
      closed = true;
      release();
      listeners.clear();
    },
  };
}

/** Result fallback helper used by callers that only have a terminal outcome. */
export function taskContentStateFromResult(
  task: TaskContentResult,
  state: TaskContentState | null = null,
): TaskContentState {
  return taskContentReducer.applyResult(state, task);
}
