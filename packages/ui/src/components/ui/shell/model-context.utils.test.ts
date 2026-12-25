/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef:
 * packages/app/src/components/context-window-meter.utils.test.ts.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { describe, expect, it } from 'vitest';

import {
  contextUsageTone,
  formatContextPercentage,
  formatTokenCount,
  getContextUsagePercentage,
} from './model-context.utils';

describe('model context usage helpers', () => {
  it('computes percentages only from a positive window and non-negative usage', () => {
    expect(getContextUsagePercentage(200_000, 80_000)).toBe(40);
    expect(getContextUsagePercentage(200_000, 0)).toBe(0);
    expect(getContextUsagePercentage(100, 125)).toBe(125);
    expect(getContextUsagePercentage(undefined, 80_000)).toBeNull();
    expect(getContextUsagePercentage(200_000, undefined)).toBeNull();
    expect(getContextUsagePercentage(0, 0)).toBeNull();
    expect(getContextUsagePercentage(-1, 0)).toBeNull();
    expect(getContextUsagePercentage(Number.NaN, 10)).toBeNull();
    expect(getContextUsagePercentage(Number.POSITIVE_INFINITY, 10)).toBeNull();
    expect(getContextUsagePercentage(100, -1)).toBeNull();
    expect(getContextUsagePercentage(100, Number.NaN)).toBeNull();
  });

  it('uses warning and danger bands at the Paseo thresholds', () => {
    expect(contextUsageTone(0)).toBe('default');
    expect(contextUsageTone(69.9)).toBe('default');
    expect(contextUsageTone(70)).toBe('warning');
    expect(contextUsageTone(90)).toBe('warning');
    expect(contextUsageTone(90.1)).toBe('danger');
    expect(contextUsageTone(125)).toBe('danger');
  });

  it('localizes percentages without hiding context overflow', () => {
    expect(formatContextPercentage(125, 'en')).toBe('125%');
    expect(formatContextPercentage(42, 'fr')).toBe('42\u00a0%');
  });

  it('formats token counts with the same compact units as the Paseo meter', () => {
    expect(formatTokenCount(999)).toBe('999');
    expect(formatTokenCount(80_000)).toBe('80k');
    expect(formatTokenCount(1_500_000)).toBe('2m');
  });
});
