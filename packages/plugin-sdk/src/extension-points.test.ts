import { describe, expect, expectTypeOf, test } from 'vitest';
import {
  CONTRIBUTION_ID_MAX_LENGTH,
  defineExtensionPoint,
  isValidContributionId,
  isValidExtensionPointName,
  type PluginExtensionPoint,
  type PluginExtensionPointValue,
} from './extension-points.js';
import { PluginError } from './errors.js';

describe('extension point tokens', () => {
  test('validates dot-qualified extension point names', () => {
    for (const name of ['notes.items', 'learning.session.mode', 'a.b', 'a1.b-c', 'x.y.z-2']) {
      expect(isValidExtensionPointName(name), name).toBe(true);
    }
    for (const name of [
      '',
      'notes',
      'Notes.items',
      'notes..items',
      '.notes.items',
      'notes.items.',
      '1notes.items',
      'notes.Items',
      'notes.item_s',
      'notes.item one',
    ]) {
      expect(isValidExtensionPointName(name), name).toBe(false);
    }
  });

  test('defineExtensionPoint returns a frozen named token', () => {
    const token = defineExtensionPoint<{ label: string }>('notes.badge');
    expect(token.name).toBe('notes.badge');
    expect(Object.isFrozen(token)).toBe(true);
    expectTypeOf(token).toEqualTypeOf<PluginExtensionPoint<{ label: string }>>();
    expectTypeOf<PluginExtensionPointValue<typeof token>>().toEqualTypeOf<{ label: string }>();
  });

  test('defineExtensionPoint rejects invalid names with invalid_identifier', () => {
    try {
      defineExtensionPoint('invalid');
      throw new Error('expected defineExtensionPoint to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(PluginError);
      expect((error as PluginError).code).toBe('invalid_identifier');
    }
  });

  test('validates contribution identifiers and bounds', () => {
    for (const id of ['a', 'a1', 'note-1', '0abc', 'a'.repeat(CONTRIBUTION_ID_MAX_LENGTH)]) {
      expect(isValidContributionId(id), id).toBe(true);
    }
    for (const id of [
      '',
      '-a',
      'A',
      'a_b',
      'a.b',
      'a b',
      'a'.repeat(CONTRIBUTION_ID_MAX_LENGTH + 1),
    ]) {
      expect(isValidContributionId(id), id).toBe(false);
    }
  });
});
