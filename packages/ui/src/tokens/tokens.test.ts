/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { describe, expect, it } from 'vitest';

import { contrastRatio, isHexColor, parseHexColor, relativeLuminance } from './contrast';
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

  it('uses the Minimal Neutral light defaults with dark ink', () => {
    expect(light.surface0).toBe('#ffffff');
    expect(light.foreground).toBe('#0a0a0a');
    expect(light.sidebar).toBe('#fafafa');
    expect(light.accent).toBe('#171717');
    expect(light.onAccent).toBe('#fafafa');
    expect(light.border).toBe('#e5e5e5');
    expect(light.surface0).not.toBe(light.surface1);
    expect(relativeLuminance(light.surface0)).toBeGreaterThan(0.8);
    expect(relativeLuminance(light.foreground)).toBeLessThan(0.05);
    expect(relativeLuminance(light.surface2)).toBeLessThan(relativeLuminance(light.surface0));
  });

  it('uses reversed lightness on the Minimal Neutral dark defaults', () => {
    expect(dark.surface0).toBe('#0a0a0a');
    expect(dark.foreground).toBe('#fafafa');
    expect(dark.sidebar).toBe('#171717');
    expect(dark.accent).toBe('#e5e5e5');
    expect(dark.onAccent).toBe('#171717');
    expect(dark.border).toBe('#282828');
    expect(relativeLuminance(dark.surface0)).toBeLessThan(0.03);
    expect(relativeLuminance(dark.foreground)).toBeGreaterThan(0.8);
    expect(relativeLuminance(dark.surface2)).toBeGreaterThan(relativeLuminance(dark.surface0));
    expect(relativeLuminance(dark.surface0)).toBeLessThan(relativeLuminance(light.surface0));
    expect(relativeLuminance(dark.foreground)).toBeGreaterThan(relativeLuminance(light.foreground));
  });

  it('keeps both neutral accents achromatic while paper preserves its warm teal action', () => {
    for (const [name, palette] of [
      ['light', light],
      ['dark', dark],
    ] as const) {
      const accent = parseHexColor(palette.accent);
      expect(accent, `${name} accent`).not.toBeNull();
      if (!accent) continue;
      expect(accent[0], `${name} accent red`).toBe(accent[1]);
      expect(accent[1], `${name} accent green`).toBe(accent[2]);
    }
    const paperAccent = parseHexColor(paper.accent);
    expect(paperAccent).not.toBeNull();
    if (!paperAccent) return;
    expect(paperAccent[1]).toBeGreaterThan(paperAccent[0]);
    expect(paperAccent[2]).toBeGreaterThan(paperAccent[0]);
  });

  it('uses a distinct warm paper appearance', () => {
    expect(paper.surface0).not.toBe(light.surface0);
    expect(paper.surface0).not.toBe(dark.surface0);
    expect(relativeLuminance(paper.surface0)).toBeLessThan(relativeLuminance(light.surface0));
    expect(relativeLuminance(paper.surface0)).toBeGreaterThan(relativeLuminance(dark.surface0));
  });

  it('keeps sidebar hover, selection and press states distinct in every appearance', () => {
    for (const [name, palette] of palettes) {
      expect(palette.sidebarHover, `${name} sidebar hover`).not.toBe(palette.sidebar);
      expect(palette.sidebarSelected, `${name} sidebar selected`).not.toBe(palette.sidebar);
      expect(palette.sidebarSelected, `${name} selected vs hover`).not.toBe(palette.sidebarHover);
      expect(
        contrastRatio(palette.sidebarHover, palette.sidebar),
        `${name} hover visibility`,
      ).toBeGreaterThan(1.05);
      expect(
        contrastRatio(palette.sidebarSelected, palette.sidebar),
        `${name} selection visibility`,
      ).toBeGreaterThan(contrastRatio(palette.sidebarHover, palette.sidebar));
      expect(palette.accentSoft, `${name} selection fill`).not.toBe(palette.surface2);
      expect(palette.interactionPressed, `${name} press fill`).not.toBe(palette.accentSoft);
      expect(
        contrastRatio(palette.interactionPressed, palette.accentSoft),
        `${name} press vs selection`,
      ).toBeGreaterThan(1.05);
    }
  });

  it('derives conversation, composer and focus roles in every appearance', () => {
    for (const [name, palette] of palettes) {
      expect(palette.messageUser, `${name} learner bubble`).not.toBe(palette.surface0);
      expect(palette.composer, `${name} composer`).not.toBe(palette.surface0);
      expect(palette.composerBorder, `${name} composer border`).not.toBe(palette.composer);
      expect(palette.borderFocus, `${name} focus`).not.toBe(palette.accent);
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
  it('defines ascending sm, md, lg and xl values with 8 for controls and 16 for bubbles', () => {
    expect(Object.keys(radii)).toEqual(['sm', 'md', 'lg', 'xl']);
    expect(radii.sm).toBeGreaterThan(0);
    expect(radii.sm).toBeLessThan(radii.md);
    expect(radii.md).toBeLessThan(radii.lg);
    expect(radii.lg).toBeLessThan(radii.xl);
    expect(radii.md).toBe(8);
    expect(radii.xl).toBe(16);
  });
});

describe('typography and metrics', () => {
  it('defines interface, prose and metadata type roles with a system font stack', () => {
    expect(typography.fontFamily.sans).toContain('system-ui');
    expect(typography.fontFamily.mono).toContain('mono');
    expect(Object.keys(typography.lineHeight)).toEqual(Object.keys(typography.fontSize));
    for (const [key, size] of Object.entries(typography.fontSize)) {
      const lineHeight = typography.lineHeight[key as keyof typeof typography.lineHeight];
      expect(lineHeight, key).toBeGreaterThanOrEqual(size);
    }
    expect(typography.fontSize.caption).toBe(12);
    expect(typography.lineHeight.caption).toBe(16);
    expect(typography.fontSize.label).toBe(14);
    expect(typography.lineHeight.label).toBe(20);
    expect(typography.fontSize.title).toBe(14);
    expect(typography.lineHeight.title).toBe(20);
    expect(typography.fontSize.body).toBe(16);
    expect(typography.lineHeight.body).toBe(24);
    expect(typography.fontSize.bodyLarge).toBe(18);
    expect(typography.lineHeight.bodyLarge).toBe(28);
    expect(typography.fontSize.label).toBeLessThan(typography.fontSize.body);
    expect(typography.measure).toBe(60);
  });

  it('defines shell geometry metrics with compact header and optional panes', () => {
    expect(shellMetrics).toEqual({
      sidebarWidth: 320,
      minSidebarWidth: 200,
      contextWidth: 320,
      minContextWidth: 240,
      topBarHeight: 36,
      minCenterWidth: 400,
      minWorkspaceBodyWidth: 360,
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
