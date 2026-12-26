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
  surface1: '#f7f7f7',
  sidebar: '#f7f7f7',
  foreground: '#1c1c1c',
  accent: '#2154b8',
  border: '#ebebeb',
} as const;

const lightStates = deriveNeutralColors('light', lightBases);

/** Notion-inspired surfaces with blue adjusted for pressed-state contrast. */
export const light: Colors = {
  surface0: lightBases.surface0,
  surface1: lightBases.surface1,
  surface2: '#f1f1f1',
  sidebar: lightBases.sidebar,
  sidebarHover: lightStates.sidebarHover,
  sidebarSelected: lightStates.sidebarSelected,
  messageUser: lightStates.messageUser,
  composer: lightStates.composer,
  composerBorder: lightStates.composerBorder,
  foreground: lightBases.foreground,
  foregroundMuted: '#555555',
  accent: lightBases.accent,
  onAccent: '#ffffff',
  accentSoft: lightStates.accentSoft,
  interactionPressed: lightStates.interactionPressed,
  border: lightBases.border,
  borderControl: '#737373',
  borderFocus: lightStates.borderFocus,
  statusSuccess: '#285f3e',
  statusDanger: '#A23A32',
  stop: '#dc2626',
  onStop: '#ffffff',
  statusWarning: '#70500b',
  backdrop: '#0a0a0a',
  ocean: '#2F7074',
  mist: '#CDDCD7',
  sun: '#E2C28A',
  ridge: '#6D8E87',
  pine: '#2C5A4E',
};

const darkBases = {
  surface0: '#191919',
  surface1: '#252525',
  sidebar: '#202020',
  foreground: '#f0efed',
  accent: '#80bcff',
  border: '#303030',
} as const;

const darkStates = deriveNeutralColors('dark', darkBases);

/** Warm white ink and a brighter blue for dark surfaces. */
export const dark: Colors = {
  surface0: darkBases.surface0,
  surface1: darkBases.surface1,
  surface2: '#353535',
  sidebar: darkBases.sidebar,
  sidebarHover: darkStates.sidebarHover,
  sidebarSelected: darkStates.sidebarSelected,
  messageUser: darkStates.messageUser,
  composer: darkStates.composer,
  composerBorder: darkStates.composerBorder,
  foreground: darkBases.foreground,
  foregroundMuted: '#c6c6c6',
  accent: darkBases.accent,
  onAccent: '#191919',
  accentSoft: darkStates.accentSoft,
  interactionPressed: darkStates.interactionPressed,
  border: darkBases.border,
  borderControl: '#949494',
  borderFocus: darkStates.borderFocus,
  statusSuccess: '#70C98E',
  statusDanger: '#ff9e95',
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
    pageTitle: 22,
  },
  lineHeight: {
    caption: 16,
    label: 20,
    body: 24,
    bodyLarge: 28,
    title: 20,
    pageTitle: 28,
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

export type FontChoice = { family: string; size: number };
export const defaultFonts = {
  interface: { family: '', size: 16 },
  prompt: { family: '', size: 14 },
  code: { family: '', size: 13 },
  separate: false,
  wrap: true,
  smoothing: false,
};
export type FontPreferences = typeof defaultFonts;
export type FontRole = 'interface' | 'prompt' | 'code';

export { SYNTAX_ROLE_TOKENS, syntaxColors, type SyntaxColors } from './syntax.ts';
