/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

// Ephemeral per-task live assistant content: bounded coalescing buffer and the sync stream
// backend that exposes snapshots and ordered deltas to the task owner. Nothing here is
// persisted, logged, or copied into task records or metadata outcome events.

import { randomUUID } from 'node:crypto';
import type {
  TaskContentDelta,
  TaskContentKind,
  TaskContentSnapshot,
  TaskContentSyncArgs,
  TaskStatus,
} from '@ophinion/protocol/llm';
import type { SyncCursor } from '@ophinion/protocol/sync/descriptor';
import { SyncDomainError, type SyncSequencer } from '../sync/index.js';
import type { SyncBackend, SyncLiveFrame, SyncReadResult } from '../sync/handler.js';
import { redactSecretsWithMarker } from './errors.js';
import { EXERCISE_GENERATION_CALLER_ID } from './grants.js';
import type { TaskQueueScheduler } from './task-queue.js';
import type { TaskContentDeltaEvent, TaskContentEvent } from './task-execution.js';
import {
  appendBoundedTaskContent,
  DEFAULT_TASK_CONTENT_MAX_ACCUMULATED_BYTES,
  TASK_CONTENT_MAX_CHARS,
} from './task-content-bounds.js';

export { DEFAULT_TASK_CONTENT_MAX_ACCUMULATED_BYTES } from './task-content-bounds.js';

export const TASK_CONTENT_COALESCE_WINDOW_MS = 60;
export const DEFAULT_TASK_CONTENT_MAX_PENDING_EVENTS = 64;
export const DEFAULT_TASK_CONTENT_MAX_PENDING_BYTES = 64 * 1024;

const TERMINAL_STATUSES: ReadonlySet<TaskStatus> = new Set(['succeeded', 'failed', 'cancelled']);

export interface TaskContentBufferOptions {
  windowMs?: number;
  scheduler?: TaskQueueScheduler;
  now?: () => number;
  maxAccumulatedBytes?: number;
  maxPendingEvents?: number;
  maxPendingBytes?: number;
  redact?: (text: string) => string;
  /** Configured secret values used only for bounded stream-safe holdback; never logged. */
  secretValues?: () => readonly string[];
  onDelta: (delta: TaskContentDelta) => void;
}

interface PendingChunk {
  kind: TaskContentKind;
  text: string;
  bytes: number;
}

