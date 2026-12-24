/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { describe, expect, it } from 'vitest';

import { dark, light, paper, type Colors } from '../tokens';
import {
  createThemeState,
  normalizeColorScheme,
  resolveThemeColors,
  updateThemeState,
  type ThemeState,
} from './resolve';

const validCustom: Colors = {
  ...paper,
  surface0: light.surface0,
};

const incompleteCustom = { ...light, accent: undefined };
const lowContrastCustom = { ...light, onAccent: light.statusSuccess };

function expectRejectedReason(state: ThemeState): string {
  expect(state.rejectedReason).toBeDefined();
  return state.rejectedReason ?? '';
}

describe('theme resolution', () => {
  it('resolves explicit light and dark regardless of system scheme', () => {
    expect(resolveThemeColors('light', 'dark', undefined, paper).colors).toBe(light);
    expect(resolveThemeColors('light', 'light', undefined, paper).colors).toBe(light);
    expect(resolveThemeColors('dark', 'light', undefined, paper).colors).toBe(dark);
    expect(resolveThemeColors('dark', 'dark', undefined, paper).colors).toBe(dark);
  });

  it('resolves system appearance from the current system scheme', () => {
    expect(resolveThemeColors('system', 'light', undefined, paper).colors).toBe(light);
    expect(resolveThemeColors('system', 'dark', undefined, paper).colors).toBe(dark);
  });

  it('normalizes unknown system schemes conservatively to light', () => {
    expect(normalizeColorScheme(undefined)).toBe('light');
    expect(normalizeColorScheme(null)).toBe('light');
    expect(normalizeColorScheme('unspecified')).toBe('light');
    expect(normalizeColorScheme('light')).toBe('light');
    expect(normalizeColorScheme('dark')).toBe('dark');
  });

  it('selects the built-in paper theme without a supplied custom theme', () => {
    expect(resolveThemeColors('paper', 'light', undefined, light).colors).toBe(paper);
    expect(resolveThemeColors('paper', 'dark', undefined, dark).colors).toBe(paper);
  });

  it('selects a valid supplied custom paper theme', () => {
    const resolved = resolveThemeColors('paper', 'dark', validCustom, light);
    expect(resolved.colors).toEqual(validCustom);
    expect(resolved.rejectedReason).toBeUndefined();
  });

  it('retains the current colors when a supplied paper theme is rejected', () => {
    const missing = resolveThemeColors('paper', 'light', incompleteCustom, dark);
    expect(missing.colors).toBe(dark);
    expect(missing.rejectedReason).toContain('accent');

    const low = resolveThemeColors('paper', 'light', lowContrastCustom, dark);
    expect(low.colors).toBe(dark);
    expect(low.rejectedReason).toContain('onAccent');
  });

  it('treats null and malformed custom values as invalid supplied themes', () => {
    for (const custom of [null, [], 'paper', 42]) {
      const resolved = resolveThemeColors('paper', 'light', custom, light);
      expect(resolved.colors).toBe(light);
      expect(resolved.rejectedReason).toBeDefined();
    }
  });
});

describe('theme state transitions', () => {
  it('starts on system appearance with a valid fallback', () => {
    expect(createThemeState('system', 'light', undefined).colors).toBe(light);
    expect(createThemeState('system', 'dark', undefined).colors).toBe(dark);
    expect(createThemeState('system', 'unspecified', undefined).colors).toBe(light);
  });

  it('starts on built-in paper when an initial custom paper candidate is invalid', () => {
    const state = createThemeState('paper', 'light', incompleteCustom);
    expect(state.colors).toBe(paper);
    expect(expectRejectedReason(state)).toContain('accent');
  });

  it('follows system changes only for system appearance', () => {
    const initial = createThemeState('system', 'light', undefined);
    const changed = updateThemeState(initial, 'system', 'dark', undefined);
    expect(changed.colors).toBe(dark);
    expect(changed.rejectedReason).toBeUndefined();

    const back = updateThemeState(changed, 'system', 'light', undefined);
    expect(back.colors).toBe(light);
  });

  it('keeps an explicit override unchanged when the system scheme changes', () => {
    const explicitDark = createThemeState('dark', 'light', undefined);
    const next = updateThemeState(explicitDark, 'dark', 'dark', undefined);
    expect(next.colors).toBe(dark);

    const explicitLight = createThemeState('light', 'dark', undefined);
    const lightNext = updateThemeState(explicitLight, 'light', 'light', undefined);
    expect(lightNext.colors).toBe(light);

    const explicitPaper = createThemeState('paper', 'light', validCustom);
    const paperNext = updateThemeState(explicitPaper, 'paper', 'dark', validCustom);
    expect(paperNext.colors).toEqual(validCustom);
  });

  it('does not publish partial changes and keeps the last valid appearance on rejection', () => {
    const paperWithCustom = updateThemeState(
      createThemeState('light', 'light', undefined),
      'paper',
      'light',
      validCustom,
    );
    expect(paperWithCustom.colors).toEqual(validCustom);

    const rejected = updateThemeState(paperWithCustom, 'paper', 'light', incompleteCustom);
    expect(rejected.colors).toBe(paperWithCustom.colors);
    expect(expectRejectedReason(rejected)).toContain('accent');
    expect(rejected.colors.surface0).toBe(validCustom.surface0);
  });

  it('retains the last valid theme across appearance changes on rejection', () => {
    const darkState = createThemeState('dark', 'light', undefined);
    const rejected = updateThemeState(darkState, 'paper', 'light', lowContrastCustom);
    expect(rejected.colors).toBe(dark);
    expect(expectRejectedReason(rejected)).toContain('onAccent');
  });

  it('recovers when a later valid paper theme is supplied', () => {
    const current = createThemeState('paper', 'light', lowContrastCustom);
    expect(current.colors).toBe(paper);
    expect(expectRejectedReason(current)).toContain('onAccent');

    const recovered = updateThemeState(current, 'paper', 'light', validCustom);
    expect(recovered.colors).toEqual(validCustom);
    expect(recovered.rejectedReason).toBeUndefined();
  });

  it('returns to the built-in paper appearance when the custom value is removed', () => {
    const custom = createThemeState('paper', 'light', validCustom);
    const builtIn = updateThemeState(custom, 'paper', 'light', undefined);
    expect(builtIn.colors).toBe(paper);
    expect(builtIn.rejectedReason).toBeUndefined();
  });

  it('returns the same state object when inputs are unchanged', () => {
    const state = createThemeState('paper', 'light', validCustom);
    expect(updateThemeState(state, 'paper', 'light', validCustom)).toBe(state);
  });
});
