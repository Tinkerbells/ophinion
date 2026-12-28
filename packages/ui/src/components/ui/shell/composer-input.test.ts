import { describe, expect, test } from 'vitest';

import { resolveComposerInputBounds } from './composer-input-bounds';

describe('composer input bounds', () => {
  test('keeps transcript room on short touch viewports', () => {
    for (const availableHeight of [430, 450]) {
      const bounds = resolveComposerInputBounds({
        availableHeight,
        touch: true,
      });
      expect(bounds.maxHeight).toBeLessThanOrEqual(56);
      expect(bounds.maxHeight).toBeGreaterThanOrEqual(bounds.minHeight);
    }
  });

  test('allows a taller draft on regular touch viewports', () => {
    const bounds = resolveComposerInputBounds({
      availableHeight: 800,
      touch: true,
    });
    expect(bounds.maxHeight).toBeGreaterThan(56);
  });
});
