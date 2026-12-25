// New file (not derived from Paseo): web keyboard submission for the composer field.

import type { NativeSyntheticEvent, TextInputKeyPressEventData } from 'react-native';

interface WebKeyEvent {
  readonly nativeEvent?: {
    readonly key?: string;
    readonly isComposing?: boolean;
  };
  readonly key?: string;
  readonly shiftKey?: boolean;
  readonly isComposing?: boolean;
}

/** Enter submits; Shift+Enter and IME composition insert a newline. */
export function isComposerSubmitKey(
  event: NativeSyntheticEvent<TextInputKeyPressEventData>,
): boolean {
  const web = event as unknown as WebKeyEvent;
  const key = web.nativeEvent?.key ?? web.key;
  if (key !== 'Enter' || web.shiftKey === true) return false;
  if (web.nativeEvent?.isComposing === true || web.isComposing === true) return false;
  return true;
}
