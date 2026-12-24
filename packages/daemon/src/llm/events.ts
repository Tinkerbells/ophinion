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
