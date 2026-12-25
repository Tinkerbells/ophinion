/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef,
 * packages/app/src/styles/theme.ts and packages/app/src/styles/derive-colors.ts
 * (semantic palette roles and derived interaction states).
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { deriveNeutralColors } from './derive-colors.ts';

export interface Colors {
  surface0: string;
  surface1: string;
  surface2: string;
  sidebar: string;
  sidebarHover: string;
  sidebarSelected: string;
  messageUser: string;
  composer: string;
  composerBorder: string;
  foreground: string;
  foregroundMuted: string;
  accent: string;
  onAccent: string;
  accentSoft: string;
  interactionPressed: string;
  border: string;
  borderControl: string;
  borderFocus: string;
  statusSuccess: string;
  statusDanger: string;
  stop: string;
  onStop: string;
  statusWarning: string;
  backdrop: string;
  ocean: string;
  mist: string;
  sun: string;
  ridge: string;
  pine: string;
}

export type Appearance = 'system' | 'light' | 'dark' | 'paper';

const lightBases = {
  surface0: '#ffffff',
  surface1: '#fafafa',
  sidebar: '#fafafa',
  foreground: '#0a0a0a',
  accent: '#171717',
  border: '#e5e5e5',
} as const;

const lightStates = deriveNeutralColors('light', lightBases);

/** Minimal Neutral light appearance with neutral ink, navigation and action colors. */
export const light: Colors = {
  surface0: lightBases.surface0,
  surface1: lightBases.surface1,
  surface2: '#f5f5f5',
  sidebar: lightBases.sidebar,
  sidebarHover: lightStates.sidebarHover,
  sidebarSelected: lightStates.sidebarSelected,
  messageUser: lightStates.messageUser,
  composer: lightStates.composer,
  composerBorder: lightStates.composerBorder,
  foreground: lightBases.foreground,
  foregroundMuted: '#555555',
  accent: lightBases.accent,
  onAccent: '#fafafa',
  accentSoft: lightStates.accentSoft,
  interactionPressed: lightStates.interactionPressed,
  border: lightBases.border,
  borderControl: '#737373',
  borderFocus: lightStates.borderFocus,
  statusSuccess: '#2E6B45',
  statusDanger: '#A23A32',
  stop: '#dc2626',
  onStop: '#ffffff',
  statusWarning: '#7B5A10',
  backdrop: '#0a0a0a',
  ocean: '#2F7074',
  mist: '#CDDCD7',
  sun: '#E2C28A',
  ridge: '#6D8E87',
  pine: '#2C5A4E',
};

const darkBases = {
  surface0: '#0a0a0a',
  surface1: '#171717',
  sidebar: '#171717',
  foreground: '#fafafa',
  accent: '#e5e5e5',
  border: '#282828',
} as const;

const darkStates = deriveNeutralColors('dark', darkBases);

/** Minimal Neutral dark appearance with reversed lightness and neutral interaction states. */
export const dark: Colors = {
  surface0: darkBases.surface0,
  surface1: darkBases.surface1,
  surface2: '#262626',
  sidebar: darkBases.sidebar,
  sidebarHover: darkStates.sidebarHover,
  sidebarSelected: darkStates.sidebarSelected,
  messageUser: darkStates.messageUser,
  composer: darkStates.composer,
  composerBorder: darkStates.composerBorder,
  foreground: darkBases.foreground,
  foregroundMuted: '#bdbdbd',
  accent: darkBases.accent,
  onAccent: '#171717',
  accentSoft: darkStates.accentSoft,
  interactionPressed: darkStates.interactionPressed,
  border: darkBases.border,
  borderControl: '#8a8a8a',
  borderFocus: darkStates.borderFocus,
  statusSuccess: '#70C98E',
  statusDanger: '#F08C82',
  stop: '#dc2626',
  onStop: '#ffffff',
  statusWarning: '#E2B360',
  backdrop: '#000000',
  ocean: '#3F8588',
  mist: '#B7CCC6',
  sun: '#D7B57A',
  ridge: '#789A93',
  pine: '#3B6D5E',
};

const paperBases = {
  surface0: '#F4EBD9',
  surface1: '#FFFBF2',
  sidebar: '#EFE5D2',
  foreground: '#2A231A',
  accent: '#1E5A50',
  border: '#D6C7AE',
} as const;

const paperStates = deriveNeutralColors('light', paperBases);

/** Warm parchment appearance supplied at runtime to distinguish custom themes from binary switches. */
export const paper: Colors = {
  surface0: paperBases.surface0,
  surface1: paperBases.surface1,
  surface2: '#EADFC9',
  sidebar: paperBases.sidebar,
  sidebarHover: paperStates.sidebarHover,
  sidebarSelected: paperStates.sidebarSelected,
  messageUser: paperStates.messageUser,
  composer: paperStates.composer,
  composerBorder: paperStates.composerBorder,
  foreground: paperBases.foreground,
  foregroundMuted: '#4E4438',
  accent: paperBases.accent,
  onAccent: '#FFFBF2',
  accentSoft: paperStates.accentSoft,
  interactionPressed: paperStates.interactionPressed,
  border: paperBases.border,
  borderControl: '#736655',
  borderFocus: paperStates.borderFocus,
  statusSuccess: '#2E5A35',
  statusDanger: '#8E2F28',
  stop: '#b91c1c',
  onStop: '#ffffff',
  statusWarning: '#6A4907',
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
    label: 14,
    body: 16,
    bodyLarge: 18,
    title: 14,
  },
  lineHeight: {
    caption: 16,
    label: 20,
    body: 24,
    bodyLarge: 28,
    title: 20,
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
  sidebarWidth: 320,
  minSidebarWidth: 200,
  contextWidth: 320,
  minContextWidth: 240,
  topBarHeight: 36,
  minCenterWidth: 400,
  minWorkspaceBodyWidth: 360,
} as const;
