/**
 * Daemon-global monotonic sync id allocator. One instance per daemon composition root; the
 * in-memory implementation starts at 0 and the first allocated id is 1.
 */
export class SyncSequencer {
  private value: number;

  constructor(initial = 0) {
    assertSyncId(initial, 'initial value');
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

  /**
   * Raises the position to at least `position` after restoring durable state. Never moves
   * backwards, so positions observed in this process stay monotonic.
   */
  advanceTo(position: number): void {
    assertSyncId(position, 'position');
    if (position > this.value) this.value = position;
  }
}

function assertSyncId(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`SyncSequencer ${name} must be a non-negative safe integer`);
  }
}
