// Copyright 2025-present Mohamed Boudra.
// Modifications Copyright 2026 Ophinion contributors.
// Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
// commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
// Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.

import { Keyboard } from 'react-native';
import type { KeyboardSource } from './model';

function createNativeKeyboardSource(): KeyboardSource {
  let height = 0;
  const listeners = new Set<() => void>();
  let subscriptions: Array<{ remove(): void }> = [];

  const update = (next: number) => {
    const nextHeight = Number.isFinite(next) && next > 0 ? next : 0;
    if (nextHeight === height) return;
    height = nextHeight;
    for (const listener of listeners) listener();
  };

  return {
    getSnapshot: () => height,
    subscribe(onChange) {
      listeners.add(onChange);
      if (listeners.size === 1) {
        subscriptions = [
          Keyboard.addListener('keyboardDidShow', (event) => {
            update(event.endCoordinates.height);
          }),
          Keyboard.addListener('keyboardDidHide', () => {
            update(0);
          }),
        ];
      }
      return () => {
        listeners.delete(onChange);
        if (listeners.size === 0) {
          for (const subscription of subscriptions) subscription.remove();
          subscriptions = [];
        }
      };
    },
  };
}

// Native builds report on-screen keyboard height; Metro resolves keyboard.web.ts on web.
export const defaultKeyboardSource = createNativeKeyboardSource();
