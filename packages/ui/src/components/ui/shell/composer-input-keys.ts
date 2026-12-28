// New file (not derived from Paseo): native multiline keyboards keep Enter for a new line.

/* eslint-disable @typescript-eslint/no-unused-vars -- native stub inspects no key event */
import type { NativeSyntheticEvent, TextInputKeyPressEventData } from 'react-native';

export type ComposerPaletteKey = 'next' | 'previous' | 'select' | 'dismiss';

export function isComposerSubmitKey(
  event: NativeSyntheticEvent<TextInputKeyPressEventData>,
): boolean {
  return false;
}

export function composerPaletteKey(
  event: NativeSyntheticEvent<TextInputKeyPressEventData>,
): ComposerPaletteKey | null {
  return null;
}
