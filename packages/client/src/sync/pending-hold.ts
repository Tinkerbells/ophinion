/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

// Adapted from Paseo's sync registry: bounded pending live-frame queue with a ring/index layout.

import type { SyncUpdatePayload } from '@ophinion/protocol/sync/descriptor';

/** Default live-frame count held while a partition catches up. */
export const MAX_PENDING_FRAMES = 1024;
/** Default UTF-8 JSON bytes held while a partition catches up. */
export const MAX_PENDING_BYTES = 4 * 1024 * 1024;

const encoder = new TextEncoder();

/** Raised when a frame would exceed the pending hold budgets. Message names the pending hold. */
export class PendingHoldOverflowError extends Error {
  readonly maxFrames: number;
  readonly maxBytes: number;

  constructor(maxFrames: number, maxBytes: number) {
    super(`Sync pending hold exceeded ${maxFrames} frames or ${maxBytes} bytes during catch-up`);
    this.name = 'PendingHoldOverflowError';
    this.maxFrames = maxFrames;
    this.maxBytes = maxBytes;
  }
}

/** Exact UTF-8 JSON byte size of one frame. */
export function pendingFrameBytes(frame: SyncUpdatePayload<unknown>): number {
  return encoder.encode(JSON.stringify(frame)).byteLength;
}

export interface PendingHoldOptions {
  maxFrames?: number;
  maxBytes?: number;
}

/**
 * Bounded FIFO of live frames with a ring buffer and head index. Per-frame byte size is computed
 * once at admission and stored beside the frame, so consuming the head frees capacity exactly.
 */
export class PendingFrameQueue {
  readonly maxFrames: number;
  readonly maxBytes: number;
  private readonly ring: ({ frame: SyncUpdatePayload<unknown>; bytes: number } | undefined)[];
  private head = 0;
  private count = 0;
  private totalBytes = 0;

  constructor(options: PendingHoldOptions = {}) {
    this.maxFrames = options.maxFrames ?? MAX_PENDING_FRAMES;
    this.maxBytes = options.maxBytes ?? MAX_PENDING_BYTES;
    if (!Number.isSafeInteger(this.maxFrames) || this.maxFrames < 1 || this.maxFrames > 65_536) {
      throw new RangeError('Pending hold maxFrames must be an integer between 1 and 65536');
    }
    if (!Number.isSafeInteger(this.maxBytes) || this.maxBytes < 1) {
      throw new RangeError('Pending hold maxBytes must be a positive safe integer');
    }
    this.ring = new Array(this.maxFrames).fill(undefined);
  }

  /** Historical accessor name used by callers that inspect occupancy. */
  get size(): number {
    return this.count;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  get isEmpty(): boolean {
    return this.count === 0;
  }

  /** Retains `frame` unless either budget would be exceeded. */
  admit(frame: SyncUpdatePayload<unknown>): boolean {
    if (this.count >= this.maxFrames) return false;
    const bytes = pendingFrameBytes(frame);
    if (this.totalBytes + bytes > this.maxBytes) return false;
    const tail = (this.head + this.count) % this.maxFrames;
    this.ring[tail] = { frame, bytes };
    this.count += 1;
    this.totalBytes += bytes;
    return true;
  }

  /** Removes and returns the head frame, freeing its bytes. */
  consumeHead(): SyncUpdatePayload<unknown> | null {
    if (this.count === 0) return null;
    const entry = this.ring[this.head];
    this.ring[this.head] = undefined;
    this.head = (this.head + 1) % this.maxFrames;
    this.count -= 1;
    this.totalBytes -= entry?.bytes ?? 0;
    return entry?.frame ?? null;
  }

  /** The head frame without removing it, or null when empty. */
  peek(): SyncUpdatePayload<unknown> | null {
    if (this.count === 0) return null;
    return this.ring[this.head]?.frame ?? null;
  }

  /** Alias kept for callers that name the head explicitly. */
  peekHead(): SyncUpdatePayload<unknown> | null {
    return this.peek();
  }

  clear(): void {
    this.ring.fill(undefined);
    this.head = 0;
    this.count = 0;
    this.totalBytes = 0;
  }
}

export function createPendingHoldError(
  maxFrames = MAX_PENDING_FRAMES,
  maxBytes = MAX_PENDING_BYTES,
): PendingHoldOverflowError {
  return new PendingHoldOverflowError(maxFrames, maxBytes);
}
