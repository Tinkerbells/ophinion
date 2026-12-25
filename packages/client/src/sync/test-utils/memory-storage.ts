// Injectable async key-value storage test double with operation tracking.

import type { AsyncKeyValueStorage } from '../persistent-persistence.js';

export interface PendingStorageOperation {
  readonly kind: 'get' | 'set' | 'remove' | 'keys';
  readonly key?: string;
  release(): void;
}

export class MemoryKeyValueStorage implements AsyncKeyValueStorage {
  readonly entries = new Map<string, string>();
  readonly operations: PendingStorageOperation[] = [];
  activeOperations = 0;
  maxActiveOperations = 0;
  private paused = false;
  private readonly pending: Array<{
    kind: PendingStorageOperation['kind'];
    key?: string;
    finish: () => void;
  }> = [];

  hold(): void {
    this.paused = true;
  }

  releaseAll(): void {
    this.paused = false;
    while (this.pending.length > 0) {
      const operation = this.pending.shift();
      operation?.finish();
    }
  }

  releaseNext(): void {
    const operation = this.pending.shift();
    operation?.finish();
  }

  failNext: Error | null = null;

  private async gate<T>(
    kind: PendingStorageOperation['kind'],
    key: string | undefined,
    operation: () => T,
  ): Promise<T> {
    this.activeOperations += 1;
    this.maxActiveOperations = Math.max(this.maxActiveOperations, this.activeOperations);
    const run = async (): Promise<T> => {
      try {
        if (this.failNext) {
          const error = this.failNext;
          this.failNext = null;
          throw error;
        }
        return operation();
      } finally {
        this.activeOperations -= 1;
      }
    };
    if (!this.paused) {
      try {
        return await run();
      } finally {
        // no queue
      }
    }
    return new Promise<T>((resolve, reject) => {
      const entry = {
        kind,
        key,
        finish: () => {
          void run().then(resolve, reject);
        },
      };
      this.pending.push(entry);
      this.operations.push({
        kind,
        ...(key !== undefined ? { key } : {}),
        release: entry.finish,
      });
    });
  }

  async getItem(key: string): Promise<string | null> {
    return this.gate('get', key, () => this.entries.get(key) ?? null);
  }

  async setItem(key: string, value: string): Promise<void> {
    return this.gate('set', key, () => {
      this.entries.set(key, value);
    });
  }

  async removeItem(key: string): Promise<void> {
    return this.gate('remove', key, () => {
      this.entries.delete(key);
    });
  }

  async getAllKeys(): Promise<readonly string[]> {
    return this.gate('keys', undefined, () => Array.from(this.entries.keys()));
  }

  serialized(): string {
    return JSON.stringify(Array.from(this.entries.entries()));
  }
}
