/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef:
 * packages/app/src/provider-selection/provider-selection.ts (model row search) and
 * packages/app/src/provider-settings/internal/provider-models.tsx (model list ranking).
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import type { ReactNode } from 'react';

export interface AnchoredMenuBadge {
  readonly label: string;
  readonly tone?: 'success' | 'warning' | 'danger';
}

export interface AnchoredMenuOption {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
  readonly group?: string;
  readonly searchText?: string;
  readonly badge?: AnchoredMenuBadge;
  readonly leadingIcon?: ReactNode;
  readonly disabled?: boolean;
}

export type AnchoredMenuOptions = readonly AnchoredMenuOption[];

export function normalizeMenuSearch(query: string): string {
  return query.trim().toLowerCase().replace(/\s+/g, ' ');
}

function optionHaystack(option: AnchoredMenuOption): string {
  return [
    option.label,
    option.description ?? '',
    option.group ?? '',
    option.searchText ?? '',
    option.badge?.label ?? '',
    option.value,
  ]
    .join(' ')
    .toLowerCase();
}

/** Keeps options whose label, description, group, search text or value match every query token. */
export function filterMenuOptions(
  options: AnchoredMenuOptions,
  query: string,
): AnchoredMenuOption[] {
  const normalized = normalizeMenuSearch(query);
  if (normalized.length === 0) return [...options];
  const tokens = normalized.split(' ');
  return options.filter((option) => {
    const haystack = optionHaystack(option);
    return tokens.every((token) => haystack.includes(token));
  });
}
