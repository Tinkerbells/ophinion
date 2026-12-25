import { describe, expect, it } from 'vitest';
import { decideActivate, decideSecondInstance, decideWindowAllClosed } from './window-lifecycle.js';

describe('desktop lifecycle decisions', () => {
  it('focuses and reveals the existing window on a second launch', () => {
    expect(decideSecondInstance({ exists: true, isMinimized: true, isVisible: true })).toEqual({
      kind: 'focus',
      restore: true,
      show: false,
      focus: true,
    });
    expect(decideSecondInstance({ exists: true, isMinimized: false, isVisible: false })).toEqual({
      kind: 'focus',
      restore: false,
      show: true,
      focus: true,
    });
    expect(decideSecondInstance({ exists: true, isMinimized: false, isVisible: true })).toEqual({
      kind: 'focus',
      restore: false,
      show: false,
      focus: true,
    });
  });

  it('defers a second launch that arrives before the first window exists', () => {
    expect(decideSecondInstance(null)).toEqual({ kind: 'defer' });
    expect(decideSecondInstance({ exists: false, isMinimized: false, isVisible: false })).toEqual({
      kind: 'defer',
    });
  });

  it('creates a window on activation only when none exists', () => {
    expect(decideActivate(null)).toEqual({ kind: 'create' });
    expect(decideActivate({ exists: false, isMinimized: false, isVisible: false })).toEqual({
      kind: 'create',
    });
    expect(decideActivate({ exists: true, isMinimized: true, isVisible: false })).toEqual({
      kind: 'focus',
      restore: true,
      show: true,
      focus: true,
    });
  });

  it('quits when the last window closes except on macOS', () => {
    expect(decideWindowAllClosed('linux')).toBe('quit');
    expect(decideWindowAllClosed('win32')).toBe('quit');
    expect(decideWindowAllClosed('freebsd')).toBe('quit');
    expect(decideWindowAllClosed('darwin')).toBe('stay');
  });
});
