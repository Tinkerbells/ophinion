// Copyright 2025-present Mohamed Boudra.
// Modifications Copyright 2026 Ophinion contributors.
// Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
// commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
// Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.

import { describe, expect, it } from 'vitest';
import {
  COMPACT_VIEWPORT_MAX_WIDTH,
  isCompactWidth,
  nextKeyboardBaseline,
  resolveKeyboardInset,
  resolveLayout,
  resolvePrimaryPointer,
  resolveWebKeyboardOverlap,
} from './model';
import { defaultPointerSource } from './pointer';

const NO_INSETS = { top: 0, bottom: 0, left: 0, right: 0 };
const NullWidth = Number.NaN;

describe('layout width and density', () => {
  it('uses compact touch layout below 600 units and wide pointer layout at 600 with a fine pointer', () => {
    expect(COMPACT_VIEWPORT_MAX_WIDTH).toBe(600);
    expect(isCompactWidth(599)).toBe(true);
    expect(isCompactWidth(600)).toBe(false);
    expect(isCompactWidth(NullWidth)).toBe(true);

    const compact = resolveLayout({
      width: 599,
      height: 800,
      insets: NO_INSETS,
      pointer: 'fine',
    });
    expect(compact).toMatchObject({
      compact: true,
      touch: true,
      controlHeight: 44,
      smallHeight: 44,
      width: 599,
      height: 800,
    });

    const wide = resolveLayout({
      width: 600,
      height: 800,
      insets: NO_INSETS,
      pointer: 'fine',
    });
    expect(wide).toMatchObject({
      compact: false,
      touch: false,
      controlHeight: 32,
      smallHeight: 28,
    });
  });

  it('keeps touch density for coarse pointers at wide widths and in compact layouts', () => {
    const tablet = resolveLayout({
      width: 900,
      height: 1200,
      insets: NO_INSETS,
      pointer: 'coarse',
    });
    expect(tablet).toMatchObject({
      compact: false,
      touch: true,
      controlHeight: 44,
      smallHeight: 44,
    });

    const compactPointer = resolveLayout({
      width: 599,
      height: 900,
      insets: NO_INSETS,
      pointer: 'fine',
    });
    expect(compactPointer).toMatchObject({ compact: true, touch: true });
  });

  it('treats unknown pointer input conservatively as touch', () => {
    expect(resolvePrimaryPointer(false, false)).toBe('unknown');
    expect(resolvePrimaryPointer(true, false)).toBe('fine');
    expect(resolvePrimaryPointer(false, true)).toBe('coarse');
    expect(resolvePrimaryPointer(true, true)).toBe('coarse');

    const layout = resolveLayout({
      width: 1024,
      height: 768,
      insets: NO_INSETS,
      pointer: 'unknown',
    });
    expect(layout).toMatchObject({
      compact: false,
      touch: true,
      controlHeight: 44,
      smallHeight: 44,
    });
  });

  it('recognizes native as touch-primary', () => {
    expect(defaultPointerSource.getSnapshot()).toBe('coarse');
    const layout = resolveLayout({
      width: 1280,
      height: 800,
      insets: NO_INSETS,
      pointer: defaultPointerSource.getSnapshot(),
    });
    expect(layout).toMatchObject({
      compact: false,
      touch: true,
      controlHeight: 44,
      smallHeight: 44,
    });
  });

  it('treats unknown width as compact and touch with a zero width', () => {
    const layout = resolveLayout({
      width: NullWidth,
      height: 800,
      insets: NO_INSETS,
      pointer: 'fine',
    });
    expect(layout).toMatchObject({ compact: true, touch: true, width: 0, height: 800 });
  });
});

