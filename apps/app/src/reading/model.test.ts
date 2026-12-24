// New file (not derived from Paseo): tests for the app-local reading preferences view model.

import { autorun } from 'mobx';
import { describe, expect, test } from 'vitest';
import { ReadingModel } from './model.js';

describe('ReadingModel', () => {
  test('previews draft edits immediately without changing applied values', () => {
    const model = new ReadingModel();
    const seen: string[] = [];
    const dispose = autorun(() => seen.push(model.preview.appearance));

    model.edit();
    model.update({ appearance: 'paper', large: true, sample: 'A new passage about rain.' });

    expect(model.preview).toEqual({
      appearance: 'paper',
      large: true,
      sample: 'A new passage about rain.',
    });
    expect(model.applied.appearance).toBe('system');
    expect(model.applied.large).toBe(false);
    expect(seen.at(-1)).toBe('paper');

    dispose();
  });

  test('rejects a blank sample together with its draft and accepts a correction', () => {
    const model = new ReadingModel();
    const before = model.applied;

    model.edit();
    model.update({ appearance: 'dark', large: true, sample: '  \n\t ' });
    model.apply();

    expect(model.error).toEqual(expect.any(String));
    expect(model.error?.trim().length).toBeGreaterThan(0);
    expect(model.applied).toBe(before);
    expect(model.draft).toEqual({ appearance: 'dark', large: true, sample: '  \n\t ' });
    expect(model.confirming).toBe(false);

    model.update({ sample: 'Snow feeds the valley streams.' });
    expect(model.error).toBeNull();

    model.apply();
    expect(model.error).toBeNull();
    expect(model.applied).toEqual({
      appearance: 'dark',
      large: true,
      sample: 'Snow feeds the valley streams.',
    });
    expect(model.draft).toBeNull();
    expect(model.preview).toBe(model.applied);
  });

  test('applies values together and reopens with the applied values', () => {
    const model = new ReadingModel();
    const next = { appearance: 'light' as const, large: true, sample: 'Mist climbs the ridge.' };

    model.edit();
    model.update(next);
    expect(model.draft).not.toBe(model.applied);

    model.apply();
    expect(model.applied).toEqual(next);
    expect(model.draft).toBeNull();
    expect(model.preview).toEqual(next);

    model.edit();
    expect(model.draft).toEqual(next);
    expect(model.error).toBeNull();
    expect(model.confirming).toBe(false);
  });

  test('asks before discarding dirty edits, preserves them on resume, and discards together', () => {
    const model = new ReadingModel();
    const applied = model.applied;

    model.edit();
    model.update({ appearance: 'paper', large: true, sample: 'Clouds gather over the peak.' });
    model.cancel();

    expect(model.confirming).toBe(true);
    expect(model.draft).toEqual({
      appearance: 'paper',
      large: true,
      sample: 'Clouds gather over the peak.',
    });
    expect(model.applied).toBe(applied);
    expect(model.preview.appearance).toBe('paper');

    model.resume();
    expect(model.confirming).toBe(false);
    expect(model.draft).toEqual({
      appearance: 'paper',
      large: true,
      sample: 'Clouds gather over the peak.',
    });
    expect(model.preview.large).toBe(true);

    model.cancel();
    expect(model.confirming).toBe(true);
    model.discard();

    expect(model.confirming).toBe(false);
    expect(model.draft).toBeNull();
    expect(model.error).toBeNull();
    expect(model.applied).toBe(applied);
    expect(model.preview).toBe(applied);
  });

  test('cancels clean edits without confirmation', () => {
    const model = new ReadingModel();
    model.edit();
    model.cancel();

    expect(model.confirming).toBe(false);
    expect(model.draft).toBeNull();
    expect(model.error).toBeNull();
  });
});
