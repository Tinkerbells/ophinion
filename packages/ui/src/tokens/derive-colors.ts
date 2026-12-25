/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef,
 * packages/app/src/styles/derive-colors.ts (contrast-stepped, derived theme roles).
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { stepContrast } from './contrast.ts';

export type ColorScheme = 'light' | 'dark';

export interface NeutralColorBases {
  surface0: string;
  surface1: string;
  sidebar: string;
  foreground: string;
  accent: string;
  border: string;
}

export interface DerivedNeutralColors {
  accentSoft: string;
  messageUser: string;
  composer: string;
  composerBorder: string;
  sidebarHover: string;
  sidebarSelected: string;
  interactionPressed: string;
  borderFocus: string;
}

interface NeutralColorSteps {
  sidebarHover: number;
  sidebarSelected: number;
  accentSoft: number;
  messageUser: number;
  interactionPressed: number;
  borderFocus: number;
}

// Steps are WCAG contrast ratios from the surface each role sits on, so hover, selection and
// press stay equally visible on light and dark palettes instead of inheriting a fixed lightness.
const NEUTRAL_STEPS: Record<ColorScheme, NeutralColorSteps> = {
  light: {
    sidebarHover: 1.1,
    sidebarSelected: 1.22,
    accentSoft: 1.2,
    messageUser: 1.25,
    interactionPressed: 1.35,
    borderFocus: 1.25,
  },
  dark: {
    sidebarHover: 1.1,
    sidebarSelected: 1.35,
    accentSoft: 1.45,
    messageUser: 1.35,
    interactionPressed: 1.8,
    borderFocus: 1.25,
  },
};

/** Derives neutral interaction, conversation and focus roles from a theme's base anchors. */
export function deriveNeutralColors(
  scheme: ColorScheme,
  bases: NeutralColorBases,
): DerivedNeutralColors {
  const steps = NEUTRAL_STEPS[scheme];
  return {
    accentSoft: stepContrast(bases.surface0, bases.foreground, steps.accentSoft),
    messageUser: stepContrast(bases.surface0, bases.foreground, steps.messageUser),
    composer: bases.surface1,
    composerBorder: bases.border,
    sidebarHover: stepContrast(bases.sidebar, bases.foreground, steps.sidebarHover),
    sidebarSelected: stepContrast(bases.sidebar, bases.foreground, steps.sidebarSelected),
    interactionPressed: stepContrast(bases.surface0, bases.foreground, steps.interactionPressed),
    borderFocus: stepContrast(bases.accent, bases.foreground, steps.borderFocus),
  };
}
