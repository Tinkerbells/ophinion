// Copyright 2025-present Mohamed Boudra.
// Modifications Copyright 2026 Ophinion contributors.
// Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
// commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
// Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.

export const COMPACT_VIEWPORT_MAX_WIDTH = 600;
export const TOUCH_TARGET = 44;
export const TOUCH_CONTROL_HEIGHT = TOUCH_TARGET;
export const TOUCH_SMALL_HEIGHT = TOUCH_TARGET;
export const POINTER_CONTROL_HEIGHT = 32;
export const POINTER_SMALL_HEIGHT = 28;

export type PrimaryPointer = 'fine' | 'coarse' | 'unknown';

export interface LayoutInsets {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
}

export interface Layout {
  readonly compact: boolean;
  readonly touch: boolean;
  readonly controlHeight: number;
  readonly smallHeight: number;
  readonly insets: LayoutInsets;
  readonly keyboardInset: number;
  readonly width: number;
  readonly height: number;
}

export interface KeyboardSource {
  getSnapshot(): number;
  subscribe(onChange: () => void): () => void;
}

export interface ResolveLayoutInput {
  readonly width: number;
  readonly height: number;
  readonly insets: LayoutInsets;
  readonly pointer: PrimaryPointer;
  readonly keyboardHeight?: number;
  readonly baselineHeight?: number;
}

function nonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export function isCompactWidth(width: number): boolean {
  return !Number.isFinite(width) || width < COMPACT_VIEWPORT_MAX_WIDTH;
}

export function resolvePrimaryPointer(fine: boolean, coarse: boolean): PrimaryPointer {
  if (coarse) return 'coarse';
  if (fine) return 'fine';
  return 'unknown';
}

export function isTouchPointer(pointer: PrimaryPointer): boolean {
  return pointer !== 'fine';
}

export function resolveInsets(insets: LayoutInsets): LayoutInsets {
  return {
    top: nonNegative(insets.top),
    bottom: nonNegative(insets.bottom),
    left: nonNegative(insets.left),
    right: nonNegative(insets.right),
  };
}

/**
 * Extra bottom space the keyboard adds beyond the safe-area bottom inset. Subtract the part of
 * the keyboard already removed by viewport resizing (`baselineHeight - viewportHeight`) and the
 * safe-area inset it overlaps, so `insets.bottom + keyboardInset` counts the obstruction once.
 */
export function resolveKeyboardInset(input: {
  readonly keyboardHeight: number;
  readonly viewportHeight: number;
  readonly baselineHeight: number;
  readonly bottomInset: number;
}): number {
  const keyboardHeight = nonNegative(input.keyboardHeight);
  if (keyboardHeight === 0) return 0;
  const removedByResize = Math.max(
    0,
    nonNegative(input.baselineHeight) - nonNegative(input.viewportHeight),
  );
  const overlap = Math.max(0, keyboardHeight - removedByResize);
  return Math.max(0, overlap - nonNegative(input.bottomInset));
}

export interface KeyboardBaselineSnapshot {
  readonly width: number;
  readonly height: number;
  readonly keyboardHeight: number;
  readonly baselineHeight: number;
}

/**
 * Keeps the pre-keyboard viewport baseline stable when a native keyboard resizes or overlays the
 * window. A rotation while the keyboard is visible rebaselines to the new orientation without
 * either double-counting a resized viewport or losing keyboard clearance.
 */
export function nextKeyboardBaseline(
  previous: KeyboardBaselineSnapshot,
  next: { readonly width: number; readonly height: number; readonly keyboardHeight: number },
): number {
  const width = nonNegative(next.width);
  const height = nonNegative(next.height);
  const keyboardHeight = nonNegative(next.keyboardHeight);
  if (keyboardHeight === 0) return height;
  if (width === nonNegative(previous.width)) return nonNegative(previous.baselineHeight);
  const viewportWasResized =
    nonNegative(previous.keyboardHeight) > 0 && previous.height < previous.baselineHeight;
  return height + (viewportWasResized ? keyboardHeight : 0);
}

export function resolveWebKeyboardOverlap(input: {
  readonly innerHeight: number;
  readonly viewportHeight: number;
  readonly offsetTop: number;
}): number {
  return Math.max(
    0,
    nonNegative(input.innerHeight) -
      nonNegative(input.viewportHeight) -
      nonNegative(input.offsetTop),
  );
}

export function resolveLayout(input: ResolveLayoutInput): Layout {
  const width = nonNegative(input.width);
  const height = nonNegative(input.height);
  const compact = isCompactWidth(input.width);
  const touch = compact || isTouchPointer(input.pointer);
  const insets = resolveInsets(input.insets);
  const keyboardInset = resolveKeyboardInset({
    keyboardHeight: input.keyboardHeight ?? 0,
    viewportHeight: height,
    baselineHeight: input.baselineHeight ?? height,
    bottomInset: insets.bottom,
  });
  return {
    compact,
    touch,
    controlHeight: touch ? TOUCH_CONTROL_HEIGHT : POINTER_CONTROL_HEIGHT,
    smallHeight: touch ? TOUCH_SMALL_HEIGHT : POINTER_SMALL_HEIGHT,
    insets,
    keyboardInset,
    width,
    height,
  };
}
