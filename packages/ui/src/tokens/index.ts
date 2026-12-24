/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

export interface Colors {
  surface0: string;
  surface1: string;
  surface2: string;
  foreground: string;
  foregroundMuted: string;
  accent: string;
  onAccent: string;
  accentSoft: string;
  border: string;
  borderControl: string;
  borderFocus: string;
  statusSuccess: string;
  statusDanger: string;
  statusWarning: string;
  backdrop: string;
  ocean: string;
  mist: string;
  sun: string;
  ridge: string;
  pine: string;
}

export type Appearance = 'system' | 'light' | 'dark' | 'paper';

/** Warm paper-like light appearance with dark ink and a restrained teal action. */
export const light: Colors = {
  surface0: '#FAF7F1',
  surface1: '#FFFFFF',
  surface2: '#F2EEE6',
  foreground: '#1C2220',
  foregroundMuted: '#555E5A',
  accent: '#0E5C54',
  onAccent: '#FFFFFF',
  accentSoft: '#D9EDE8',
  border: '#DCD6CA',
  borderControl: '#7A756D',
  borderFocus: '#0B4A44',
  statusSuccess: '#2E6B45',
  statusDanger: '#A23A32',
  statusWarning: '#7B5A10',
  backdrop: '#151B19',
  ocean: '#2F7074',
  mist: '#CDDCD7',
  sun: '#E2C28A',
  ridge: '#6D8E87',
  pine: '#2C5A4E',
};

/** High-contrast dark appearance with a soft teal action and dark ink on accent fills. */
export const dark: Colors = {
  surface0: '#141917',
  surface1: '#1B211F',
  surface2: '#232A27',
  foreground: '#F4F1E9',
  foregroundMuted: '#B2BBB5',
  accent: '#58BFAF',
  onAccent: '#06201C',
  accentSoft: '#1D3934',
  border: '#303A35',
  borderControl: '#7F8B86',
  borderFocus: '#93E3D4',
  statusSuccess: '#70C98E',
  statusDanger: '#F08C82',
  statusWarning: '#E2B360',
  backdrop: '#050807',
  ocean: '#3F8588',
  mist: '#B7CCC6',
  sun: '#D7B57A',
  ridge: '#789A93',
  pine: '#3B6D5E',
};

/** Warm parchment appearance supplied at runtime to distinguish custom themes from binary switches. */
export const paper: Colors = {
  surface0: '#F4EBD9',
  surface1: '#FFFBF2',
  surface2: '#EADFC9',
  foreground: '#2A231A',
  foregroundMuted: '#5B5044',
  accent: '#1E5A50',
  onAccent: '#FFFBF2',
  accentSoft: '#D7E7DF',
  border: '#D6C7AE',
  borderControl: '#7C6F5C',
  borderFocus: '#0C463F',
  statusSuccess: '#3A6A42',
  statusDanger: '#9B362E',
  statusWarning: '#76520A',
  backdrop: '#1C1711',
  ocean: '#3A7375',
  mist: '#D6D8C8',
  sun: '#DDB978',
  ridge: '#7A8E7F',
  pine: '#36594A',
};

/** Spacing scale in logical pixels, four units per step. */
export const spacing = {
  0: 0,
  1: 4,
  2: 8,
  3: 12,
  4: 16,
  5: 20,
  6: 24,
  8: 32,
  10: 40,
  12: 48,
  16: 64,
  20: 80,
  24: 96,
} as const;

export const radii = {
  sm: 4,
  md: 8,
  lg: 12,
  xl: 16,
} as const;

export const typography = {
  fontFamily: {
    sans: "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif",
    mono: "SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', 'Courier New', monospace",
  },
  fontSize: {
    caption: 12,
    label: 13,
    body: 15,
    bodyLarge: 18,
    title: 24,
  },
  lineHeight: {
    caption: 16,
    label: 18,
    body: 24,
    bodyLarge: 28,
    title: 32,
  },
  fontWeight: {
    regular: '400',
    medium: '500',
    semibold: '600',
    bold: '700',
  },
  measure: 60,
} as const;

export const metrics = {
  compactBreakpoint: 600,
  controlHeight: 32,
  controlHeightSmall: 28,
  touchTarget: 44,
  iconSize: {
    sm: 16,
    md: 20,
    lg: 24,
  },
  borderWidth: 1,
  focusRingWidth: 2,
  readingMeasure: 60,
} as const;

export const shellMetrics = {
  sidebarWidth: 288,
  contextWidth: 320,
  topBarHeight: 56,
  minCenterWidth: 480,
} as const;
