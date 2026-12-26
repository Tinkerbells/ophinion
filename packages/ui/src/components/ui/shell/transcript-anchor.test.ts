/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Upstream files:
 * - packages/app/src/agent-stream/reading-anchor.test.ts (anchor scenarios)
 * - packages/app/src/agent-stream/near-bottom.ts (proximity contract)
 * Modifications: Ophinion transcript rows, follow threshold and simpler replacement-free cases.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { describe, expect, it } from 'vitest';
import {
  FOLLOW_BOTTOM_THRESHOLD,
  createReadingAnchor,
  distanceFromBottom,
  isNearBottom,
  readingRow,
  type TranscriptRow,
} from './transcript-anchor';

const ROWS: readonly TranscriptRow[] = [
  { id: 'first', top: 24, height: 100 },
  { id: 'second', top: 140, height: 200 },
  { id: 'third', top: 360, height: 100 },
];

describe('transcript bottom proximity', () => {
  it('measures the remaining distance below the viewport', () => {
    expect(distanceFromBottom({ contentHeight: 1000, viewportHeight: 400, scrollTop: 580 })).toBe(
      20,
    );
    expect(distanceFromBottom({ contentHeight: 500, viewportHeight: 400, scrollTop: 0 })).toBe(100);
  });

  it('treats the threshold boundary as near the bottom', () => {
    expect(FOLLOW_BOTTOM_THRESHOLD).toBeGreaterThan(0);
    expect(isNearBottom(FOLLOW_BOTTOM_THRESHOLD)).toBe(true);
    expect(isNearBottom(FOLLOW_BOTTOM_THRESHOLD + 1)).toBe(false);
    expect(isNearBottom(-20)).toBe(true);
    expect(isNearBottom(Number.NaN)).toBe(false);
  });
});

describe('reading row selection', () => {
  it('selects the first row crossing the reading line', () => {
    expect(readingRow(ROWS, 0)?.id).toBe('first');
    expect(readingRow(ROWS, 150)?.id).toBe('second');
    expect(readingRow(ROWS, 340)?.id).toBe('third');
  });

  it('falls back to the last row past the content and null for an empty list', () => {
    expect(readingRow(ROWS, 5000)?.id).toBe('third');
    expect(readingRow([], 100)).toBeNull();
  });
});

describe('reading anchor', () => {
  it('keeps the visible row offset when rows above reflow', () => {
    const anchor = createReadingAnchor();
    anchor.scroll(ROWS, 150);
    expect(anchor.rowId).toBe('second');

    const reflowed: readonly TranscriptRow[] = [
      { id: 'first', top: 24, height: 160 },
      { id: 'second', top: 200, height: 150 },
      { id: 'third', top: 370, height: 100 },
    ];
    expect(anchor.reconcile(reflowed, 150)).toBe(210);
    expect(anchor.reconcile(reflowed, 150)).toBe(210);
  });

  it('holds the first visible message below the paging control across a retry and prepend', () => {
    const anchor = createReadingAnchor();
    const tail = [{ id: 'latest', top: 76, height: 110 }];
    anchor.scroll(tail, 0);
    const retry = [{ id: 'latest', top: 160, height: 110 }];
    anchor.scroll(retry, 0);
    const restored = [...ROWS, { id: 'latest', top: 476, height: 110 }];
    const position = anchor.reconcile(restored, 0);
    expect(position).toBe(316);
    expect(anchor.reconcile(restored, position)).toBe(position);
  });

  it('keeps the scroll position when the anchored row has not moved', () => {
    const anchor = createReadingAnchor();
    anchor.scroll(ROWS, 150);
    expect(anchor.reconcile(ROWS, 150)).toBe(150);
  });

  it('clamps the restored position to the content start', () => {
    const anchor = createReadingAnchor();
    anchor.scroll(ROWS, 10);
    const collapsed: readonly TranscriptRow[] = [
      { id: 'first', top: 0, height: 10 },
      { id: 'second', top: 12, height: 40 },
    ];
    expect(anchor.reconcile(collapsed, 10)).toBe(0);
  });

  it('leaves the scroll position unchanged without an anchor or a matching row', () => {
    const anchor = createReadingAnchor();
    expect(anchor.reconcile(ROWS, 120)).toBe(120);
    anchor.scroll(ROWS, 150);
    const replaced: readonly TranscriptRow[] = [{ id: 'other', top: 0, height: 100 }];
    expect(anchor.reconcile(replaced, 150)).toBe(150);
  });

  it('clears the anchor on reset and for an empty row list', () => {
    const anchor = createReadingAnchor();
    anchor.scroll(ROWS, 150);
    anchor.reset();
    expect(anchor.rowId).toBeNull();
    anchor.scroll([], 150);
    expect(anchor.rowId).toBeNull();
  });
});
