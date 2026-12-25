/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef:
 * packages/app/src/composer/input/toolbar-rails.ts, packages/app/src/composer/input/input.tsx
 * and packages/app/src/components/ui/control-geometry.ts.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { metrics, radii, spacing } from '../../../tokens';

export type ComposerSizing = 'touch' | 'pointer';
export type ComposerToolbarEdge = 'attach' | 'label' | 'disc' | 'none';

export const COMPOSER_BORDER_WIDTH = metrics.borderWidth;
export const COMPOSER_ROW_GAP = spacing[3];
export const COMPOSER_TRAILING_DISC_MARGIN_TOUCH = spacing[2] - spacing[0] - 2;
export const COMPOSER_DISC_VISUAL_SIZE = { pointer: 28, touch: 36 } as const;
export const COMPOSER_STOP_SQUARE_SIZE = 14;

const PADDING = {
  pointer: {
    top: spacing[4] - metrics.borderWidth,
    horizontal: spacing[4] - metrics.borderWidth,
    bottom: spacing[3] - metrics.borderWidth,
  },
  touch: {
    top: spacing[3],
    horizontal: spacing[4],
    bottom: spacing[1],
  },
} as const;

/** Composer padding; pointer outer rails are 16 top/sides and 12 bottom with the 1px border. */
export function composerPadding(sizing: ComposerSizing) {
  return PADDING[sizing];
}

export const COMPOSER_INPUT_MIN_HEIGHT = {
  pointer: spacing[12],
  touch: metrics.touchTarget,
} as const;

function attachGlyphInkWidth(glyphSize: number): number {
  return (14 * glyphSize) / 24 + 1.75;
}

const COMPOSER_TOUCH_DISC_SIZE = 36;
const DISC_EDGE_INSET = PADDING.touch.bottom + (metrics.touchTarget - COMPOSER_TOUCH_DISC_SIZE) / 2;

export function composerCornerRadius(sizing: ComposerSizing): number {
  return sizing === 'touch' ? COMPOSER_TOUCH_DISC_SIZE / 2 + DISC_EDGE_INSET : radii.xl;
}

const POINTER_OVERHANG = 6;
const TOUCH_OVERHANGS: Record<ComposerToolbarEdge, number> = {
  attach: (COMPOSER_TOUCH_DISC_SIZE - attachGlyphInkWidth(metrics.iconSize.md)) / 2,
  label: spacing[2],
  disc: PADDING.touch.horizontal - DISC_EDGE_INSET,
  none: 0,
};

/** How far the toolbar row hangs past the text column at one end. */
export function composerToolbarOverhang(edge: ComposerToolbarEdge, sizing: ComposerSizing): number {
  return sizing === 'pointer' ? POINTER_OVERHANG : TOUCH_OVERHANGS[edge];
}

/** The control that starts the toolbar on the left. */
export function resolveComposerLeadingEdge(input: {
  showsAttach: boolean;
  showsModelSelector: boolean;
}): ComposerToolbarEdge {
  if (input.showsAttach) return 'attach';
  if (input.showsModelSelector) return 'label';
  return 'none';
}
