import { AccessibilityInfo, findNodeHandle } from 'react-native';

type NativeFocusTarget = Parameters<typeof findNodeHandle>[0];

function toNativeFocusTarget(element: unknown): NativeFocusTarget {
  if (element === null || element === undefined) return null;
  if (typeof element === 'number') return element;
  if (typeof element !== 'object' && typeof element !== 'function') return null;
  // Mounted React Native refs are component or host instances accepted by findNodeHandle.
  const target = element as NativeFocusTarget;
  return target;
}

/** Moves platform focus to a mounted native component or host handle. */
export function focusTarget(element: unknown): void {
  const target = toNativeFocusTarget(element);
  if (target === null) return;
  const node = findNodeHandle(target);
  if (node !== null) AccessibilityInfo.setAccessibilityFocus(node);
}
