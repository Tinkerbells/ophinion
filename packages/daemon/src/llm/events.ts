// Bounded task event buffer and observer seam. Events carry metadata, never prompts or tool data.

import type {
  LlmErrorEnvelope,
  PermissionAction,
  PermissionSource,
  TaskStatus,
  TaskUsage,
  ToolCategory,
} from '@ophinion/protocol/llm';

type ToolSourceKind = PermissionSource;

export type TaskEvent =
  | { kind: 'status'; taskId: string; status: TaskStatus; at: string }
  | {
      kind: 'permission_requested';
      taskId: string;
      requestId: string;
      source: ToolSourceKind;
      category?: ToolCategory;
      at: string;
    }
  | {
      kind: 'permission_resolved';
      taskId: string;
      requestId: string;
      decision: PermissionAction;
      at: string;
    }
  | {
      kind: 'tool_call_started';
      taskId: string;
      callId: string;
      name: string;
      source: ToolSourceKind;
      category: ToolCategory;
      at: string;
    }
  | {
      kind: 'tool_call_finished';
      taskId: string;
      callId: string;
      name: string;
      source: ToolSourceKind;
      category: ToolCategory;
      durationMs: number;
      status: 'succeeded' | 'failed' | 'denied' | 'cancelled';
      at: string;
    }
  | { kind: 'usage'; taskId: string; usage: TaskUsage; at: string }
  | { kind: 'finished'; taskId: string; status: TaskStatus; at: string }
  | { kind: 'error'; taskId: string; error: LlmErrorEnvelope; at: string };

export interface TaskEventListener {
  (event: TaskEvent): void;
}

export interface TaskEventBufferOptions {
  /** Maximum events retained for late consumers. Default 256. */
  maxEvents?: number;
  /** Maximum UTF-8 bytes of retained event metadata. Default 64 KiB. */
  maxBytes?: number;
  /** Structured sink for listener failures and overflow markers. */
  onError?: (error: unknown) => void;
}

export interface EventBufferSnapshot {
  readonly events: readonly TaskEvent[];
  readonly dropped: number;
  readonly bytes: number;
}

export interface TaskEventSubscriptionsOptions {
  /** Maximum simultaneously admitted listeners across all tasks. */
  maxSubscriptions: number;
  /** Structured sink for listener failures. */
  onError?: (error: unknown, taskId: string) => void;
}

export type TaskSubscriptionAdmission =
  { readonly ok: true; readonly unsubscribe: () => void } | { readonly ok: false };

const DEFAULT_MAX_EVENTS = 256;
const DEFAULT_MAX_BYTES = 64 * 1024;

/**
 * Per-task bounded event log with live listeners. Oldest metadata is dropped when either bound
 * is exceeded and a drop count is kept; listeners are isolated from each other.
 */
export class TaskEventBuffer {
  private readonly maxEvents: number;
  private readonly maxBytes: number;
  private readonly onError: ((error: unknown) => void) | undefined;
  private readonly ring: (TaskEvent | undefined)[];
  private head = 0;
  private count = 0;
  private bytes = 0;
  private dropped = 0;
  private readonly listeners = new Set<TaskEventListener>();
  private closed = false;

  constructor(options: TaskEventBufferOptions = {}) {
    this.maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    if (!Number.isSafeInteger(this.maxEvents) || this.maxEvents < 1) {
      throw new RangeError('maxEvents must be a positive integer');
    }
    if (!Number.isSafeInteger(this.maxBytes) || this.maxBytes < 1) {
      throw new RangeError('maxBytes must be a positive integer');
    }
    this.onError = options.onError;
    this.ring = new Array<TaskEvent | undefined>(this.maxEvents).fill(undefined);
  }

  get size(): number {
    return this.count;
  }

  get byteSize(): number {
    return this.bytes;
  }

