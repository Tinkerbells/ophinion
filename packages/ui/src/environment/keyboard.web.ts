// Copyright 2025-present Mohamed Boudra.
// Modifications Copyright 2026 Ophinion contributors.
// Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
// commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
// Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.

import { resolveWebKeyboardOverlap, type KeyboardSource } from './model';

function readOverlap(): number {
  if (typeof window === 'undefined') return 0;
  const viewport = window.visualViewport;
  if (!viewport) return 0;
  return resolveWebKeyboardOverlap({
    innerHeight: window.innerHeight,
    viewportHeight: viewport.height,
    offsetTop: viewport.offsetTop,
  });
}

function createWebKeyboardSource(): KeyboardSource {
  let height = 0;
  const listeners = new Set<() => void>();
  let detach: (() => void) | null = null;

  const update = () => {
    const next = readOverlap();
    if (next === height) return;
    height = next;
    for (const listener of listeners) listener();
  };

  const attach = () => {
    if (typeof window === 'undefined') return () => {};
    const viewport = window.visualViewport;
    viewport?.addEventListener('resize', update);
    viewport?.addEventListener('scroll', update);
    window.addEventListener('resize', update);
    return () => {
      viewport?.removeEventListener('resize', update);
      viewport?.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  };

  return {
    getSnapshot: () => height,
    subscribe(onChange) {
      listeners.add(onChange);
      if (listeners.size === 1) {
        height = readOverlap();
        detach = attach();
      }
      return () => {
        listeners.delete(onChange);
        if (listeners.size === 0) {
          detach?.();
          detach = null;
        }
      };
    },
  };
}

// On web an overlaid keyboard shrinks the visual viewport inside the layout viewport.
export const defaultKeyboardSource = createWebKeyboardSource();