describe('keyboard occlusion', () => {
  const insets = { top: 24, bottom: 34, left: 0, right: 0 };

  it('keeps keyboard clearance across rotation in overlay and resized viewports', () => {
    const overlayOpen = nextKeyboardBaseline(
      { width: 390, height: 844, keyboardHeight: 0, baselineHeight: 844 },
      { width: 390, height: 844, keyboardHeight: 300 },
    );
    expect(overlayOpen).toBe(844);
    expect(
      resolveKeyboardInset({
        keyboardHeight: 300,
        viewportHeight: 844,
        baselineHeight: overlayOpen,
        bottomInset: 34,
      }),
    ).toBe(266);
    const overlayRotated = nextKeyboardBaseline(
      { width: 390, height: 844, keyboardHeight: 300, baselineHeight: 844 },
      { width: 844, height: 390, keyboardHeight: 300 },
    );
    expect(overlayRotated).toBe(390);
    expect(
      resolveKeyboardInset({
        keyboardHeight: 300,
        viewportHeight: 390,
        baselineHeight: overlayRotated,
        bottomInset: 34,
      }),
    ).toBe(266);

    const resizedOpen = nextKeyboardBaseline(
      { width: 390, height: 844, keyboardHeight: 0, baselineHeight: 844 },
      { width: 390, height: 544, keyboardHeight: 300 },
    );
    expect(resizedOpen).toBe(844);
    expect(
      resolveKeyboardInset({
        keyboardHeight: 300,
        viewportHeight: 544,
        baselineHeight: resizedOpen,
        bottomInset: 34,
      }),
    ).toBe(0);
    const resizedRotated = nextKeyboardBaseline(
      { width: 390, height: 544, keyboardHeight: 300, baselineHeight: 844 },
      { width: 844, height: 90, keyboardHeight: 300 },
    );
    expect(resizedRotated).toBe(390);
    expect(
      resolveKeyboardInset({
        keyboardHeight: 300,
        viewportHeight: 90,
        baselineHeight: resizedRotated,
        bottomInset: 34,
      }),
    ).toBe(0);
  });

  it('counts only keyboard overlap not already removed by viewport resizing', () => {
    expect(
      resolveLayout({
        width: 390,
        height: 800,
        baselineHeight: 800,
        insets: NO_INSETS,
        pointer: 'coarse',
        keyboardHeight: 300,
      }).keyboardInset,
    ).toBe(300);

    expect(
      resolveLayout({
        width: 390,
        height: 500,
        baselineHeight: 800,
        insets: NO_INSETS,
        pointer: 'coarse',
        keyboardHeight: 300,
      }).keyboardInset,
    ).toBe(0);

    expect(
      resolveLayout({
        width: 390,
        height: 700,
        baselineHeight: 800,
        insets: NO_INSETS,
        pointer: 'coarse',
        keyboardHeight: 300,
      }).keyboardInset,
    ).toBe(200);
  });

  it('counts the safe-area bottom inset overlapping the keyboard once', () => {
    const layout = resolveLayout({
      width: 390,
      height: 800,
      baselineHeight: 800,
      insets,
      pointer: 'coarse',
      keyboardHeight: 300,
    });
    expect(layout.insets).toEqual({ top: 24, bottom: 34, left: 0, right: 0 });
    expect(layout.keyboardInset).toBe(266);
    expect(layout.insets.bottom + layout.keyboardInset).toBe(300);
    expect(
      resolveKeyboardInset({
        keyboardHeight: 20,
        viewportHeight: 800,
        baselineHeight: 800,
        bottomInset: 34,
      }),
    ).toBe(0);
  });

  it('sanitizes invalid insets, dimensions and keyboard heights', () => {
    expect(
      resolveKeyboardInset({
        keyboardHeight: Number.NaN,
        viewportHeight: 800,
        baselineHeight: 800,
        bottomInset: 0,
      }),
    ).toBe(0);
    expect(
      resolveKeyboardInset({
        keyboardHeight: -10,
        viewportHeight: 800,
        baselineHeight: 800,
        bottomInset: 0,
      }),
    ).toBe(0);

    const layout = resolveLayout({
      width: 800,
      height: 600,
      insets: { top: -1, bottom: Number.NaN, left: 12, right: 0 },
      pointer: 'fine',
      keyboardHeight: 0,
    });
    expect(layout.insets).toEqual({ top: 0, bottom: 0, left: 12, right: 0 });
  });

  it('derives web keyboard overlap from the visual viewport', () => {
    expect(resolveWebKeyboardOverlap({ innerHeight: 800, viewportHeight: 500, offsetTop: 0 })).toBe(
      300,
    );
    expect(resolveWebKeyboardOverlap({ innerHeight: 800, viewportHeight: 800, offsetTop: 0 })).toBe(
      0,
    );
    expect(
      resolveWebKeyboardOverlap({ innerHeight: 800, viewportHeight: 500, offsetTop: 30 }),
    ).toBe(270);
    expect(
      resolveWebKeyboardOverlap({
        innerHeight: Number.NaN,
        viewportHeight: 500,
        offsetTop: 0,
      }),
    ).toBe(0);
  });
});
