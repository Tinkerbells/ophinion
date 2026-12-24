/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

// Pending hold, persistence LRU and backoff tests.

import { describe, expect, test, vi } from 'vitest';
import { RetryPolicy } from './backoff.js';
import {
  MAX_PENDING_BYTES,
  MAX_PENDING_FRAMES,
  PendingFrameQueue,
  PendingHoldOverflowError,
  pendingFrameBytes,
} from './pending-hold.js';
import { createMemorySyncPersistence } from './persistence.js';
import { createManualScheduler, liveFrame, type TestItem } from './test-utils/fake-host.js';

const frame = (syncId: number, text = 'x') =>
  liveFrame('e1', syncId - 1, syncId, { id: `i${syncId}`, text } as TestItem);

describe('PendingFrameQueue', () => {
  test('tracks exact count and UTF-8 byte boundaries, including multibyte payloads', () => {
    const sample = frame(1, '€');
    const bytes = pendingFrameBytes(sample);
    expect(bytes).toBe(new TextEncoder().encode(JSON.stringify(sample)).length);
    const queue = new PendingFrameQueue({ maxFrames: 2, maxBytes: bytes * 2 });
    expect(queue.admit(sample)).toBe(true);
    expect(queue.admit(frame(2, '€'))).toBe(true);
    expect(queue.size).toBe(2);
    expect(queue.bytes).toBe(bytes * 2);
    expect(queue.admit(frame(3, '€'))).toBe(false);
    expect(queue.bytes).toBe(bytes * 2);
  });

  test('one frame over byte budget fails; freed capacity is reusable in FIFO order', () => {
    const first = frame(1, 'a');
    const second = frame(2, 'bb');
    const firstBytes = pendingFrameBytes(first);
    const queue = new PendingFrameQueue({ maxFrames: 8, maxBytes: firstBytes });
    expect(queue.admit(first)).toBe(true);
    expect(queue.admit(second)).toBe(false);
    expect(queue.peek()).toBe(first);
    const consumed = queue.consumeHead();
    expect(consumed).toBe(first);
    expect(queue.bytes).toBe(0);
    expect(queue.isEmpty).toBe(true);
    expect(queue.consumeHead()).toBeNull();
    const secondBytes = pendingFrameBytes(second);
    const larger = new PendingFrameQueue({ maxFrames: 8, maxBytes: secondBytes });
    expect(larger.admit(second)).toBe(true);
    expect(larger.bytes).toBe(secondBytes);
  });

  test('defaults reach 1024 frames and the overflow error message names pending', () => {
    const queue = new PendingFrameQueue();
    for (let index = 0; index < MAX_PENDING_FRAMES; index += 1) {
      expect(queue.admit(frame(index + 1))).toBe(true);
    }
    expect(queue.admit(frame(MAX_PENDING_FRAMES + 1))).toBe(false);
    const error = new PendingHoldOverflowError(MAX_PENDING_FRAMES, MAX_PENDING_BYTES);
    expect(error.message).toContain('pending');
    expect(queue.maxBytes).toBe(MAX_PENDING_BYTES);
  });
});

describe('createMemorySyncPersistence', () => {
  test('evicts least recently used beyond capacity and reports delete/save errors', () => {
    const persistence = createMemorySyncPersistence<string>({ maxEntries: 2 });
    persistence.save('a', { cursor: { epoch: 'e', afterSyncId: 1 }, state: 'A', hasOlder: false });
    persistence.save('b', { cursor: { epoch: 'e', afterSyncId: 2 }, state: 'B', hasOlder: false });
    const loadState = (key: string): unknown => {
      const loaded = persistence.load(key);
      return loaded instanceof Promise ? null : (loaded?.state ?? null);
    };
    expect(loadState('a')).toBe('A');
    persistence.save('c', { cursor: { epoch: 'e', afterSyncId: 3 }, state: 'C', hasOlder: false });
    expect(loadState('a')).toBe('A');
    expect(persistence.load('b')).toBeNull();
    expect(loadState('c')).toBe('C');
    persistence.delete('c');
    expect(persistence.load('c')).toBeNull();

    const onError = vi.fn();
    const wrapped = createMemorySyncPersistence<string>({ maxEntries: 1, onError });
    wrapped.save('k', { cursor: { epoch: 'e', afterSyncId: 1 }, state: 'S', hasOlder: false });
    const loaded = wrapped.load('k');
    expect(loaded instanceof Promise ? null : loaded?.state).toBe('S');
    wrapped.delete('k');
    expect(wrapped.load('k')).toBeNull();
    expect(onError).not.toHaveBeenCalled();
  });
});

describe('RetryPolicy', () => {
  test('doubles up to cap, resets, and clears scheduled timers', () => {
    const scheduler = createManualScheduler();
    const policy = new RetryPolicy({ initialMs: 1000, maxMs: 30000, scheduler });
    const calls: number[] = [];
    policy.schedule(() => calls.push(1));
    expect(scheduler.lastDelay).toBe(1000);
    scheduler.runNext();
    policy.schedule(() => calls.push(2));
    expect(scheduler.lastDelay).toBe(2000);
    scheduler.runNext();
    for (let index = 0; index < 8; index += 1) {
      policy.schedule(() => calls.push(3));
      scheduler.runNext();
    }
    expect(scheduler.lastDelay).toBe(30000);
    policy.schedule(() => calls.push(4));
    policy.reset();
    policy.cancel();
    expect(scheduler.pending).toBe(0);
    policy.schedule(() => calls.push(5));
    expect(scheduler.lastDelay).toBe(1000);
    expect(calls).toEqual([1, 2, 3, 3, 3, 3, 3, 3, 3, 3]);
  });
});
