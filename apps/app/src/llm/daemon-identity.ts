// New file (not derived from Paseo): remembered non-secret daemon identity for cold-start
// catalog hydration. Stores only the bounded daemonId; never tokens, endpoints or secrets.

import { normalizeDaemonId, type AsyncKeyValueStorage } from '@ophinion/client/sync';

export const REMEMBERED_DAEMON_ID_KEY = '@ophinion/llm-daemon-identity/v1';
export const REMEMBERED_DAEMON_ID_VERSION = 1;
export const REMEMBERED_DAEMON_ID_MAX_BYTES = 512;

type ErrorReporter = ((error: unknown, context: string) => void) | undefined;

const queues = new WeakMap<AsyncKeyValueStorage, Promise<void>>();

function runSerialized<T>(storage: AsyncKeyValueStorage, operation: () => Promise<T>): Promise<T> {
  const previous = queues.get(storage) ?? Promise.resolve();
  const result = previous.then(operation, operation);
  queues.set(
    storage,
    result.then(
      () => undefined,
      () => undefined,
    ),
  );
  return result;
}

function removeSafely(
  storage: AsyncKeyValueStorage,
  report: ErrorReporter,
  context: string,
): Promise<void> {
  return storage.removeItem(REMEMBERED_DAEMON_ID_KEY).catch((error: unknown) => {
    report?.(error, context);
  });
}

function parseRemembered(raw: string): string | null | 'corrupt' {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return 'corrupt';
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return 'corrupt';
  const record = parsed as Record<string, unknown>;
  if (record.version !== REMEMBERED_DAEMON_ID_VERSION) return 'corrupt';
  return normalizeDaemonId(record.daemonId);
}

/** Reads the last observed daemon identity; corrupt, oversized or unsupported records are removed. */
export function readRememberedDaemonId(
  storage: AsyncKeyValueStorage,
  onError?: (error: unknown, context: string) => void,
): Promise<string | null> {
  return runSerialized(storage, async () => {
    let raw: string | null;
    try {
      raw = await storage.getItem(REMEMBERED_DAEMON_ID_KEY);
    } catch (error) {
      onError?.(error, 'daemon identity read');
      return null;
    }
    if (raw === null) return null;
    if (new TextEncoder().encode(raw).length > REMEMBERED_DAEMON_ID_MAX_BYTES) {
      await removeSafely(storage, onError, 'daemon identity remove');
      onError?.(
        new RangeError('Remembered daemon identity exceeds the byte bound'),
        'daemon identity',
      );
      return null;
    }
    const parsed = parseRemembered(raw);
    if (parsed === 'corrupt') {
      await removeSafely(storage, onError, 'daemon identity remove');
      onError?.(
        new Error('Remembered daemon identity is corrupt or unsupported'),
        'daemon identity',
      );
      return null;
    }
    if (parsed === null) {
      await removeSafely(storage, onError, 'daemon identity remove');
      return null;
    }
    return parsed;
  });
}

/** Persists the last successfully observed non-secret daemon identity. */
export function rememberDaemonId(
  storage: AsyncKeyValueStorage,
  daemonId: string,
  onError?: (error: unknown, context: string) => void,
): Promise<void> {
  const normalized = normalizeDaemonId(daemonId);
  if (normalized === null) return forgetRememberedDaemonId(storage, onError);
  return runSerialized(storage, async () => {
    try {
      await storage.setItem(
        REMEMBERED_DAEMON_ID_KEY,
        JSON.stringify({
          version: REMEMBERED_DAEMON_ID_VERSION,
          daemonId: normalized,
        }),
      );
    } catch (error) {
      onError?.(error, 'daemon identity write');
    }
  });
}

/** Clears the remembered identity when the connected daemon exposes none or changes scope. */
export function forgetRememberedDaemonId(
  storage: AsyncKeyValueStorage,
  onError?: (error: unknown, context: string) => void,
): Promise<void> {
  return runSerialized(storage, async () => {
    await removeSafely(storage, onError, 'daemon identity remove');
  });
}
