/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { describe, expect, it } from 'vitest';

import { isHexColor, parseHexColor, relativeLuminance } from './contrast';
import { dark, light, metrics, paper, radii, shellMetrics, spacing, typography } from './index';
import { COLOR_ROLES } from './validate';

const palettes = [
  ['light', light],
  ['dark', dark],
  ['paper', paper],
] as const;

describe('semantic color palettes', () => {
  it.each(palettes)('%s defines exactly the required roles as full hex colors', (_, palette) => {
    expect(Object.keys(palette)).toEqual([...COLOR_ROLES]);
    for (const role of COLOR_ROLES) {
      expect(isHexColor(palette[role]), role).toBe(true);
    }
  });

  it('gives light warm near-white reading surfaces and dark ink', () => {
    expect(light.surface1).toBe('#FFFFFF');
    expect(light.surface0).not.toBe(light.surface1);
    expect(relativeLuminance(light.surface0)).toBeGreaterThan(0.8);
    expect(relativeLuminance(light.foreground)).toBeLessThan(0.05);
    expect(relativeLuminance(light.surface2)).toBeLessThan(relativeLuminance(light.surface0));
  });

  it('gives dark high-contrast dark surfaces and light ink', () => {
    expect(relativeLuminance(dark.surface0)).toBeLessThan(0.03);
    expect(relativeLuminance(dark.foreground)).toBeGreaterThan(0.8);
    expect(relativeLuminance(dark.surface2)).toBeGreaterThan(relativeLuminance(dark.surface0));
  });

  it('uses a distinct warm paper appearance', () => {
    expect(paper.surface0).not.toBe(light.surface0);
    expect(paper.surface0).not.toBe(dark.surface0);
    expect(relativeLuminance(paper.surface0)).toBeLessThan(relativeLuminance(light.surface0));
    expect(relativeLuminance(paper.surface0)).toBeGreaterThan(relativeLuminance(dark.surface0));
  });

  it('uses a deep teal action and pale teal soft fill on light, dark and paper', () => {
    for (const [name, palette] of palettes) {
      const accent = parseHexColor(palette.accent);
      expect(accent, name).not.toBeNull();
      if (!accent) continue;
      expect(accent[1], `${name} accent green`).toBeGreaterThan(accent[0]);
      expect(accent[2], `${name} accent blue`).toBeGreaterThan(accent[0]);
      if (name !== 'dark') {
        expect(relativeLuminance(palette.accent), `${name} accent depth`).toBeLessThan(0.25);
        expect(relativeLuminance(palette.accentSoft), `${name} soft fill`).toBeGreaterThan(0.6);
      }
    }
  });

  it('includes a muted teal landscape palette in every appearance', () => {
    for (const [, palette] of palettes) {
      for (const role of ['ocean', 'mist', 'sun', 'ridge', 'pine'] as const) {
        expect(isHexColor(palette[role]), role).toBe(true);
      }
    }
  });
});

describe('spacing scale', () => {
  it('uses the agreed numeric keys with a four-pixel step', () => {
    const expectedKeys = ['0', '1', '2', '3', '4', '5', '6', '8', '10', '12', '16', '20', '24'];
    expect(Object.keys(spacing)).toEqual(expectedKeys);
    for (const [key, value] of Object.entries(spacing)) {
      expect(value, key).toBe(Number(key) * 4);
    }
    expect(spacing[0]).toBe(0);
    expect(spacing[4]).toBe(16);
    expect(spacing[24]).toBe(96);
  });
});

describe('radii scale', () => {
  it('defines ascending sm, md, lg and xl values', () => {
    expect(Object.keys(radii)).toEqual(['sm', 'md', 'lg', 'xl']);
    expect(radii.sm).toBeGreaterThan(0);
    expect(radii.sm).toBeLessThan(radii.md);
    expect(radii.md).toBeLessThan(radii.lg);
    expect(radii.lg).toBeLessThan(radii.xl);
  });
});

describe('typography and metrics', () => {
  it('defines system font stacks, a readable body scale and a sixty-character measure', () => {
    expect(typography.fontFamily.sans).toContain('system-ui');
    expect(typography.fontFamily.mono).toContain('mono');
    expect(Object.keys(typography.lineHeight)).toEqual(Object.keys(typography.fontSize));
    for (const [key, size] of Object.entries(typography.fontSize)) {
      const lineHeight = typography.lineHeight[key as keyof typeof typography.lineHeight];
      expect(lineHeight, key).toBeGreaterThanOrEqual(size);
    }
    expect(typography.fontSize.body).toBeGreaterThanOrEqual(14);
    expect(typography.fontSize.body).toBeLessThanOrEqual(18);
    expect(typography.fontSize.title).toBeGreaterThan(typography.fontSize.body);
    expect(typography.measure).toBe(60);
  });

  it('defines shell geometry metrics', () => {
    expect(shellMetrics).toEqual({
      sidebarWidth: 288,
      contextWidth: 320,
      topBarHeight: 56,
      minCenterWidth: 480,
    });
  });

  it('defines control sizes, touch targets and the compact breakpoint', () => {
    expect(metrics.compactBreakpoint).toBe(600);
    expect(metrics.controlHeight).toBe(32);
    expect(metrics.controlHeightSmall).toBe(28);
    expect(metrics.touchTarget).toBeGreaterThanOrEqual(44);
    expect(metrics.borderWidth).toBeGreaterThan(0);
    expect(metrics.focusRingWidth).toBeGreaterThanOrEqual(2);
    expect(metrics.readingMeasure).toBe(60);
    expect(metrics.iconSize.sm).toBeLessThan(metrics.iconSize.md);
    expect(metrics.iconSize.md).toBeLessThan(metrics.iconSize.lg);
  });
});
