// Copyright 2025-present Mohamed Boudra.
// Modifications Copyright 2026 Ophinion contributors.
// Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
// commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
// Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.

import {
  createContext,
  useContext,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { defaultKeyboardSource } from './keyboard';
import {
  nextKeyboardBaseline,
  resolveLayout,
  type KeyboardBaselineSnapshot,
  type Layout,
} from './model';
import { defaultPointerSource } from './pointer';

const LayoutContext = createContext<Layout | null>(null);

/**
 * Owns viewport dimensions, safe-area insets, keyboard occlusion and the primary pointer.
 * The app wraps it in SafeAreaProvider so `useSafeAreaInsets` has a root.
 */
export function LayoutProvider({ children }: { readonly children: ReactNode }) {
  const { width, height } = useWindowDimensions();
  const safeArea = useSafeAreaInsets();
  const pointer = useSyncExternalStore(
    defaultPointerSource.subscribe,
    defaultPointerSource.getSnapshot,
    defaultPointerSource.getSnapshot,
  );
  const keyboardHeight = useSyncExternalStore(
    defaultKeyboardSource.subscribe,
    defaultKeyboardSource.getSnapshot,
    defaultKeyboardSource.getSnapshot,
  );

  const baselineRef = useRef<KeyboardBaselineSnapshot>({
    width,
    height,
    keyboardHeight,
    baselineHeight: height,
  });
  const baselineHeight = nextKeyboardBaseline(baselineRef.current, {
    width,
    height,
    keyboardHeight,
  });
  baselineRef.current = { width, height, keyboardHeight, baselineHeight };

  const layout = useMemo(
    () =>
      resolveLayout({
        width,
        height,
        baselineHeight,
        pointer,
        keyboardHeight,
        insets: {
          top: safeArea.top,
          bottom: safeArea.bottom,
          left: safeArea.left,
          right: safeArea.right,
        },
      }),
    [
      width,
      height,
      baselineHeight,
      pointer,
      keyboardHeight,
      safeArea.top,
      safeArea.bottom,
      safeArea.left,
      safeArea.right,
    ],
  );

  return <LayoutContext.Provider value={layout}>{children}</LayoutContext.Provider>;
}

export function useLayout(): Layout {
  const layout = useContext(LayoutContext);
  if (layout === null) {
    throw new Error('useLayout must be used inside LayoutProvider');
  }
  return layout;
}
