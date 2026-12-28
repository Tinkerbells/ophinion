// New file (not derived from Paseo): web keyboard submission and palette navigation for the composer field.

import type { NativeSyntheticEvent, TextInputKeyPressEventData } from 'react-native';

export type ComposerPaletteKey = 'next' | 'previous' | 'select' | 'dismiss';

interface WebKeyEvent {
  readonly nativeEvent?: {
    readonly key?: string;
    readonly isComposing?: boolean;
  };
  readonly key?: string;
  readonly shiftKey?: boolean;
  readonly altKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly isComposing?: boolean;
}

function webKey(event: NativeSyntheticEvent<TextInputKeyPressEventData>): WebKeyEvent {
  return event as unknown as WebKeyEvent;
}

function eventKey(event: WebKeyEvent): string | undefined {
  return event.nativeEvent?.key ?? event.key;
}

function isComposing(event: WebKeyEvent): boolean {
  return event.nativeEvent?.isComposing === true || event.isComposing === true;
}

function hasCommandModifier(event: WebKeyEvent): boolean {
  return event.altKey === true || event.ctrlKey === true || event.metaKey === true;
}

/** Enter submits; Shift+Enter and IME composition insert a newline. */
export function isComposerSubmitKey(
  event: NativeSyntheticEvent<TextInputKeyPressEventData>,
): boolean {
  const web = webKey(event);
  if (eventKey(web) !== 'Enter' || web.shiftKey === true) return false;
  if (isComposing(web)) return false;
  return true;
}

/** Maps navigation keys while the slash-command palette is open; composing and modified keys pass through. */
export function composerPaletteKey(
  event: NativeSyntheticEvent<TextInputKeyPressEventData>,
): ComposerPaletteKey | null {
  const web = webKey(event);
  if (isComposing(web) || hasCommandModifier(web)) return null;
  const key = eventKey(web);
  if (key === 'ArrowDown') return 'next';
  if (key === 'ArrowUp') return 'previous';
  if (key === 'Escape') return 'dismiss';
  if (key === 'Tab') return web.shiftKey === true ? null : 'select';
  if (key === 'Enter') return web.shiftKey === true ? null : 'select';
  return null;
}
