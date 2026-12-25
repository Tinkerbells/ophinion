import { AccessibilityInfo, findNodeHandle, type Text } from 'react-native';

export function focusOnMount(element: Text | null) {
  if (!element) return;
  const frame = requestAnimationFrame(() => {
    const node = findNodeHandle(element);
    if (node !== null) AccessibilityInfo.setAccessibilityFocus(node);
  });
  return () => cancelAnimationFrame(frame);
}
