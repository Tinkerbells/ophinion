// Copyright 2025-present Mohamed Boudra.
// Modifications Copyright 2026 Ophinion contributors.
// Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
// commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
// Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.

import { describe, expect, it, vi } from 'vitest';
import {
  COARSE_PRIMARY_POINTER_QUERY,
  FINE_PRIMARY_POINTER_QUERY,
  createConstantPointerSource,
  createPointerSource,
  type MediaQueryLike,
} from './pointer-source';

class FakeMediaQuery implements MediaQueryLike {
  matches: boolean;
  readonly active = new Set<() => void>();
  readonly removed = new Set<() => void>();

  constructor(matches: boolean) {
    this.matches = matches;
  }

  addEventListener(_type: 'change', listener: () => void): void {
    this.active.add(listener);
  }

  removeEventListener(_type: 'change', listener: () => void): void {
    this.active.delete(listener);
    this.removed.add(listener);
  }

  set(matches: boolean): void {
    this.matches = matches;
    for (const listener of this.active) listener();
  }
}

function createQueries(fine: boolean, coarse: boolean) {
  const fineQuery = new FakeMediaQuery(fine);
  const coarseQuery = new FakeMediaQuery(coarse);
  const matchMedia = vi.fn((query: string) => {
    if (query === FINE_PRIMARY_POINTER_QUERY) return fineQuery;
    if (query === COARSE_PRIMARY_POINTER_QUERY) return coarseQuery;
    return null;
  });
  return { fineQuery, coarseQuery, matchMedia };
}

describe('primary pointer media query source', () => {
  it('reads fine and coarse primary pointers from the media queries', () => {
    const fine = createQueries(true, false);
    expect(createPointerSource(fine.matchMedia).getSnapshot()).toBe('fine');

    const coarse = createQueries(false, true);
    expect(createPointerSource(coarse.matchMedia).getSnapshot()).toBe('coarse');
  });

  it('reports unknown when neither query matches or matchMedia is unavailable', () => {
    const none = createQueries(false, false);
    expect(createPointerSource(none.matchMedia).getSnapshot()).toBe('unknown');

    const unavailable = createPointerSource(null);
    expect(unavailable.getSnapshot()).toBe('unknown');
    expect(unavailable.subscribe(() => {})).toBeTypeOf('function');
    expect(unavailable.subscribe(() => {})()).toBeUndefined();
  });

  it('treats both matching queries as coarse for conservative touch input', () => {
    const both = createQueries(true, true);
    expect(createPointerSource(both.matchMedia).getSnapshot()).toBe('coarse');
  });

  it('updates on media query change events and cleans up both subscriptions', () => {
    const { fineQuery, coarseQuery, matchMedia } = createQueries(true, false);
    const source = createPointerSource(matchMedia);
    const onChange = vi.fn();
    const unsubscribe = source.subscribe(onChange);

    expect(fineQuery.active.size).toBe(1);
    expect(coarseQuery.active.size).toBe(1);

    fineQuery.set(false);
    coarseQuery.set(true);
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(source.getSnapshot()).toBe('coarse');

    unsubscribe();
    expect(fineQuery.active.size).toBe(0);
    expect(coarseQuery.active.size).toBe(0);
    expect(fineQuery.removed.has(onChange)).toBe(true);
    expect(coarseQuery.removed.has(onChange)).toBe(true);

    fineQuery.set(true);
    coarseQuery.set(false);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('provides a constant native touch source with a no-op subscription', () => {
    const source = createConstantPointerSource('coarse');
    expect(source.getSnapshot()).toBe('coarse');
    const cleanup = source.subscribe(() => {
      throw new Error('constant pointer source must not notify');
    });
    expect(cleanup()).toBeUndefined();
  });
});
