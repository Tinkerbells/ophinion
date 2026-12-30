/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef:
 * packages/app/src/provider-selection/model-catalog.ts and provider-selection.ts
 * (provider grouping and model row search). Licensed under the Apache License, Version 2.0;
 * see THIRD_PARTY_NOTICES.md.
 */

import type { ModelOption } from './types';

export interface ModelProviderGroup {
  readonly providerLabel: string;
  readonly models: readonly ModelOption[];
}

export function normalizeModelSearch(query: string): string {
  return query.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function matchesModelSearch(
  model: Pick<ModelOption, 'id' | 'label' | 'providerLabel'>,
  query: string,
): boolean {
  const normalized = normalizeModelSearch(query);
  if (normalized.length === 0) return true;
  const haystack = [model.label, model.id, model.providerLabel ?? ''].join(' ').toLowerCase();
  return normalized.split(' ').every((token) => haystack.includes(token));
}

/** Groups models by provider label, preserving catalog order and dropping nonmatching rows. */
export function groupModelOptions(
  models: readonly ModelOption[],
  query = '',
  otherLabel = 'Other models',
): readonly ModelProviderGroup[] {
  const groups: Array<{ providerLabel: string; models: ModelOption[] }> = [];
  for (const model of models) {
    if (!matchesModelSearch(model, query)) continue;
    const providerLabel =
      model.providerLabel?.trim() && model.providerLabel.trim().length > 0
        ? model.providerLabel.trim()
        : otherLabel;
    const existing = groups.find((group) => group.providerLabel === providerLabel);
    if (existing) existing.models.push(model);
    else groups.push({ providerLabel, models: [model] });
  }
  return groups;
}
