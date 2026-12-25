import { isDesktopStatus, type DesktopStatus } from './bridge-protocol.js';
import { DesktopConnectionError } from './connection.js';

export type DesktopStatusListener = (status: DesktopStatus) => void;

export interface DesktopStatusStore {
  get(): DesktopStatus;
  set(status: DesktopStatus): void;
  subscribe(listener: DesktopStatusListener): () => void;
}

export function createDesktopStatusStore(initial: DesktopStatus): DesktopStatusStore {
  let current: DesktopStatus = { ...initial };
  const listeners = new Set<DesktopStatusListener>();

  return {
    get() {
      return { ...current };
    },
    set(status) {
      if (!isDesktopStatus(status)) {
        throw new TypeError('Desktop status is invalid.');
      }
      current = { ...status };
      for (const listener of [...listeners]) {
        try {
          listener({ ...current });
        } catch {
          // A status listener must not break lifecycle transitions.
        }
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** Maps failures to a bounded reason that never includes token material or stack traces. */
export function safeDesktopStatusReason(error: unknown): string {
  if (error instanceof DesktopConnectionError) {
    const message = error.message.split('\n')[0]?.trim() ?? '';
    if (message.length > 0 && message.length <= 500) return message;
  }
  return 'The local daemon is unavailable.';
}