  get droppedCount(): number {
    return this.dropped;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  push(event: TaskEvent): void {
    if (this.closed) return;
    const eventBytes = Buffer.byteLength(JSON.stringify(event), 'utf8');
    if (eventBytes > this.maxBytes) {
      this.dropped += 1;
      this.report(new RangeError('Task event exceeds the configured byte bound'));
      return;
    }
    while (
      this.count > 0 &&
      (this.count >= this.maxEvents || this.bytes + eventBytes > this.maxBytes)
    ) {
      this.dropOldest();
    }
    const tail = (this.head + this.count) % this.maxEvents;
    this.ring[tail] = event;
    this.count += 1;
    this.bytes += eventBytes;
    for (const listener of Array.from(this.listeners)) {
      if (!this.listeners.has(listener)) continue;
      try {
        listener(event);
      } catch (error) {
        this.report(error);
      }
    }
  }

  snapshot(): EventBufferSnapshot {
    const events: TaskEvent[] = [];
    for (let index = 0; index < this.count; index += 1) {
      const event = this.ring[(this.head + index) % this.maxEvents];
      if (event !== undefined) events.push(event);
    }
    return { events, dropped: this.dropped, bytes: this.bytes };
  }

  subscribe(listener: TaskEventListener): () => void {
    if (this.closed) return () => undefined;
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Stops accepting events and releases listeners; retained snapshot stays readable. */
  close(): void {
    this.closed = true;
    this.listeners.clear();
  }

  private dropOldest(): void {
    const oldest = this.ring[this.head];
    if (oldest === undefined) {
      this.count = 0;
      this.bytes = 0;
      return;
    }
    this.bytes -= Buffer.byteLength(JSON.stringify(oldest), 'utf8');
    this.ring[this.head] = undefined;
    this.head = (this.head + 1) % this.maxEvents;
    this.count -= 1;
    this.dropped += 1;
  }

  private report(error: unknown): void {
    if (this.onError) this.onError(error);
    else console.error('[ophinion/daemon] task event buffer failure', error);
  }
}

/**
 * Live task event listeners owned independently from retained event history. Evicting a task's
 * history does not drop its subscribers; admission is bounded and terminal delivery, explicit
 * unsubscribe and shutdown release listeners.
 */
export class TaskEventSubscriptions {
  private readonly maxSubscriptions: number;
  private readonly onError: ((error: unknown, taskId: string) => void) | undefined;
  private readonly subscriptions = new Map<string, Set<TaskEventListener>>();
  private liveCount = 0;
  private closed = false;

  constructor(options: TaskEventSubscriptionsOptions) {
    if (!Number.isSafeInteger(options.maxSubscriptions) || options.maxSubscriptions < 1) {
      throw new RangeError('maxSubscriptions must be a positive integer');
    }
    this.maxSubscriptions = options.maxSubscriptions;
    this.onError = options.onError;
  }

  get size(): number {
    return this.liveCount;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  admit(taskId: string, listener: TaskEventListener): TaskSubscriptionAdmission {
    if (this.closed) return { ok: false };
    const existing = this.subscriptions.get(taskId);
    if (existing?.has(listener)) {
      return { ok: true, unsubscribe: () => this.remove(taskId, listener, existing) };
    }
    if (this.liveCount >= this.maxSubscriptions) return { ok: false };
    const listeners = existing ?? new Set<TaskEventListener>();
    if (!existing) this.subscriptions.set(taskId, listeners);
    listeners.add(listener);
    this.liveCount += 1;
    return { ok: true, unsubscribe: () => this.remove(taskId, listener, listeners) };
  }

  publish(taskId: string, event: TaskEvent): void {
    const listeners = this.subscriptions.get(taskId);
    if (!listeners) return;
    for (const listener of Array.from(listeners)) {
      if (!listeners.has(listener)) continue;
      try {
        listener(event);
      } catch (error) {
        this.report(error, taskId);
      }
    }
  }

  /** Releases every listener owned by a task after terminal delivery. */
  release(taskId: string): void {
    const listeners = this.subscriptions.get(taskId);
    if (!listeners) return;
    this.liveCount -= listeners.size;
    listeners.clear();
    this.subscriptions.delete(taskId);
  }

  /** Releases every listener on gateway shutdown. */
  close(): void {
    this.closed = true;
    for (const listeners of this.subscriptions.values()) listeners.clear();
    this.subscriptions.clear();
    this.liveCount = 0;
  }

  private remove(taskId: string, listener: TaskEventListener, owned: Set<TaskEventListener>): void {
    if (this.subscriptions.get(taskId) !== owned) return;
    if (!owned.delete(listener)) return;
    this.liveCount -= 1;
    if (owned.size === 0) this.subscriptions.delete(taskId);
  }

  private report(error: unknown, taskId: string): void {
    if (this.onError) this.onError(error, taskId);
    else console.error('[ophinion/daemon] task event subscription failure', error);
  }
}
