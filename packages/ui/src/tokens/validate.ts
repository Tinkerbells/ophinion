/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef,
 * packages/app/src/styles/theme.ts and packages/app/src/styles/theme-contrast.test.ts
 * (semantic role validation and contrast gates).
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { contrastRatio, isHexColor, mixHexColors } from './contrast.ts';
import type { Colors } from './index';

export const COLOR_ROLES = [
  'surface0',
  'surface1',
  'surface2',
  'sidebar',
  'sidebarHover',
  'sidebarSelected',
  'messageUser',
  'composer',
  'composerBorder',
  'foreground',
  'foregroundMuted',
  'accent',
  'onAccent',
  'accentSoft',
  'interactionPressed',
  'border',
  'borderControl',
  'borderFocus',
  'statusSuccess',
  'statusDanger',
  'stop',
  'onStop',
  'statusWarning',
  'backdrop',
  'ocean',
  'mist',
  'sun',
  'ridge',
  'pine',
] as const;

export type ColorRole = (typeof COLOR_ROLES)[number];

export type ColorValidationResult = { ok: true; colors: Colors } | { ok: false; reason: string };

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
const TEXT_THRESHOLD = 4.5;
const NON_TEXT_THRESHOLD = 3;
const HOVER_OVERLAY_ALPHA = 0.08;
const ACCENT_HOVER_OPACITY = 0.92;
const ACCENT_PRESSED_OPACITY = 0.84;
const TEXT_ON_SURFACES = [
  'foreground',
  'foregroundMuted',
  'accent',
  'statusSuccess',
  'statusDanger',
  'statusWarning',
] as const;

function displayRole(role: string): string {
  const cleaned = role.replace(/[^A-Za-z0-9_-]/g, '?').slice(0, 32);
  const safe = cleaned.length > 0 ? cleaned : '?';
  return role.length > 32 ? `${safe}...` : safe;
}

function isColorMap(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkRequiredKeys(input: Record<string, unknown>): string | undefined {
  for (const role of COLOR_ROLES) {
    if (!Object.prototype.hasOwnProperty.call(input, role)) {
      return `Missing color role: ${role}`;
    }
  }
  const allowed = new Set<string>(COLOR_ROLES);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      return `Unexpected color role: ${displayRole(key)}`;
    }
  }
  return undefined;
}

function checkColorSyntax(input: Record<string, unknown>): string | undefined {
  for (const role of COLOR_ROLES) {
    if (!isHexColor(input[role])) {
      return `Invalid color for role "${role}": expected a 6-digit hex color`;
    }
  }
  return undefined;
}

function readColor(input: Record<string, unknown>, role: ColorRole): string {
  const value = input[role];
  return typeof value === 'string' ? value : '';
}

function snapshotColors(input: Record<string, unknown>): Colors {
  return {
    surface0: readColor(input, 'surface0'),
    surface1: readColor(input, 'surface1'),
    surface2: readColor(input, 'surface2'),
    sidebar: readColor(input, 'sidebar'),
    sidebarHover: readColor(input, 'sidebarHover'),
    sidebarSelected: readColor(input, 'sidebarSelected'),
    messageUser: readColor(input, 'messageUser'),
    composer: readColor(input, 'composer'),
    composerBorder: readColor(input, 'composerBorder'),
    foreground: readColor(input, 'foreground'),
    foregroundMuted: readColor(input, 'foregroundMuted'),
    accent: readColor(input, 'accent'),
    onAccent: readColor(input, 'onAccent'),
    accentSoft: readColor(input, 'accentSoft'),
    interactionPressed: readColor(input, 'interactionPressed'),
    border: readColor(input, 'border'),
    borderControl: readColor(input, 'borderControl'),
    borderFocus: readColor(input, 'borderFocus'),
    statusSuccess: readColor(input, 'statusSuccess'),
    statusDanger: readColor(input, 'statusDanger'),
    stop: readColor(input, 'stop'),
    onStop: readColor(input, 'onStop'),
    statusWarning: readColor(input, 'statusWarning'),
    backdrop: readColor(input, 'backdrop'),
    ocean: readColor(input, 'ocean'),
    mist: readColor(input, 'mist'),
    sun: readColor(input, 'sun'),
    ridge: readColor(input, 'ridge'),
    pine: readColor(input, 'pine'),
  };
}

function contrastFailure(label: string, ratio: number, minimum: number): string | undefined {
  if (ratio >= minimum) return undefined;
  return `Contrast too low: ${label} (${ratio.toFixed(2)}:1, minimum ${minimum.toFixed(1)}:1)`;
}

function checkPair(
  colors: Colors,
  foreground: ColorRole,
  background: ColorRole,
  minimum: number,
): string | undefined {
  return contrastFailure(
    `${foreground} on ${background}`,
    contrastRatio(colors[foreground], colors[background]),
    minimum,
  );
}

function checkTextContrast(colors: Colors): string | undefined {
  for (const foreground of TEXT_ON_SURFACES) {
    for (const surface of TEXT_SURFACES) {
      const failure = checkPair(colors, foreground, surface, TEXT_THRESHOLD);
      if (failure) return failure;
    }
  }
  return checkPair(colors, 'onAccent', 'accent', TEXT_THRESHOLD);
}

function checkControlStates(colors: Colors): string | undefined {
  for (const surface of CONTROL_SURFACES) {
    const hovered = mixHexColors(colors[surface], colors.foreground, HOVER_OVERLAY_ALPHA);
    for (const text of ['foreground', 'foregroundMuted'] as const) {
      const failure = contrastFailure(
        `${text} on hovered ${surface}`,
        contrastRatio(colors[text], hovered),
        TEXT_THRESHOLD,
      );
      if (failure) return failure;
    }
    for (const opacity of [ACCENT_HOVER_OPACITY, ACCENT_PRESSED_OPACITY]) {
      const fill = mixHexColors(colors[surface], colors.accent, opacity);
      const label = mixHexColors(colors[surface], colors.onAccent, opacity);
      const percent = Math.round(opacity * 100);
      const failure = contrastFailure(
        `onAccent on accent at ${percent}% over ${surface}`,
        contrastRatio(label, fill),
        TEXT_THRESHOLD,
      );
      if (failure) return failure;
    }
  }
  return undefined;
}

function checkNonTextContrast(colors: Colors): string | undefined {
  const stopFailure = checkPair(colors, 'onStop', 'stop', NON_TEXT_THRESHOLD);
  if (stopFailure) return stopFailure;
  for (const surface of CONTROL_SURFACES) {
    const failure = checkPair(colors, 'borderControl', surface, NON_TEXT_THRESHOLD);
    if (failure) return failure;
  }
  for (const surface of TEXT_SURFACES) {
    const failure = checkPair(colors, 'borderFocus', surface, NON_TEXT_THRESHOLD);
    if (failure) return failure;
  }
  return undefined;
}

/** Validates a complete color map: exact roles, opaque hex values and required contrast. */
export function validateColors(candidate: unknown): ColorValidationResult {
  if (!isColorMap(candidate)) {
    return { ok: false, reason: 'Appearance must be a color map object' };
  }
  const structureFailure = checkRequiredKeys(candidate) ?? checkColorSyntax(candidate);
  if (structureFailure) return { ok: false, reason: structureFailure };

  const colors = snapshotColors(candidate);
  const contrastError =
    checkTextContrast(colors) ?? checkControlStates(colors) ?? checkNonTextContrast(colors);
  if (contrastError) return { ok: false, reason: contrastError };

  return { ok: true, colors };
}
