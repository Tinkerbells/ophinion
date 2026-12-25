// New file (not derived from Paseo): native composer has no focus shortcut hint.

/* eslint-disable @typescript-eslint/no-unused-vars -- native stub has no web shortcut */
import type { RefObject } from 'react';
import type { TextInput } from 'react-native';

export const COMPOSER_FOCUS_HINT: string | null = null;

export function useComposerFocusShortcut(
  inputRef: RefObject<TextInput | null>,
  expanded: boolean,
  onExitExpanded?: () => void,
): void {
  return;
}
