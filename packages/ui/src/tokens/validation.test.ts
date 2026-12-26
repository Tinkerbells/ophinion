/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { describe, expect, it } from 'vitest';

import { isHexColor } from './contrast';
import { dark, light, paper } from './index';
import { COLOR_ROLES, validateColors } from './validate';

function expectRejected(candidate: unknown): string {
  const result = validateColors(candidate);
  expect(result.ok).toBe(false);
  if (result.ok) return '';
  expect(result.reason.length).toBeGreaterThan(0);
  expect(result.reason.length).toBeLessThanOrEqual(160);
  return result.reason;
}

describe('built-in themes validate', () => {
  it.each([
    ['light', light],
    ['dark', dark],
    ['paper', paper],
  ] as const)('%s passes', (_, palette) => {
    const result = validateColors(palette);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.colors).toEqual(palette);
      expect(result.colors).not.toBe(palette);
      for (const role of COLOR_ROLES) expect(isHexColor(result.colors[role]), role).toBe(true);
    }
  });
});

describe('candidate structure', () => {
  it.each([null, undefined, 'light', 42, true, [], () => light])(
    'rejects non-object candidates: %s',
    (candidate) => {
      expect(expectRejected(candidate)).toBe('Appearance must be a color map object');
    },
  );

  it('rejects a missing required role and names it', () => {
    const incomplete: Partial<typeof light> = { ...light };
    delete incomplete.accent;
    const reason = expectRejected(incomplete);
    expect(reason).toBe('Missing color role: accent');
  });

  it('rejects unexpected extra roles', () => {
    const reason = expectRejected({ ...light, accentBright: '#000000' });
    expect(reason).toBe('Unexpected color role: accentBright');
  });

  it('bounds and sanitizes unexpected role names', () => {
    const longKey = `bad role\n${'x'.repeat(400)}`;
    const reason = expectRejected({ ...light, [longKey]: '#000000' });
    expect(reason).toContain('Unexpected color role:');
    expect(reason).not.toContain('x'.repeat(40));
    expect(reason).not.toContain('\n');
  });

  it('rejects invalid color syntax without echoing attacker-controlled values', () => {
    const longValue = '#bad' + 'z'.repeat(400);
    for (const candidate of [
      { ...light, accent: 'red' },
      { ...light, accent: '#fff' },
      { ...light, accent: '#12345678' },
      { ...light, accent: 123 },
      { ...light, accent: longValue },
    ]) {
      const reason = expectRejected(candidate);
      expect(reason).toBe('Invalid color for role "accent": expected a 6-digit hex color');
      expect(reason).not.toContain('z');
    }
  });

  it('returns a detached color snapshot', () => {
    const candidate = { ...light };
    const result = validateColors(candidate);
    expect(result.ok).toBe(true);
    candidate.surface0 = '#000000';
    if (result.ok) expect(result.colors.surface0).toBe(light.surface0);
  });
});

describe('contrast validation', () => {
  it('rejects unreadable foreground and muted text with the failing pair', () => {
    const lowForeground = expectRejected({ ...light, foreground: '#EDE9E1' });
    expect(lowForeground).toContain('foreground on surface0');
    expect(lowForeground).toContain('4.5:1');

    const lowMuted = expectRejected({ ...light, foregroundMuted: '#A0A6A3' });
    expect(lowMuted).toContain('foregroundMuted on surface0');
    expect(lowMuted).toContain('4.5:1');
  });

  it('rejects a low-contrast action label on the accent', () => {
    const reason = expectRejected({ ...light, onAccent: '#0F5F58' });
    expect(reason).toContain('onAccent on accent');
    expect(reason).toContain('4.5:1');
  });

  it('rejects text that fails on the selected accentSoft fill', () => {
    const reason = expectRejected({ ...light, accentSoft: '#A8C4BC' });
    expect(reason).toContain('accentSoft');
  });

  it('rejects low-contrast status feedback', () => {
    const reason = expectRejected({ ...light, statusDanger: '#F2A6A0' });
    expect(reason).toContain('statusDanger on surface0');
  });

  it('rejects a low-contrast focus marker and essential control boundary', () => {
    const lowFocus = expectRejected({ ...light, borderFocus: '#D0CCC4' });
    expect(lowFocus).toContain('borderFocus on surface0');
    expect(lowFocus).toContain('3.0:1');

    const lowControl = expectRejected({ ...light, borderControl: '#E0DAD0' });
    expect(lowControl).toContain('borderControl on surface0');
    expect(lowControl).toContain('3.0:1');
  });

  it('rejects a hover state whose text falls below contrast after compositing', () => {
    const reason = expectRejected({ ...light, foregroundMuted: '#5a5a5a' });
    expect(reason).toContain('foregroundMuted on hovered interactionPressed');
    expect(reason).toContain('4.5:1');
  });

  it('rejects a pressed action label that passes at rest but fails when composited', () => {
    const reason = expectRejected({ ...light, onAccent: '#dddddd' });
    expect(reason).toMatch(/onAccent on accent at (92|84)% over surface0/);
    expect(reason).toContain('4.5:1');
  });
});
