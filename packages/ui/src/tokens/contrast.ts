/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef,
 * packages/app/src/utils/color.ts (contrast math and contrast stepping).
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

/** Opaque sRGB channels in the 0–1 range. */
export type Rgb = readonly [number, number, number];

const FULL_HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

export function isHexColor(value: unknown): value is string {
  return typeof value === 'string' && FULL_HEX_COLOR.test(value);
}

/** Parses an opaque six-digit hex color; returns null for anything else. */
export function parseHexColor(hex: string): Rgb | null {
  if (!FULL_HEX_COLOR.test(hex)) return null;
  return [
    Number.parseInt(hex.slice(1, 3), 16) / 255,
    Number.parseInt(hex.slice(3, 5), 16) / 255,
    Number.parseInt(hex.slice(5, 7), 16) / 255,
  ];
}

function requireRgb(hex: string): Rgb {
  const rgb = parseHexColor(hex);
  if (!rgb) throw new TypeError('Expected a 6-digit hex color');
  return rgb;
}

function srgbToLinear(channel: number): number {
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

function linearToSrgb(channel: number): number {
  return channel <= 0.0031308 ? channel * 12.92 : 1.055 * channel ** (1 / 2.4) - 0.055;
}

function toHexChannel(channel: number): string {
  const clamped = Math.min(1, Math.max(0, channel));
  return Math.round(clamped * 255)
    .toString(16)
    .padStart(2, '0');
}

function relativeLuminanceOf(rgb: Rgb): number {
  return (
    0.2126 * srgbToLinear(rgb[0]) + 0.7152 * srgbToLinear(rgb[1]) + 0.0722 * srgbToLinear(rgb[2])
  );
}

/** WCAG relative luminance for an opaque six-digit hex color. */
export function relativeLuminance(hex: string): number {
  return relativeLuminanceOf(requireRgb(hex));
}

/** WCAG contrast ratio between two opaque six-digit hex colors, from 1 to 21. */
export function contrastRatio(first: string, second: string): number {
  const a = relativeLuminance(first);
  const b = relativeLuminance(second);
  const lighter = Math.max(a, b);
  const darker = Math.min(a, b);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Moves `hex` toward `toward` until it sits at `ratio` WCAG contrast from where it started.
 * Blends in linear light so hue stays with the base; a ratio the target cannot reach stops there.
 */
export function stepContrast(hex: string, toward: string, ratio: number): string {
  if (!Number.isFinite(ratio) || ratio < 1) {
    throw new RangeError('Contrast step ratio must be at least 1');
  }
  const from = requireRgb(hex);
  const goal = requireRgb(toward);
  const fromLuminance = relativeLuminanceOf(from);
  const goalLuminance = relativeLuminanceOf(goal);
  if (goalLuminance === fromLuminance) return hex.toLowerCase();
  const lighter = goalLuminance > fromLuminance;
  const targetLuminance = lighter
    ? ratio * (fromLuminance + 0.05) - 0.05
    : (fromLuminance + 0.05) / ratio - 0.05;
  const reach = (targetLuminance - fromLuminance) / (goalLuminance - fromLuminance);
  const amount = Math.min(1, Math.max(0, reach));
  const channels = from.map((channel, index) => {
    const start = srgbToLinear(channel);
    const end = srgbToLinear(goal[index] ?? channel);
    return toHexChannel(linearToSrgb(start + (end - start) * amount));
  });
  return `#${channels.join('')}`;
}

/** Blends `hex` toward `toward` by `amount` in sRGB: 0 keeps `hex`, 1 returns `toward`. */
export function mixHexColors(hex: string, toward: string, amount: number): string {
  if (!Number.isFinite(amount) || amount < 0 || amount > 1) {
    throw new RangeError('Color mix amount must be between 0 and 1');
  }
  const from = requireRgb(hex);
  const goal = requireRgb(toward);
  const channels = [
    toHexChannel(from[0] + (goal[0] - from[0]) * amount),
    toHexChannel(from[1] + (goal[1] - from[1]) * amount),
    toHexChannel(from[2] + (goal[2] - from[2]) * amount),
  ];
  return `#${channels.join('')}`;
}

/** Composites a full-opacity hex backdrop with `color` at `alpha`, as rendered over `backdrop`. */
export function paintHexOver(backdrop: string, color: string, alpha: number): string {
  return mixHexColors(backdrop, color, alpha);
}