interface BufferSnapshotData {
  attempt: number;
  segment: number;
  seq: number;
  text: string;
  reasoning: string;
  truncated: boolean;
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer`);
  }
}

function redactSecretValues(text: string, secrets: readonly string[]): string {
  return redactSecretsWithMarker(text, secrets, '[redacted]');
}

function prefixTable(pattern: string): number[] {
  const table = new Array<number>(pattern.length).fill(0);
  let matched = 0;
  for (let index = 1; index < pattern.length; index += 1) {
    while (matched > 0 && pattern[index] !== pattern[matched]) matched = table[matched - 1]!;
    if (pattern[index] === pattern[matched]) matched += 1;
    table[index] = matched;
  }
  return table;
}

/** Longest proper prefix of a configured secret that is a suffix of the text. */
function holdbackLength(text: string, secrets: readonly string[]): number {
  let hold = 0;
  for (const secret of secrets) {
    if (secret.length <= 1 || secret.length - 1 <= hold || text.length === 0) continue;
    const maxLength = Math.min(text.length, secret.length - 1);
    const table = prefixTable(secret);
    let matched = 0;
    const start = text.length - maxLength;
    for (let index = start; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      while (matched > 0 && code !== secret.charCodeAt(matched)) {
        matched = table[matched - 1]!;
      }
      if (code === secret.charCodeAt(matched)) matched += 1;
    }
    if (matched > hold) hold = matched;
  }
  return hold;
}

/**
 * Per-task coalescing buffer: atomically accumulates redacted assistant text and displayable
 * reasoning, emits one ordered delta frame per flushed chunk with a monotonic sequence number,
 * and flushes on leading edge, trailing window, segment boundary or explicit snapshots.
 */
export class TaskContentBuffer {
  private readonly windowMs: number;
  private readonly scheduler: TaskQueueScheduler;
  private readonly now: () => number;
  private readonly maxAccumulatedBytes: number;
  private readonly maxPendingEvents: number;
  private readonly maxPendingBytes: number;
  private readonly redact: ((text: string) => string) | undefined;
  private readonly secretValues: () => readonly string[];
  private readonly onDelta: (delta: TaskContentDelta) => void;
  private pending: PendingChunk[] = [];
  private pendingBytes = 0;
  private timer: unknown | null = null;
  private lastFlushAt: number | null = null;
  private attempt = 0;
  private segment = 0;
  private seq = 0;
  private text = '';
  private reasoning = '';
  private textBytes = 0;
  private reasoningBytes = 0;
  private readonly carries: Record<TaskContentKind, string> = { text: '', reasoning: '' };
  private truncated = false;
  private released = false;

  constructor(options: TaskContentBufferOptions) {
    const windowMs = options.windowMs ?? TASK_CONTENT_COALESCE_WINDOW_MS;
    if (!Number.isFinite(windowMs) || windowMs < 0) {
      throw new RangeError('Task content coalesce windowMs must be non-negative');
    }
    this.windowMs = windowMs;
    this.scheduler = options.scheduler ?? {
      setTimeout(callback, delayMs) {
        const handle = setTimeout(callback, delayMs);
        handle.unref?.();
        return handle;
      },
      clearTimeout(handle) {
        clearTimeout(handle as NodeJS.Timeout);
      },
    };
    this.now = options.now ?? Date.now;
    this.maxAccumulatedBytes =
      options.maxAccumulatedBytes ?? DEFAULT_TASK_CONTENT_MAX_ACCUMULATED_BYTES;
    this.maxPendingEvents = options.maxPendingEvents ?? DEFAULT_TASK_CONTENT_MAX_PENDING_EVENTS;
    this.maxPendingBytes = options.maxPendingBytes ?? DEFAULT_TASK_CONTENT_MAX_PENDING_BYTES;
    assertPositiveInteger(this.maxAccumulatedBytes, 'maxAccumulatedBytes');
    assertPositiveInteger(this.maxPendingEvents, 'maxPendingEvents');
    assertPositiveInteger(this.maxPendingBytes, 'maxPendingBytes');
    this.redact = options.redact;
    this.secretValues = options.secretValues ?? (() => []);
    this.onDelta = options.onDelta;
  }

  get isReleased(): boolean {
    return this.released;
  }

  get isTruncated(): boolean {
    return this.truncated;
  }

  get currentSeq(): number {
    return this.seq;
  }

  /** Starts a new provider-call segment; earlier accumulated content is discarded. */
  startSegment(attempt: number, segment: number): void {
    if (this.released) return;
    if (this.attempt === attempt && this.segment === segment) return;
    this.flush({ final: true });
    this.attempt = attempt;
    this.segment = segment;
    this.text = '';
    this.reasoning = '';
    this.textBytes = 0;
    this.reasoningBytes = 0;
    this.carries.text = '';
    this.carries.reasoning = '';
    this.truncated = false;
    this.lastFlushAt = null;
  }

  /** Applies one delta event from provider or harness streaming. */
  apply(event: TaskContentDeltaEvent): void {
    if (this.released || this.truncated) return;
    if (this.attempt === 0 && this.segment === 0) {
      this.attempt = event.attempt;
      this.segment = event.segment;
    }
    // Ignore stale attempts/segments left over from a reset boundary.
    if (event.attempt !== this.attempt || event.segment !== this.segment) return;
    if (event.delta.length === 0) return;
    this.append(event.kind, event.delta);
    if (this.pending.length === 0) return;
    const elapsed =
      this.lastFlushAt === null ? Number.POSITIVE_INFINITY : this.now() - this.lastFlushAt;
    if (elapsed >= this.windowMs) {
      this.flush();
      return;
    }
    this.scheduleTrailing();
  }

  /** Flushes pending chunks synchronously and returns the current accumulated snapshot. */
  snapshot(): BufferSnapshotData {
    this.flush();
    return {
      attempt: this.attempt,
      segment: this.segment,
      seq: this.seq,
      text: this.text,
      reasoning: this.reasoning,
      truncated: this.truncated,
    };
  }

  /** Flushes pending content when requested and releases timers and accumulated state. */
  release(options: { flush?: boolean } = {}): void {
    if (this.released) return;
    if (options.flush !== false) this.flush({ final: true });
    this.released = true;
    this.clearTimer();
    this.pending = [];
    this.pendingBytes = 0;
    this.text = '';
    this.reasoning = '';
    this.textBytes = 0;
    this.reasoningBytes = 0;
    this.carries.text = '';
    this.carries.reasoning = '';
  }

  flush(options: { final?: boolean } = {}): void {
    this.clearTimer();
    const final = options.final === true;
    if (this.pending.length === 0 && !final) return;
    const chunks = this.pending;
    this.pending = [];
    this.pendingBytes = 0;
    if (chunks.length > 0) this.lastFlushAt = this.now();
    const secrets = this.secretValues();
    for (const chunk of chunks) {
      if (this.released || this.truncated) return;
      this.flushChunk(chunk.kind, chunk.text, secrets);
    }
    if (!final || this.released || this.truncated) return;
    for (const kind of ['text', 'reasoning'] as const) {
      const carry = this.carries[kind];
      if (carry.length === 0) continue;
      this.carries[kind] = '';
      this.appendSafe(kind, this.redactText(carry, secrets));
    }
  }

  private redactText(text: string, secrets: readonly string[]): string {
    let result = this.redact ? this.redact(text) : text;
    result = redactSecretValues(result, secrets);
    return result;
  }

  private flushChunk(kind: TaskContentKind, raw: string, secrets: readonly string[]): void {
    if (raw.length === 0) return;
    const combined = this.carries[kind] + raw;
    const redacted = this.redactText(combined, secrets);
    const hold = holdbackLength(redacted, secrets);
    const splitAt = redacted.length - hold;
    this.carries[kind] = hold > 0 ? redacted.slice(splitAt) : '';
    if (splitAt > 0) this.appendSafe(kind, redacted.slice(0, splitAt));
  }

  private appendSafe(kind: TaskContentKind, text: string): void {
    if (text.length === 0 || this.released || this.truncated) return;
    const current = kind === 'text' ? this.text : this.reasoning;
    const currentBytes = kind === 'text' ? this.textBytes : this.reasoningBytes;
    const result = appendBoundedTaskContent(current, currentBytes, text, {
      maxChars: TASK_CONTENT_MAX_CHARS,
      maxBytes: this.maxAccumulatedBytes,
    });
    if (result.appended.length > 0) {
      if (kind === 'text') {
        this.text = result.text;
        this.textBytes = result.bytes;
      } else {
        this.reasoning = result.text;
        this.reasoningBytes = result.bytes;
      }
      this.seq += 1;
      this.onDelta({
        attempt: this.attempt,
        segment: this.segment,
        seq: this.seq,
        kind,
        delta: result.appended,
      });
    }
    if (result.truncated) {
      this.truncated = true;
      this.pending = [];
      this.pendingBytes = 0;
      this.carries.text = '';
      this.carries.reasoning = '';
    }
  }

  private append(kind: TaskContentKind, text: string): void {
    const bytes = byteLength(text);
    const last = this.pending.at(-1);
    if (last && last.kind === kind) {
      last.text += text;
      last.bytes += bytes;
    } else {
      this.pending.push({ kind, text, bytes });
    }
    this.pendingBytes += bytes;
    if (this.pending.length > this.maxPendingEvents || this.pendingBytes > this.maxPendingBytes) {
      // Pressure flush keeps pending memory and frame size bounded without waiting for the timer.
      this.flush();
    }
  }

  private scheduleTrailing(): void {
    if (this.timer !== null) return;
    const timer = this.scheduler.setTimeout(() => {
      this.timer = null;
      this.flush();
    }, this.windowMs);
    this.timer = timer;
  }

  private clearTimer(): void {
    if (this.timer === null) return;
    this.scheduler.clearTimeout(this.timer);
    this.timer = null;
  }
}

export interface TaskContentCallerIdentity {
  callerId?: string;
  admin?: boolean;
}

export interface TaskContentTaskInfo {
  callerId: string;
  status: TaskStatus;
  attempts: number;
}

export interface TaskContentServiceOptions {
  sequencer: SyncSequencer;
  resolveTask?: (taskId: string) => TaskContentTaskInfo | undefined;
  windowMs?: number;
  scheduler?: TaskQueueScheduler;
  now?: () => number;
  maxAccumulatedBytes?: number;
  maxPendingEvents?: number;
  maxPendingBytes?: number;
  redact?: (text: string) => string;
  /** Configured secret values used only for bounded stream-safe holdback; never logged. */
  secretValues?: () => readonly string[];
  onError?: (error: unknown, taskId?: string) => void;
}

interface ContentSubscriber {
  emit: (frame: SyncLiveFrame<TaskContentDelta>) => void;
  end?: () => void;
}

interface ContentEntry {
  taskId: string;
  epoch: string;
  status: TaskStatus;
  attempt: number;
  buffer: TaskContentBuffer | null;
  subscribers: Set<ContentSubscriber>;
}

function isTerminal(status: TaskStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

/**
 * Owns ephemeral task content entries, live sync ids and authorization. Entries are created
 * lazily for active tasks and removed when the task reaches a terminal state or the service
 * shuts down; a released task can still answer reads with an empty terminal snapshot.
 */
export class TaskContentService implements SyncBackend<
  TaskContentSyncArgs,
  TaskContentSnapshot,
  TaskContentDelta,
  TaskContentDelta
> {
  private readonly sequencer: SyncSequencer;
  private readonly resolveTask: ((taskId: string) => TaskContentTaskInfo | undefined) | undefined;
  private readonly entries = new Map<string, ContentEntry>();
  private readonly bufferDefaults: Omit<
    TaskContentBufferOptions,
    'onDelta' | 'redact' | 'secretValues'
  >;
  private redact: (text: string) => string;
  private secretValues: () => readonly string[];
  private readonly onError: ((error: unknown, taskId?: string) => void) | undefined;
  private closed = false;

  constructor(options: TaskContentServiceOptions) {
    this.sequencer = options.sequencer;
    this.resolveTask = options.resolveTask;
    this.onError = options.onError;
    this.redact = options.redact ?? ((value: string) => value);
    this.secretValues = options.secretValues ?? (() => []);
    this.bufferDefaults = {
      ...(options.windowMs !== undefined ? { windowMs: options.windowMs } : {}),
      ...(options.scheduler !== undefined ? { scheduler: options.scheduler } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.maxAccumulatedBytes !== undefined
        ? { maxAccumulatedBytes: options.maxAccumulatedBytes }
        : {}),
      ...(options.maxPendingEvents !== undefined
        ? { maxPendingEvents: options.maxPendingEvents }
        : {}),
      ...(options.maxPendingBytes !== undefined
        ? { maxPendingBytes: options.maxPendingBytes }
        : {}),
    };
  }

  /** Replaces the redaction function and secret value source used for live chunks. */
  setRedactor(redact: (text: string) => string, secretValues?: () => readonly string[]): void {
    this.redact = redact;
    if (secretValues) this.secretValues = secretValues;
  }

  /** Applies the configured redactor to text before durable storage. */
  redactText(text: string): string {
    return redactSecretValues(this.redact(text), this.secretValues());
  }

  /** Finish redaction across pending chunks and the secret-prefix carry before cancellation. */
  assistantText(taskId: string): string {
    const buffer = this.entries.get(taskId)?.buffer;
    if (!buffer) return '';
    buffer.flush({ final: true });
    return buffer.snapshot().text;
  }

  get activeEntryCount(): number {
    return this.entries.size;
  }

  hasActiveEntry(taskId: string): boolean {
    return this.entries.has(taskId);
  }

  subscriberCount(taskId: string): number {
    return this.entries.get(taskId)?.subscribers.size ?? 0;
  }

  /** Same owner/local-administrator rule as getTask; missing and refused tasks look identical. */
  authorize(taskId: string, identity: TaskContentCallerIdentity): void {
    if (!this.isAllowed(taskId, identity)) {
      throw new SyncDomainError({ code: 'not_found', message: 'Task was not found' });
    }
  }

  allow(taskId: string, identity: TaskContentCallerIdentity): boolean {
    return this.isAllowed(taskId, identity);
  }

  private isAllowed(taskId: string, identity: TaskContentCallerIdentity): boolean {
    const task = this.resolveTask?.(taskId);
    if (!task || task.callerId === EXERCISE_GENERATION_CALLER_ID) return false;
    if (identity.admin === true) return true;
    return identity.callerId !== undefined && identity.callerId === task.callerId;
  }

  /** Applies a segment boundary or live delta event; late events after release are ignored. */
  apply(event: TaskContentEvent): void {
    if (this.closed) return;
    if (event.type === 'segment_start') {
      this.applySegmentStart(event.taskId, event.attempt, event.segment);
      return;
    }
    this.applyDelta(event);
  }

  /** Updates the observed task status; terminal status flushes pending deltas then releases. */
  updateStatus(taskId: string, status: TaskStatus, attempts?: number): void {
    const entry = this.entries.get(taskId);
    if (!entry) return;
    entry.status = status;
    if (attempts !== undefined && entry.buffer === null) entry.attempt = attempts;
    if (isTerminal(status)) this.releaseEntry(entry, { flush: true, endSubscribers: true });
  }

  /** Releases one task's buffer, timers and subscribers. */
  release(taskId: string, options: { flush?: boolean } = {}): void {
    const entry = this.entries.get(taskId);
    if (!entry) return;
    this.releaseEntry(entry, {
      flush: options.flush !== false,
      endSubscribers: true,
    });
  }

  /** Releases every task on shutdown and refuses later subscriptions. */
  shutdown(): void {
    if (this.closed) return;
    this.closed = true;
    for (const entry of [...this.entries.values()]) {
      this.releaseEntry(entry, { flush: false, endSubscribers: true });
    }
  }

  /** Snapshot read used by the sync stream backend and tests. */
  snapshot(taskId: string): TaskContentSnapshot | undefined {
    const entry = this.entries.get(taskId);
    if (entry) return this.snapshotEntry(entry);
    const task = this.resolveTask?.(taskId);
    if (!task) return undefined;
    return {
      attempt: task.attempts,
      segment: 0,
      seq: 0,
      text: '',
      reasoning: '',
      status: task.status,
      truncated: false,
    };
  }

  async read(
    args: TaskContentSyncArgs,
    cursor?: SyncCursor,
  ): Promise<SyncReadResult<TaskContentSnapshot, TaskContentDelta>> {
    const task = this.resolveTask?.(args.taskId);
    if (this.resolveTask && !task) {
      throw new SyncDomainError({ code: 'not_found', message: 'Task was not found' });
    }
    const terminalOnly =
      task !== undefined && isTerminal(task.status) && !this.entries.has(args.taskId);
    const entry = terminalOnly ? undefined : this.ensureEntry(args.taskId, task);
    if (!entry && !task) {
      throw new SyncDomainError({ code: 'not_found', message: 'Task was not found' });
    }
    const epoch = entry?.epoch ?? randomUUID();
    const snapshot = entry
      ? this.snapshotEntry(entry)
      : ({
          attempt: task?.attempts ?? 0,
          segment: 0,
          seq: 0,
          text: '',
          reasoning: '',
          status: task?.status ?? 'cancelled',
          truncated: false,
        } satisfies TaskContentSnapshot);
    const headSyncId = this.sequencer.current();
    if (!cursor) {
      return { mode: 'snapshot', epoch, headSyncId, reason: 'no_cursor', snapshot };
    }
    if (cursor.epoch !== epoch) {
      return { mode: 'snapshot', epoch, headSyncId, reason: 'epoch_changed', snapshot };
    }
    // The stream keeps no unbounded delta history: any cursor is satisfied with a snapshot
    // catch-up that converges the subscriber without gaps or duplicates.
    const reason = cursor.afterSyncId < headSyncId ? ('cursor_expired' as const) : undefined;
    return {
      mode: 'snapshot',
      epoch,
      headSyncId,
      ...(reason !== undefined ? { reason } : {}),
      snapshot,
    };
  }

  subscribe(
    args: TaskContentSyncArgs,
    emit: (frame: SyncLiveFrame<TaskContentDelta>) => void,
    end?: () => void,
  ): () => void {
    if (this.closed) {
      end?.();
      return () => undefined;
    }
    const task = this.resolveTask?.(args.taskId);
    if (this.resolveTask && !task) {
      throw new SyncDomainError({ code: 'not_found', message: 'Task was not found' });
    }
    if (task !== undefined && isTerminal(task.status) && !this.entries.has(args.taskId)) {
      end?.();
      return () => undefined;
    }
    const entry = this.ensureEntry(args.taskId, task);
    const subscriber: ContentSubscriber = {
      emit,
      ...(end !== undefined ? { end } : {}),
    };
    entry.subscribers.add(subscriber);
    return () => {
      entry.subscribers.delete(subscriber);
    };
  }

  private ensureEntry(taskId: string, task: TaskContentTaskInfo | undefined): ContentEntry {
    const existing = this.entries.get(taskId);
    if (existing) {
      if (task !== undefined && !existing.buffer) existing.attempt = task.attempts;
      return existing;
    }
    const entry: ContentEntry = {
      taskId,
      epoch: randomUUID(),
      status: task?.status ?? 'running',
      attempt: task?.attempts ?? 0,
      buffer: null,
      subscribers: new Set(),
    };
    this.entries.set(taskId, entry);
    return entry;
  }

  private ensureBuffer(entry: ContentEntry): TaskContentBuffer {
    if (entry.buffer) return entry.buffer;
    const buffer = new TaskContentBuffer({
      ...this.bufferDefaults,
      redact: (text) => this.redact(text),
      secretValues: () => this.secretValues(),
      onDelta: (delta) => this.emitDelta(entry, delta),
    });
    entry.buffer = buffer;
    return buffer;
  }

  private applySegmentStart(taskId: string, attempt: number, segment: number): void {
    const entry = this.ensureMutableEntry(taskId);
    if (!entry) return;
    entry.attempt = attempt;
    this.ensureBuffer(entry).startSegment(attempt, segment);
  }

  private applyDelta(event: TaskContentDeltaEvent): void {
    const entry = this.ensureMutableEntry(event.taskId);
    if (!entry) return;
    entry.attempt = event.attempt;
    this.ensureBuffer(entry).apply(event);
  }

  private ensureMutableEntry(taskId: string): ContentEntry | undefined {
    const existing = this.entries.get(taskId);
    if (existing) {
      if (isTerminal(existing.status)) return undefined;
      return existing;
    }
    const task = this.resolveTask?.(taskId);
    if (task !== undefined && isTerminal(task.status)) return undefined;
    return this.ensureEntry(taskId, task);
  }

  private snapshotEntry(entry: ContentEntry): TaskContentSnapshot {
    if (entry.buffer) {
      const data = entry.buffer.snapshot();
      return { ...data, status: entry.status };
    }
    return {
      attempt: entry.attempt,
      segment: 0,
      seq: 0,
      text: '',
      reasoning: '',
      status: entry.status,
      truncated: false,
    };
  }

  private emitDelta(entry: ContentEntry, delta: TaskContentDelta): void {
    if (this.closed || !this.entries.has(entry.taskId) || entry.subscribers.size === 0) return;
    const frame: SyncLiveFrame<TaskContentDelta> = {
      epoch: entry.epoch,
      syncId: this.sequencer.next(),
      event: delta,
    };
    for (const subscriber of Array.from(entry.subscribers)) {
      if (!entry.subscribers.has(subscriber)) continue;
      try {
        subscriber.emit(frame);
      } catch (error) {
        this.report(error, entry.taskId);
      }
    }
  }

  private releaseEntry(
    entry: ContentEntry,
    options: { flush: boolean; endSubscribers: boolean },
  ): void {
    try {
      // Flush while the entry is still addressable so terminal pending deltas reach subscribers.
      entry.buffer?.release({ flush: options.flush });
    } catch (error) {
      this.report(error, entry.taskId);
    }
    if (this.entries.get(entry.taskId) === entry) this.entries.delete(entry.taskId);
    entry.buffer = null;
    const subscribers = Array.from(entry.subscribers);
    entry.subscribers.clear();
    if (!options.endSubscribers) return;
    for (const subscriber of subscribers) {
      try {
        subscriber.end?.();
      } catch (error) {
        this.report(error, entry.taskId);
      }
    }
  }

  private report(error: unknown, taskId?: string): void {
    if (this.onError) this.onError(error, taskId);
    else console.error('[ophinion/daemon] task content failure', error);
  }
}

export type TaskContentBackendOptions = TaskContentServiceOptions;

export function createTaskContentService(options: TaskContentBackendOptions): TaskContentService {
  return new TaskContentService(options);
}
