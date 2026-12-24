/**
 * Daemon-global monotonic sync id allocator. One instance per daemon composition root; the
 * in-memory implementation starts at 0 and the first allocated id is 1.
 */
export class SyncSequencer {
  private value: number;

  constructor(initial = 0) {
    if (!Number.isSafeInteger(initial) || initial < 0) {
      throw new RangeError(`SyncSequencer initial value must be a non-negative safe integer`);
    }
    this.value = initial;
  }

  current(): number {
    return this.value;
  }

  next(): number {
    if (this.value >= Number.MAX_SAFE_INTEGER) {
      throw new RangeError('Sync id space exhausted');
    }
    this.value += 1;
    return this.value;
  }
}
