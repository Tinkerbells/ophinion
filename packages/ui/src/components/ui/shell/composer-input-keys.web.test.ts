import { describe, expect, test } from 'vitest';

import { composerPaletteKey, isComposerSubmitKey } from './composer-input-keys.web';

type KeyEvent = Parameters<typeof composerPaletteKey>[0];

function keyEvent(key: string, extra: Record<string, unknown> = {}): KeyEvent {
  return { nativeEvent: { key }, ...extra } as unknown as KeyEvent;
}

function composingEnterEvent(): KeyEvent {
  return { nativeEvent: { key: 'Enter', isComposing: true } } as unknown as KeyEvent;
}

describe('composer palette key handling on web', () => {
  test('maps navigation and selection keys while the palette is open', () => {
    expect(composerPaletteKey(keyEvent('ArrowDown'))).toBe('next');
    expect(composerPaletteKey(keyEvent('ArrowUp'))).toBe('previous');
    expect(composerPaletteKey(keyEvent('Tab'))).toBe('select');
    expect(composerPaletteKey(keyEvent('Enter'))).toBe('select');
    expect(composerPaletteKey(keyEvent('Escape'))).toBe('dismiss');
  });

  test('leaves modified, composing and ordinary keys to the input', () => {
    expect(composerPaletteKey(keyEvent('Enter', { shiftKey: true }))).toBeNull();
    expect(composerPaletteKey(keyEvent('Tab', { shiftKey: true }))).toBeNull();
    expect(composerPaletteKey(keyEvent('ArrowDown', { ctrlKey: true }))).toBeNull();
    expect(composerPaletteKey(keyEvent('ArrowUp', { altKey: true }))).toBeNull();
    expect(composerPaletteKey(keyEvent('Escape', { metaKey: true }))).toBeNull();
    expect(composerPaletteKey(composingEnterEvent())).toBeNull();
    expect(composerPaletteKey(keyEvent('a'))).toBeNull();
  });

  test('keeps plain Enter as submit and Shift+Enter or composition as newline', () => {
    expect(isComposerSubmitKey(keyEvent('Enter'))).toBe(true);
    expect(isComposerSubmitKey(keyEvent('Enter', { shiftKey: true }))).toBe(false);
    expect(isComposerSubmitKey(composingEnterEvent())).toBe(false);
    expect(isComposerSubmitKey(keyEvent('a'))).toBe(false);
  });
});
