/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { describe, expect, it } from 'vitest';

import {
  contrastRatio,
  mixHexColors,
  paintHexOver,
  parseHexColor,
  relativeLuminance,
  stepContrast,
} from './contrast';
import { dark, light, paper, type Colors } from './index';
import { validateColors } from './validate';

const palettes: ReadonlyArray<readonly [string, Colors]> = [
  ['light', light],
  ['dark', dark],
  ['paper', paper],
];

const TEXT_SURFACES = [
  'surface0',
  'surface1',
  'surface2',
  'sidebar',
  'sidebarHover',
  'sidebarSelected',
  'messageUser',
  'composer',
  'accentSoft',
  'interactionPressed',
] as const;
const CONTROL_SURFACES = TEXT_SURFACES;
const TEXT_ROLES = [
  'foreground',
  'foregroundMuted',
  'accent',
  'statusSuccess',
  'statusDanger',
  'statusWarning',
] as const;
const HOVER_OVERLAY_ALPHA = 0.08;
const ACCENT_HOVER_OPACITY = 0.92;
const ACCENT_PRESSED_OPACITY = 0.84;

describe('contrast math', () => {
  it('measures black and white as 21:1 and is symmetric', () => {
    expect(contrastRatio('#000000', '#FFFFFF')).toBeCloseTo(21, 5);
    expect(contrastRatio('#FFFFFF', '#000000')).toBeCloseTo(21, 5);
    expect(contrastRatio('#171717', '#171717')).toBeCloseTo(1, 5);
  });

  it('computes relative luminance for black and white', () => {
    expect(relativeLuminance('#000000')).toBe(0);
    expect(relativeLuminance('#FFFFFF')).toBeCloseTo(1, 5);
  });

  it('parses only opaque six-digit hex colors', () => {
    expect(parseHexColor('#FFFFFF')).toEqual([1, 1, 1]);
    expect(parseHexColor('#fff')).toBeNull();
    expect(parseHexColor('#FFFFFFFF')).toBeNull();
    expect(parseHexColor('rgba(0, 0, 0, 1)')).toBeNull();
    expect(parseHexColor('#GGGGGG')).toBeNull();
    expect(parseHexColor('')).toBeNull();
  });

  it('mixes colors and paints overlays over opaque surfaces', () => {
    expect(mixHexColors('#000000', '#FFFFFF', 0)).toBe('#000000');
    expect(mixHexColors('#000000', '#FFFFFF', 1)).toBe('#ffffff');
    expect(mixHexColors('#000000', '#FFFFFF', 0.5)).toBe('#808080');
    expect(paintHexOver('#FFFFFF', '#000000', 0.5)).toBe('#808080');
    expect(() => mixHexColors('#000000', '#FFFFFF', 1.5)).toThrow(RangeError);
  });

  it('steps colors toward a target by WCAG contrast ratio', () => {
    expect(stepContrast('#ffffff', '#0a0a0a', 1.35)).toBe('#dedede');
    expect(contrastRatio('#dedede', '#ffffff')).toBeCloseTo(1.35, 2);
    expect(stepContrast('#ffffff', '#0a0a0a', 1)).toBe('#ffffff');
    expect(() => stepContrast('#ffffff', '#0a0a0a', 0.9)).toThrow(RangeError);
  });
});

describe.each(palettes)('%s theme contrast', (name, colors) => {
  it('keeps active text readable on every content surface', () => {
    for (const foreground of TEXT_ROLES) {
      for (const surface of TEXT_SURFACES) {
        expect(
          contrastRatio(colors[foreground], colors[surface]),
          `${name}: ${foreground} on ${surface}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('keeps the accent action label readable on the filled accent', () => {
    expect(
      contrastRatio(colors.onAccent, colors.accent),
      `${name}: onAccent on accent`,
    ).toBeGreaterThanOrEqual(4.5);
  });

  it('keeps composited accent hover and pressed labels readable over surfaces', () => {
    for (const surface of CONTROL_SURFACES) {
      for (const opacity of [ACCENT_HOVER_OPACITY, ACCENT_PRESSED_OPACITY]) {
        const fill = mixHexColors(colors[surface], colors.accent, opacity);
        const label = mixHexColors(colors[surface], colors.onAccent, opacity);
        expect(
          contrastRatio(label, fill),
          `${name}: onAccent over accent at ${opacity * 100}% on ${surface}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('keeps composited hover text readable on neutral surfaces', () => {
    for (const surface of CONTROL_SURFACES) {
      const hovered = mixHexColors(colors[surface], colors.foreground, HOVER_OVERLAY_ALPHA);
      for (const text of ['foreground', 'foregroundMuted'] as const) {
        expect(
          contrastRatio(colors[text], hovered),
          `${name}: ${text} on hovered ${surface}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('keeps focus and essential control boundaries distinct from their surroundings', () => {
    for (const surface of CONTROL_SURFACES) {
      expect(
        contrastRatio(colors.borderControl, colors[surface]),
        `${name}: borderControl on ${surface}`,
      ).toBeGreaterThanOrEqual(3);
    }
    for (const surface of TEXT_SURFACES) {
      expect(
        contrastRatio(colors.borderFocus, colors[surface]),
        `${name}: borderFocus on ${surface}`,
      ).toBeGreaterThanOrEqual(3);
      expect(
        contrastRatio(colors.accent, colors[surface]),
        `${name}: accent ring on ${surface}`,
      ).toBeGreaterThanOrEqual(3);
    }
  });

  it('keeps the decorative divider subtle rather than carrying a control boundary', () => {
    const ratio = contrastRatio(colors.border, colors.surface0);
    expect(ratio, `${name}: border on surface0`).toBeGreaterThanOrEqual(1.1);
    expect(ratio, `${name}: border on surface0`).toBeLessThan(3);
  });

  it('passes the shared candidate validator', () => {
    expect(validateColors(colors)).toEqual({ ok: true, colors });
  });
});

describe('failing contrast pairs', () => {
  it('identifies a low-contrast action label and focus marker', () => {
    const lowAction = validateColors({ ...light, onAccent: '#0F5F58' });
    expect(lowAction.ok).toBe(false);
    if (!lowAction.ok) {
      expect(lowAction.reason).toContain('onAccent');
      expect(lowAction.reason).toContain('accent');
    }

    const lowFocus = validateColors({ ...light, borderFocus: '#D0CCC4' });
    expect(lowFocus.ok).toBe(false);
    if (!lowFocus.ok) {
      expect(lowFocus.reason).toContain('borderFocus');
      expect(lowFocus.reason).toContain('surface0');
    }
  });
});
