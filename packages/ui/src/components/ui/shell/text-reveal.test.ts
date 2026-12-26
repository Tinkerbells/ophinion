// New file (not derived from Paseo or T3 Code): unit tests for the adapted plain-text reveal policy.

import { describe, expect, test } from 'vitest';
import {
  advanceTextReveal,
  beginTextReveal,
  clampToSafeRevealBoundary,
  completeTextReveal,
  computeRevealStep,
  isTextRevealSettled,
  nextTextRevealFrame,
  retargetTextReveal,
  TEXT_REVEAL_FRAME_INTERVAL_MS,
  TEXT_REVEAL_HORIZON_MS,
  visibleRevealedText,
  withholdPartialClosingFence,
} from './text-reveal';

describe('text reveal pacing', () => {
  test('reveals whole on first sight and snaps on completion', () => {
    const text = 'First arrived chunk.';
    const first = beginTextReveal(text);
    expect(first).toEqual({ target: text, revealed: text.length });
    expect(isTextRevealSettled(first)).toBe(true);

    expect(completeTextReveal({ target: 'abc', revealed: 1 })).toEqual({
      target: 'abc',
      revealed: 3,
    });
    expect(completeTextReveal({ target: 'abc', revealed: 3 })).toEqual({
      target: 'abc',
      revealed: 3,
    });
  });

  test('paces growth from the backlog and finishes the tail', () => {
    const initial = beginTextReveal('Hello');
    const grown = retargetTextReveal(initial, 'Hello world');
    expect(grown).toEqual({ target: 'Hello world', revealed: 5 });

    const advanced = advanceTextReveal(grown, 50);
    expect(advanced.revealed).toBeGreaterThan(5);
    expect(advanced.revealed).toBeLessThan(11);
    expect(advanceTextReveal(advanced, 50).revealed).toBeGreaterThan(advanced.revealed);
    expect(completeTextReveal(advanced)).toEqual({ target: 'Hello world', revealed: 11 });
  });

  test('a new segment prefix starts whole instead of animating a replacement', () => {
    const initial = beginTextReveal('Old answer');
    expect(retargetTextReveal(initial, 'New answer')).toEqual({
      target: 'New answer',
      revealed: 10,
    });
    expect(retargetTextReveal(beginTextReveal(''), 'First text')).toEqual({
      target: 'First text',
      revealed: 10,
    });
    expect(retargetTextReveal(initial, 'Old answer longer')).toEqual({
      target: 'Old answer longer',
      revealed: 10,
    });
  });

  test('reveal step scales with backlog and clamps elapsed time', () => {
    expect(computeRevealStep({ backlog: 0, elapsedMs: 16 })).toBe(0);
    expect(computeRevealStep({ backlog: 100, elapsedMs: 0 })).toBe(0);
    expect(computeRevealStep({ backlog: 100, elapsedMs: TEXT_REVEAL_HORIZON_MS })).toBe(100);
    expect(computeRevealStep({ backlog: 100, elapsedMs: 1000 })).toBe(100);
    expect(computeRevealStep({ backlog: 100, elapsedMs: 16 })).toBe(
      Math.ceil((100 * 16) / TEXT_REVEAL_HORIZON_MS),
    );
    expect(computeRevealStep({ backlog: 1, elapsedMs: 1 })).toBe(1);
    expect(computeRevealStep({ backlog: 100, elapsedMs: 16, horizonMs: 0 })).toBe(100);
  });

  test('throttles reveal frames to 60Hz and carries the remainder', () => {
    expect(nextTextRevealFrame(null, 100)).toEqual({
      elapsedMs: TEXT_REVEAL_FRAME_INTERVAL_MS,
      frameAtMs: 100,
    });
    const previous = 100;
    expect(nextTextRevealFrame(previous, previous + 5)).toBeNull();
    const next = nextTextRevealFrame(previous, previous + 20);
    expect(next?.elapsedMs).toBe(20);
    expect(next?.frameAtMs).toBe(previous + 20 - (20 % TEXT_REVEAL_FRAME_INTERVAL_MS));
  });

  test('never paints unarrived text and avoids splitting clusters at the boundary', () => {
    const target = 'a 👨‍👩‍👧‍👦 b';
    const state = { target, revealed: target.indexOf('👨') + 1 };
    const visible = visibleRevealedText(state, { streaming: true });
    expect(visible).toBe('a ');
    expect(target.startsWith(visible)).toBe(true);

    const settled = beginTextReveal('Done');
    expect(visibleRevealedText(settled, { streaming: true })).toBe('Done');
    expect(visibleRevealedText({ target: 'Done more', revealed: 4 }, { streaming: false })).toBe(
      'Done more',
    );
  });

  test('withholds an incomplete trailing surrogate while streaming', () => {
    const target = `ok ${String.fromCharCode(0xd83d)}`;
    expect(visibleRevealedText(beginTextReveal(target), { streaming: true })).toBe('ok ');
    expect(visibleRevealedText(beginTextReveal(target), { streaming: false })).toBe(target);
  });

  test('repeats trailing-cluster trimming until no split cluster fragment remains', () => {
    const highSurrogate = String.fromCharCode(0xd83d);
    const target = `ok ${highSurrogate}\u200d`;
    expect(visibleRevealedText(beginTextReveal(target), { streaming: true })).toBe('ok ');
    expect(visibleRevealedText(beginTextReveal(target), { streaming: false })).toBe(target);

    const familyWithJoiner = 'ok 👨\u200d';
    expect(visibleRevealedText(beginTextReveal(familyWithJoiner), { streaming: true })).toBe(
      'ok 👨',
    );

    const highSurrogateThenOddRegional = `ok ${highSurrogate}\u200d🇺`;
    expect(
      visibleRevealedText(beginTextReveal(highSurrogateThenOddRegional), { streaming: true }),
    ).toBe('ok ');
  });

  test('clamps cut indexes safely', () => {
    const text = 'a 👨‍👩‍👧‍👦 b';
    expect(clampToSafeRevealBoundary(text, 0)).toBe(0);
    expect(clampToSafeRevealBoundary(text, text.length)).toBe(text.length);
    const start = text.indexOf('👨');
    expect(clampToSafeRevealBoundary(text, start + 2)).toBe(start);
  });
});

describe('markdown-aware reveal boundary', () => {
  test('withholds a partial closing fence while the block is still open', () => {
    const partial = '```ts\nconst x = 1;\n``';
    expect(withholdPartialClosingFence(partial)).toBe('```ts\nconst x = 1;\n');
    expect(withholdPartialClosingFence('```ts\nconst x = 1;\n```')).toBe(
      '```ts\nconst x = 1;\n```',
    );
    expect(withholdPartialClosingFence('plain `` text')).toBe('plain `` text');
  });

  test('holds a fence-looking line inside an open block instead of flashing code', () => {
    const target = '```ts\nconst x = 1;\n``';
    const state = beginTextReveal(target);
    expect(visibleRevealedText(state, { streaming: true })).toBe('```ts\nconst x = 1;\n');
    expect(visibleRevealedText(state, { streaming: false })).toBe(target);
  });
});
