import {
  CHAT_MESSAGE_MAX_BYTES,
  CHAT_PAGE_MAX_BYTES,
  CHAT_TITLE_MAX_LENGTH,
} from '@ophinion/protocol/llm';

// Desktop transport counts the entire sync envelope, not just the snapshot.
export const PAGE_BYTES = CHAT_PAGE_MAX_BYTES - 4096;
// An active exercise appears in both `activeStep` and its study message. Keep its serialized
// step far enough below half a page that the duplicated active projection plus a maximally
// escaped session summary still fits one bounded transcript page.
export const EXERCISE_STEP_JSON_MAX_BYTES = Math.floor(PAGE_BYTES / 2) - 48 * 1024;
// Leave room for both messages, identifiers, a maximally escaped session summary and one tutor
// effect (three 4096-character fields can escape to roughly 74 KiB) on an append event.
// Learning documents ride the separate single-message study event, never the append event.
const TUTOR_EFFECT_JSON_HEADROOM = 80 * 1024;
const TEXT_JSON_BYTES = (PAGE_BYTES - 32 * 1024 - TUTOR_EFFECT_JSON_HEADROOM) / 2;
const MARKER = '\n[truncated]';

export function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

export function prefix(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const last = text.charCodeAt(limit - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit);
}

export function title(text: string): string {
  return (
    prefix(text.trim().replace(/\s+/gu, ' '), CHAT_TITLE_MAX_LENGTH).trimEnd() || 'New session'
  );
}

function escapedWidth(code: number, utf8: number): number {
  if (code === 34 || code === 92) return 2;
  if (code >= 32) return utf8;
  return code === 8 || code === 9 || code === 10 || code === 12 || code === 13 ? 2 : 6;
}

function utf8Width(code: number): number {
  if (code < 128) return 1;
  if (code < 2048) return 2;
  return code < 65536 ? 3 : 4;
}

/** Node's SQLite reader stops at NUL. Normalize before deriving titles or returning live text. */
export function boundedText(input: string): { text: string; truncated?: true } {
  const text = input
    .slice(0, CHAT_MESSAGE_MAX_BYTES + 1)
    .replaceAll('\0', '\ufffd')
    .replace(/[\ud800-\udfff]/gu, '\ufffd');
  if (text.length * 3 <= CHAT_MESSAGE_MAX_BYTES && text.length * 6 <= TEXT_JSON_BYTES) {
    return { text };
  }
  let bytes = 0;
  let escaped = 0;
  let end = 0;
  for (let index = 0; index < text.length;) {
    const code = text.codePointAt(index)!;
    const width = utf8Width(code);
    bytes += width;
    escaped += escapedWidth(code, width);
    index += code > 0xffff ? 2 : 1;
    if (bytes > CHAT_MESSAGE_MAX_BYTES || escaped > TEXT_JSON_BYTES) {
      return { text: text.slice(0, end) + MARKER, truncated: true };
    }
    if (
      bytes + MARKER.length <= CHAT_MESSAGE_MAX_BYTES &&
      escaped + MARKER.length + 1 <= TEXT_JSON_BYTES
    )
      end = index;
  }
  return { text };
}
