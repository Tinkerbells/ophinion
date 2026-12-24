/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

// Adapted from Paseo's sync registry: bounded exponential backoff with an injectable scheduler.

export interface RetryScheduler {
  setTimeout(handler: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
  now?(): number;
}

const defaultScheduler: RetryScheduler = {
  setTimeout: (handler, delayMs) => setTimeout(handler, delayMs),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
};

export interface RetryPolicyOptions {
  /** First retry delay. Default 1000 ms. */
  initialMs?: number;
  /** Maximum retry delay. Default 30000 ms. */
  maxMs?: number;
  /** Growth factor per consecutive failure. Default 2. */
  factor?: number;
  scheduler?: RetryScheduler;
}

/** One timer per partition; each scheduled retry supersedes the previous one. */
export class RetryPolicy {
  readonly initialMs: number;
  readonly maxMs: number;
  readonly factor: number;
  private readonly scheduler: RetryScheduler;
  private timer: unknown = null;
  private currentMs: number;

  constructor(options: RetryPolicyOptions = {}) {
    this.initialMs = options.initialMs ?? 1000;
    this.maxMs = options.maxMs ?? 30000;
    this.factor = options.factor ?? 2;
    this.scheduler = options.scheduler ?? defaultScheduler;
    this.currentMs = this.initialMs;
  }

  /** Delay of the next retry without scheduling it. */
  get nextDelayMs(): number {
    return this.currentMs;
  }

  reset(): void {
    this.currentMs = this.initialMs;
  }

  hasTimer(): boolean {
    return this.timer !== null;
  }

  /**
   * Schedules `handler` after the next delay and advances the delay for the following failure,
   * capped at `maxMs`. Replaces any pending timer.
   */
  schedule(handler: () => void): number {
    this.cancel();
    const delay = this.currentMs;
    this.currentMs = Math.min(this.currentMs * this.factor, this.maxMs);
    this.timer = this.scheduler.setTimeout(() => {
      this.timer = null;
      handler();
    }, delay);
    return delay;
  }

  cancel(): void {
    if (this.timer === null) return;
    this.scheduler.clearTimeout(this.timer);
    this.timer = null;
  }
}
