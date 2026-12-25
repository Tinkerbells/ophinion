import { describe, expect, test } from 'vitest';
import { filterMenuOptions, normalizeMenuSearch } from './anchored-menu-model';

const OPTIONS = [
  { value: 'a', label: 'Model A', group: 'Local provider', description: 'Ready' },
  {
    value: 'b',
    label: 'Model B',
    group: 'Remote provider',
    description: 'Unavailable: unreachable',
  },
  { value: 'c', label: 'Writing coach', group: 'Remote provider', searchText: 'api/coach' },
];

describe('anchored menu search', () => {
  test('matches every query token against label, group, description and search text', () => {
    expect(filterMenuOptions(OPTIONS, '').map((option) => option.value)).toEqual(['a', 'b', 'c']);
    expect(filterMenuOptions(OPTIONS, 'writing remote').map((option) => option.value)).toEqual([
      'c',
    ]);
    expect(filterMenuOptions(OPTIONS, 'unreachable').map((option) => option.value)).toEqual(['b']);
    expect(filterMenuOptions(OPTIONS, 'api/coach').map((option) => option.value)).toEqual(['c']);
    expect(filterMenuOptions(OPTIONS, 'missing')).toEqual([]);
    expect(normalizeMenuSearch('  Local   Provider ')).toBe('local provider');
  });
});
