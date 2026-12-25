/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef:
 * packages/app/src/components/context-window-meter.utils.ts and
 * packages/app/src/components/context-window-meter.tsx (usage validity and color thresholds).
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

const CONTEXT_WARNING_PERCENT = 70;
const CONTEXT_DANGER_PERCENT = 90;
const MILLION = 1_000_000;
const THOUSAND = 1_000;

export type ContextUsageTone = 'default' | 'warning' | 'danger';

function isValidContextWindow(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isValidUsedTokens(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** Returns raw usage percentage, or null when either side is missing or invalid. */
export function getContextUsagePercentage(
  contextWindow?: number,
  usedTokens?: number,
): number | null {
  if (!isValidContextWindow(contextWindow) || !isValidUsedTokens(usedTokens)) return null;
  return (usedTokens / contextWindow) * 100;
}

/** Maps raw usage percentage to the same warning/danger bands as the Paseo meter. */
export function contextUsageTone(percentage: number): ContextUsageTone {
  if (percentage > CONTEXT_DANGER_PERCENT) return 'danger';
  if (percentage >= CONTEXT_WARNING_PERCENT) return 'warning';
  return 'default';
}

export function formatContextPercentage(value: number, locale?: string): string {
  return new Intl.NumberFormat(locale, {
    style: 'percent',
    maximumFractionDigits: 0,
  }).format(value / 100);
}

export function formatTokenCount(value: number): string {
  if (value >= MILLION) {
    return `${Math.round(value / MILLION)}m`;
  }
  if (value >= THOUSAND) {
    return `${Math.round(value / THOUSAND)}k`;
  }
  return Math.round(value).toString();
}
