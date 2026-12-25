/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Upstream files:
 * - packages/app/src/agent-stream/reading-anchor.ts (reading row ownership and offset preservation)
 * - packages/app/src/agent-stream/near-bottom.ts (follow-bottom proximity)
 * - packages/app/src/agent-stream/spacing.ts (follow threshold)
 * Modifications: simple ordered message rows without disclosure pins, virtualization replacements
 * or segment geometry; Ophinion spacing tokens.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { spacing } from '../../../tokens';

export const FOLLOW_BOTTOM_THRESHOLD = spacing[6];
const READING_LINE_OFFSET = 8;

export interface TranscriptRow {
  readonly id: string;
  readonly top: number;
  readonly height: number;
}

export interface TranscriptMetrics {
  readonly contentHeight: number;
  readonly viewportHeight: number;
  readonly scrollTop: number;
}

export interface ReadingAnchor {
  /** Remembers the row at the reading line and its viewport offset after a user scroll. */
  scroll(rows: readonly TranscriptRow[], scrollTop: number): void;
  /** Returns the scroll position that keeps the anchored row at its viewport offset. */
  reconcile(rows: readonly TranscriptRow[], scrollTop: number): number;
  readonly rowId: string | null;
  reset(): void;
}

export function distanceFromBottom(metrics: TranscriptMetrics): number {
  return metrics.contentHeight - metrics.viewportHeight - metrics.scrollTop;
}

export function isNearBottom(distance: number, threshold = FOLLOW_BOTTOM_THRESHOLD): boolean {
  return Number.isFinite(distance) && distance <= threshold;
}

/** First row crossing the reading line, or the last row when the line is past the content. */
export function readingRow(
  rows: readonly TranscriptRow[],
  scrollTop: number,
): TranscriptRow | null {
  const line = scrollTop + READING_LINE_OFFSET;
  return rows.find((row) => row.top + row.height > line) ?? rows.at(-1) ?? null;
}

export function createReadingAnchor(): ReadingAnchor {
  let anchor: { readonly id: string; readonly offset: number } | null = null;

  return {
    scroll(rows, scrollTop) {
      const row = readingRow(rows, scrollTop);
      anchor = row === null ? null : { id: row.id, offset: scrollTop - row.top };
    },
    reconcile(rows, scrollTop) {
      if (anchor === null) return scrollTop;
      const { id, offset } = anchor;
      const row = rows.find((candidate) => candidate.id === id);
      if (row === undefined) return scrollTop;
      return Math.max(0, row.top + offset);
    },
    get rowId() {
      return anchor?.id ?? null;
    },
    reset() {
      anchor = null;
    },
  };
}
