/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef,
 * packages/app/src/styles/theme.ts (semantic theme variables and resolution).
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { dark, light, paper, type Appearance, type Colors } from '../tokens';
import { validateColors } from '../tokens/validate';

export type ColorScheme = 'light' | 'dark';

export interface ThemeState {
  appearance: Appearance;
  colorScheme: ColorScheme;
  custom: unknown;
  colors: Colors;
  /** Present only when the latest supplied paper candidate was rejected. */
  rejectedReason?: string;
}

export interface ResolvedColors {
  colors: Colors;
  rejectedReason?: string;
}

export function normalizeColorScheme(scheme: string | null | undefined): ColorScheme {
  return scheme === 'dark' ? 'dark' : 'light';
}

function fallbackColors(appearance: Appearance, colorScheme: ColorScheme): Colors {
  switch (appearance) {
    case 'dark':
      return dark;
    case 'paper':
      return paper;
    case 'system':
      return colorScheme === 'dark' ? dark : light;
    case 'light':
      return light;
  }
}

function resolvePaper(custom: unknown, current: Colors): ResolvedColors {
  if (custom === undefined) return { colors: paper };
  const result = validateColors(custom);
  if (result.ok) return { colors: result.colors };
  return { colors: current, rejectedReason: result.reason };
}

/** Resolves appearance selection to colors, retaining `current` when a supplied paper theme is rejected. */
export function resolveThemeColors(
  appearance: Appearance,
  colorScheme: ColorScheme,
  custom: unknown,
  current: Colors,
): ResolvedColors {
  switch (appearance) {
    case 'light':
      return { colors: light };
    case 'dark':
      return { colors: dark };
    case 'system':
      return { colors: colorScheme === 'dark' ? dark : light };
    case 'paper':
      return resolvePaper(custom, current);
  }
}

export function createThemeState(
  appearance: Appearance,
  rawColorScheme: string | null | undefined,
  custom: unknown,
): ThemeState {
  const colorScheme = normalizeColorScheme(rawColorScheme);
  const current = fallbackColors(appearance, colorScheme);
  const resolved = resolveThemeColors(appearance, colorScheme, custom, current);
  return {
    appearance,
    colorScheme,
    custom,
    colors: resolved.colors,
    rejectedReason: resolved.rejectedReason,
  };
}

export function updateThemeState(
  state: ThemeState,
  appearance: Appearance,
  rawColorScheme: string | null | undefined,
  custom: unknown,
): ThemeState {
  const colorScheme = normalizeColorScheme(rawColorScheme);
  if (
    state.appearance === appearance &&
    state.colorScheme === colorScheme &&
    Object.is(state.custom, custom)
  ) {
    return state;
  }
  const resolved = resolveThemeColors(appearance, colorScheme, custom, state.colors);
  return {
    appearance,
    colorScheme,
    custom,
    colors: resolved.colors,
    rejectedReason: resolved.rejectedReason,
  };
}
