import type { Text } from 'react-native';

import { focusTarget } from './focus-target';

export function focusOnMount(element: Text | null) {
  if (!element) return;
  const frame = requestAnimationFrame(() => focusTarget(element));
  return () => cancelAnimationFrame(frame);
}
