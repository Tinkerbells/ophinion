// New file (not derived from Paseo): Alt+L focuses the composer on web (Ctrl+L is browser-reserved).

import { useEffect, type RefObject } from 'react';
import type { TextInput } from 'react-native';

export const COMPOSER_FOCUS_HINT = 'Alt+L to focus';

export function useComposerFocusShortcut(
  inputRef: RefObject<TextInput | null>,
  expanded: boolean,
  onExitExpanded?: () => void,
): void {
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || document.querySelector('dialog[open]')) return;
      if (event.key === 'Escape' && expanded && onExitExpanded !== undefined) {
        event.preventDefault();
        onExitExpanded();
        return;
      }
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.code !== 'KeyL' && event.key.toLowerCase() !== 'l') return;
      event.preventDefault();
      inputRef.current?.focus();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [expanded, inputRef, onExitExpanded]);
}
