// Safe desktop status transitions: daemon lifecycle outcomes become the bounded status exposed
// to the application window. Unknown errors never expose their message, token material or stack.

import type {
  DesktopStatus,
  DesktopStatusOwnership,
  DesktopStatusState,
} from '../bridge-protocol.js';
import { DesktopConnectionError } from '../connection.js';
import { isRecord } from '../guards.js';

const DEFAULT_STATUS_REASON = 'The local daemon is unavailable.';
const MAX_STATUS_REASON_LENGTH = 240;
const SECRET_ASSIGNMENT_PATTERN =
  /\b(?:token|secret|password|passwd|authorization|api[_-]?key)\b\s*[:=]\s*[^\s,;]+/gi;
const OPAQUE_VALUE_PATTERN = /[A-Za-z0-9+/=_-]{40,}/g;

export interface DaemonStatusSink {
  starting(ownership?: DesktopStatusOwnership): void;
  running(ownership: 'owned' | 'attached'): void;
  stopped(ownership?: DesktopStatusOwnership, reason?: string): void;
  errored(ownership: DesktopStatusOwnership, error: unknown): void;
}

export interface DaemonStatusReporter extends DaemonStatusSink {
  status(): DesktopStatus;
}

export interface DesktopStatusStoreLike {
  get(): DesktopStatus;
  set(status: DesktopStatus): void;
}

function errorSafeReason(error: unknown): string | undefined {
  if (error instanceof DesktopConnectionError) return error.message;
  if (isRecord(error) && typeof error.safeReason === 'string') return error.safeReason;
  return undefined;
}

function sanitizeReasonText(raw: string): string | undefined {
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine === undefined) return undefined;
  if (/^at\s+/u.test(firstLine) || /^Error:\s/u.test(firstLine)) return undefined;
  const redacted = firstLine
    .replace(SECRET_ASSIGNMENT_PATTERN, '[redacted]')
    .replace(OPAQUE_VALUE_PATTERN, '[redacted]');
  return redacted.slice(0, MAX_STATUS_REASON_LENGTH);
}

/** Maps any failure to a bounded reason without tokens, secrets or stack traces. */
export function safeDaemonStatusReason(error: unknown): string {
  const raw = errorSafeReason(error);
  if (raw === undefined) return DEFAULT_STATUS_REASON;
  return sanitizeReasonText(raw) ?? DEFAULT_STATUS_REASON;
}

function makeStatus(
  state: DesktopStatusState,
  ownership: DesktopStatusOwnership,
  reason?: string,
): DesktopStatus {
  if (reason === undefined) return { state, ownership };
  const sanitized = sanitizeReasonText(reason);
  return sanitized === undefined ? { state, ownership } : { state, ownership, reason: sanitized };
}

/** Reports daemon lifecycle transitions into the shared desktop status store. */
export function createDaemonStatusReporter(store: DesktopStatusStoreLike): DaemonStatusReporter {
  function apply(status: DesktopStatus): void {
    store.set(status);
  }

  return {
    starting(ownership = 'none') {
      apply(makeStatus('starting', ownership));
    },
    running(ownership) {
      apply(makeStatus('running', ownership));
    },
    stopped(ownership = 'none', reason) {
      apply(makeStatus('stopped', ownership, reason));
    },
    errored(ownership, error) {
      apply(makeStatus('errored', ownership, safeDaemonStatusReason(error)));
    },
    status() {
      return store.get();
    },
  };
}
