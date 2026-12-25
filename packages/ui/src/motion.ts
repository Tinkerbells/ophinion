import { useSyncExternalStore } from 'react';
import { AccessibilityInfo, type NativeEventSubscription } from 'react-native';
import { useReducedMotion as useInitialPreference } from 'react-native-reanimated';

export const motion = {
  fast: 250,
  quick: 150,
  micro: 80,
  hoverIn: 120,
  hoverOut: 200,
  medium: 350,
  slow: 400,
  ease: [0.22, 1, 0.36, 1] as const,
} as const;

// Reanimated captures the startup preference. Share one live subscription across controls.
let preference: boolean | undefined;
const listeners = new Set<() => void>();
let subscription: NativeEventSubscription | undefined;
function update(value: boolean) {
  preference = value;
  for (const notify of listeners) notify();
}
function subscribe(notify: () => void) {
  listeners.add(notify);
  if (listeners.size === 1) {
    subscription = AccessibilityInfo.addEventListener('reduceMotionChanged', update);
    void AccessibilityInfo.isReduceMotionEnabled().then(update);
  }
  return () => {
    listeners.delete(notify);
    if (!listeners.size) subscription?.remove();
  };
}
const snapshot = () => preference;
export function useReducedMotion(): boolean {
  const initial = useInitialPreference();
  return useSyncExternalStore(subscribe, snapshot, snapshot) ?? initial;
}
