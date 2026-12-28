// Pure growth bounds for the multiline composer, shared with layout tests.

import { COMPOSER_INPUT_MIN_HEIGHT } from './composer-input-rails';

const COMPACT_MAX_HEIGHT = 104;
const COMPACT_SHORT_HEIGHT = 56;
const SHORT_VIEWPORT_MAX_HEIGHT = 520;
const WIDE_MAX_HEIGHT = 240;
const VIEWPORT_HEIGHT_RATIO = 0.28;

export interface ComposerInputBounds {
  readonly minHeight: number;
  readonly maxHeight: number;
}

/**
 * Bounds derived once per layout: the field grows with its text, then scrolls internally,
 * while the cap shrinks with the keyboard-safe height available to the workspace.
 */
export function resolveComposerInputBounds(input: {
  readonly availableHeight: number;
  readonly touch: boolean;
}): ComposerInputBounds {
  const minHeight = input.touch
    ? COMPOSER_INPUT_MIN_HEIGHT.touch
    : COMPOSER_INPUT_MIN_HEIGHT.pointer;
  const available =
    Number.isFinite(input.availableHeight) && input.availableHeight > 0 ? input.availableHeight : 0;
  const compactMax =
    available > 0 && available < SHORT_VIEWPORT_MAX_HEIGHT
      ? COMPACT_SHORT_HEIGHT
      : COMPACT_MAX_HEIGHT;
  const preferredMax = input.touch ? compactMax : WIDE_MAX_HEIGHT;
  if (available === 0) return { minHeight, maxHeight: Math.max(minHeight, preferredMax) };
  const keyboardCap = Math.max(minHeight, Math.floor(available * VIEWPORT_HEIGHT_RATIO));
  return { minHeight, maxHeight: Math.max(minHeight, Math.min(preferredMax, keyboardCap)) };
}
