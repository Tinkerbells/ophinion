import { describe, expect, test } from 'vitest';
import { groupModelOptions, matchesModelSearch, normalizeModelSearch } from './model-picker';
import type { ModelOption } from './types';

const MODELS: readonly ModelOption[] = [
  { id: 'omp-1/model-a', label: 'Model A', providerLabel: 'Local OMP', status: 'ready' },
  {
    id: 'omp-1/model-b',
    label: 'Model B',
    providerLabel: 'Local OMP',
    status: 'ready',
    stale: true,
  },
  {
    id: 'api/model-a',
    label: 'Model A',
    providerLabel: 'Remote API',
    status: 'unavailable',
    unavailableReason: 'unreachable',
  },
  { id: 'solo/model-c', label: 'Solo', status: 'ready' },
];

describe('model picker grouping and search', () => {
  test('groups models by provider while preserving order and stale/unavailable state', () => {
    const groups = groupModelOptions(MODELS);
    expect(groups.map((group) => group.providerLabel)).toEqual([
      'Local OMP',
      'Remote API',
      'Other models',
    ]);
    expect(groups[0]?.models.map((model) => model.id)).toEqual(['omp-1/model-a', 'omp-1/model-b']);
    expect(groups[0]?.models[1]?.stale).toBe(true);
    expect(groups[1]?.models[0]?.status).toBe('unavailable');
  });

  test('searches model id, label and provider label across providers', () => {
    expect(groupModelOptions(MODELS, 'OMP').map((group) => group.providerLabel)).toEqual([
      'Local OMP',
    ]);
    expect(
      groupModelOptions(MODELS, 'model-b').flatMap((group) => group.models.map((m) => m.id)),
    ).toEqual(['omp-1/model-b']);
    expect(groupModelOptions(MODELS, 'remote model a')).toMatchObject([
      { providerLabel: 'Remote API', models: [{ id: 'api/model-a' }] },
    ]);
    expect(matchesModelSearch(MODELS[2]!, 'remote unreachable')).toBe(false);
    expect(normalizeModelSearch('  OMP   local ')).toBe('omp local');
  });

  test('returns no groups for a query with no matches', () => {
    expect(groupModelOptions(MODELS, 'nothing-matches')).toEqual([]);
  });
});
