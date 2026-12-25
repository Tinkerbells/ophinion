// Bounded structured local log sink for the daemon runtime. Writes JSON lines to a local file
// and rotates fixed-size generations so diagnostics stay bounded without touching task content.

import { appendFileSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import type { StructuredLogEntry, StructuredLogSink } from '../llm/errors.js';

export const DEFAULT_LOG_MAX_BYTES = 1024 * 1024;
export const DEFAULT_LOG_MAX_ENTRY_BYTES = 8 * 1024;
export const DEFAULT_LOG_BACKUPS = 1;
export const DEFAULT_LOG_EVENT_MAX_LENGTH = 128;

export interface BoundedFileLogSinkOptions {
  filePath: string;
  /** Maximum bytes per generation before rotating. */
  maxBytes?: number;
  /** Maximum bytes for one serialized entry; larger entries are replaced by a marker. */
  maxEntryBytes?: number;
  /** Number of rotated generations kept beside the current file. */
  backups?: number;
}

function assertBoundedInteger(value: number, name: string, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`Bounded log sink ${name} must be an integer in [${min}, ${max}]`);
  }
  return value;
}

function truncateText(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  let result = '';
  let used = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char);
    if (used + size > maxBytes) break;
    result += char;
    used += size;
  }
  return result;
}

const MAX_REDACT_DEPTH = 8;
const MAX_REDACT_ENTRIES = 64;
const MAX_REDACT_KEY_LENGTH = 128;

export type LogTextRedactor = (text: string) => string;

function redactLogArray(
  value: unknown[],
  redact: LogTextRedactor,
  depth: number,
  seen: WeakSet<object>,
): unknown[] {
  if (seen.has(value)) return ['[circular]'];
  seen.add(value);
  const result = value
    .slice(0, MAX_REDACT_ENTRIES)
    .map((item) => redactLogValue(item, redact, depth + 1, seen));
  if (value.length > MAX_REDACT_ENTRIES) result.push('[truncated]');
  seen.delete(value);
  return result;
}

function redactLogObject(
  value: object,
  redact: LogTextRedactor,
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  const result: Record<string, unknown> = {};
  const entries = Object.entries(value);
  for (const [key, item] of entries.slice(0, MAX_REDACT_ENTRIES)) {
    const safeKey = truncateText(redact(key), MAX_REDACT_KEY_LENGTH);
    result[safeKey] = redactLogValue(item, redact, depth + 1, seen);
  }
  if (entries.length > MAX_REDACT_ENTRIES) result.truncated = true;
  seen.delete(value);
  return result;
}

function redactLogValue(
  value: unknown,
  redact: LogTextRedactor,
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (typeof value === 'string') return redact(value);
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (value === undefined) return undefined;
  if (depth >= MAX_REDACT_DEPTH) return '[truncated]';
  if (Array.isArray(value)) return redactLogArray(value, redact, depth, seen);
  if (typeof value === 'object') return redactLogObject(value, redact, depth, seen);
  return redact(String(value));
}

/**
 * Wraps a sink so every logged string field is redacted dynamically against the current secret
 * store. This keeps redaction effective after secrets change without exposing secret values.
 */
export function createRedactingLogSink(
  sink: StructuredLogSink,
  redact: LogTextRedactor,
): StructuredLogSink {
  return {
    write(entry) {
      sink.write({
        level: entry.level,
        event: truncateText(redact(entry.event), DEFAULT_LOG_EVENT_MAX_LENGTH),
        ...(entry.fields !== undefined
          ? {
              fields: redactLogValue(entry.fields, redact, 0, new WeakSet()) as Record<
                string,
                unknown
              >,
            }
          : {}),
      });
    },
  };
}

function markerLine(
  entry: StructuredLogEntry,
  originalBytes: number,
  maxEntryBytes: number,
): string {
  const event = truncateText(entry.event, DEFAULT_LOG_EVENT_MAX_LENGTH);
  const candidate = JSON.stringify({
    level: entry.level,
    event,
    fields: { truncated: true, originalBytes },
  });
  if (Buffer.byteLength(candidate) <= maxEntryBytes) return candidate;
  const minimal = JSON.stringify({ level: entry.level, event: 'log.truncated' });
  return Buffer.byteLength(minimal) <= maxEntryBytes
    ? minimal
    : truncateText(minimal, maxEntryBytes);
}

function serializeBounded(entry: StructuredLogEntry, maxEntryBytes: number): string {
  let line: string;
  try {
    line = JSON.stringify(entry);
  } catch {
    line = markerLine(entry, 0, maxEntryBytes);
  }
  const bytes = Buffer.byteLength(line);
  if (bytes <= maxEntryBytes) return line;
  return markerLine(entry, bytes, maxEntryBytes);
}

function removeIfPresent(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== 'ENOENT') throw error;
  }
}

/**
 * Creates a synchronous structured log sink backed by `<filePath>`. Each write is bounded in size
 * and the file rotates through fixed generations, so total retained bytes stay bounded. Write
 * failures propagate to the logger's isolated error hook instead of recursing into logging.
 */
export function createBoundedFileLogSink(options: BoundedFileLogSinkOptions): StructuredLogSink {
  if (typeof options.filePath !== 'string' || options.filePath.trim().length === 0) {
    throw new RangeError('Bounded log sink requires a filePath');
  }
  const maxBytes = assertBoundedInteger(
    options.maxBytes ?? DEFAULT_LOG_MAX_BYTES,
    'maxBytes',
    128,
    1024 * 1024 * 1024,
  );
  const maxEntryBytes = assertBoundedInteger(
    options.maxEntryBytes ?? Math.min(DEFAULT_LOG_MAX_ENTRY_BYTES, maxBytes),
    'maxEntryBytes',
    64,
    maxBytes,
  );
  const backups = assertBoundedInteger(options.backups ?? DEFAULT_LOG_BACKUPS, 'backups', 1, 32);
  const filePath = options.filePath;
  const directory = dirname(filePath);
  let directoryReady = false;
  let size: number | undefined;

  const currentSize = (): number => {
    if (size !== undefined) return size;
    try {
      size = statSync(filePath).size;
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== 'ENOENT') throw error;
      size = 0;
    }
    return size;
  };

  const rotatedPath = (generation: number): string => `${filePath}.${generation}`;

  const rotate = (): void => {
    removeIfPresent(rotatedPath(backups));
    for (let generation = backups - 1; generation >= 1; generation -= 1) {
      try {
        renameSync(rotatedPath(generation), rotatedPath(generation + 1));
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code !== 'ENOENT') throw error;
      }
    }
    try {
      renameSync(filePath, rotatedPath(1));
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== 'ENOENT') throw error;
    }
    size = 0;
  };

  // The trailing newline counts toward maxBytes, so serialized content reserves one byte.
  const contentLimit = Math.min(maxEntryBytes, maxBytes - 1);
  return {
    write(entry) {
      const line = `${serializeBounded(entry, contentLimit)}\n`;
      const lineBytes = Buffer.byteLength(line);
      if (currentSize() > 0 && currentSize() + lineBytes > maxBytes) rotate();
      if (!directoryReady) {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        directoryReady = true;
      }
      appendFileSync(filePath, line, { encoding: 'utf8', mode: 0o600 });
      size = currentSize() + lineBytes;
    },
  };
}
