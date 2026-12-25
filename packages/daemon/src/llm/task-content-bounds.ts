import { LLM_TASK_RESULT_MAX_LENGTH } from '@ophinion/protocol/llm';

/** Shared per-field character limit matching the TaskContentSnapshot/Delta protocol schema. */
export const TASK_CONTENT_MAX_CHARS = LLM_TASK_RESULT_MAX_LENGTH;
export const DEFAULT_TASK_CONTENT_MAX_ACCUMULATED_BYTES = 1024 * 1024;

export interface TaskContentAppendLimits {
  maxChars: number;
  maxBytes: number;
}

export interface TaskContentAppendResult {
  text: string;
  appended: string;
  bytes: number;
  truncated: boolean;
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) low = mid;
    else high = mid - 1;
  }
  if (low > 0 && low < text.length) {
    const code = text.charCodeAt(low - 1);
    if (code >= 0xd800 && code <= 0xdbff) low -= 1;
  }
  return text.slice(0, low);
}

/**
 * Appends text under both the protocol character limit and the byte bound. Returns the exact
 * appended slice so live deltas and terminal reconciliation truncate identically.
 */
export function appendBoundedTaskContent(
  current: string,
  currentBytes: number,
  addition: string,
  limits: TaskContentAppendLimits,
): TaskContentAppendResult {
  if (addition.length === 0) {
    return { text: current, appended: '', bytes: currentBytes, truncated: false };
  }
  if (current.length >= limits.maxChars || currentBytes >= limits.maxBytes) {
    return { text: current, appended: '', bytes: currentBytes, truncated: true };
  }
  let slice = addition;
  let truncated = false;
  const remainingChars = limits.maxChars - current.length;
  if (slice.length > remainingChars) {
    slice = slice.slice(0, remainingChars);
    truncated = true;
  }
  const remainingBytes = limits.maxBytes - currentBytes;
  let sliceBytes = Buffer.byteLength(slice, 'utf8');
  if (sliceBytes > remainingBytes) {
    slice = truncateUtf8(slice, remainingBytes);
    sliceBytes = Buffer.byteLength(slice, 'utf8');
    truncated = true;
  }
  return {
    text: current + slice,
    appended: slice,
    bytes: currentBytes + sliceBytes,
    truncated,
  };
}
