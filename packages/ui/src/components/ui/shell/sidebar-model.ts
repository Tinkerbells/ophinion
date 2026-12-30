/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef,
 * packages/app/src/components/sidebar/sidebar-group-header.tsx,
 * packages/app/src/components/sidebar/sidebar-group-visibility.ts and
 * packages/app/src/components/sidebar/workspaces/internal/projection.ts.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import type { Translate } from '../../../messages';
import type { ShellSessionSummary } from './types';

export const SIDEBAR_RECENT_GROUP_KEY = 'recent';
export const SIDEBAR_RECENT_GROUP_LABEL = 'Recent';

export interface SidebarSessionGroup {
  readonly key: string;
  readonly label: string;
  readonly sessions: readonly ShellSessionSummary[];
}

function goalLabel(session: ShellSessionSummary): string | null {
  const goal = session.goal?.trim();
  return goal ? goal : null;
}

function goalKey(label: string): string {
  return `goal:${label.toLowerCase()}`;
}

export function normalizeSidebarQuery(query: string): string {
  return query.trim().toLowerCase();
}

/** Groups sessions by available goal metadata, falling back to one Recent group. */
export function groupSidebarSessions(
  sessions: readonly ShellSessionSummary[],
  query: string,
): readonly SidebarSessionGroup[] {
  const normalized = normalizeSidebarQuery(query);
  const groups = new Map<string, { key: string; label: string; sessions: ShellSessionSummary[] }>();
  for (const session of sessions) {
    if (normalized.length > 0 && !session.title.toLowerCase().includes(normalized)) continue;
    const label = goalLabel(session);
    const key = label === null ? SIDEBAR_RECENT_GROUP_KEY : goalKey(label);
    let group = groups.get(key);
    if (group === undefined) {
      group = {
        key,
        label: label ?? SIDEBAR_RECENT_GROUP_LABEL,
        sessions: [],
      };
      groups.set(key, group);
    }
    group.sessions.push(session);
  }
  return Array.from(groups.values());
}

export function sessionAccessibilityLabel(session: ShellSessionSummary, t: Translate): string {
  return session.busy === true ? t('sessionBusyAria', { title: session.title }) : session.title;
}

export interface SidebarHistoryState {
  readonly collapsedGroups: ReadonlySet<string>;
  readonly filteredCollapsedGroups: ReadonlySet<string>;
}

export type SidebarHistoryAction =
  | { readonly type: 'toggle-group'; readonly key: string; readonly searching: boolean }
  | { readonly type: 'search-ended' };

const EMPTY_KEYS: ReadonlySet<string> = new Set<string>();

export function createSidebarHistoryState(): SidebarHistoryState {
  return { collapsedGroups: EMPTY_KEYS, filteredCollapsedGroups: EMPTY_KEYS };
}

function toggleKey(keys: ReadonlySet<string>, key: string): ReadonlySet<string> {
  const next = new Set(keys);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

/**
 * Keeps search-time folding separate from stored expansion so clearing search restores
 * the groups the learner had collapsed before filtering.
 */
export function reduceSidebarHistory(
  state: SidebarHistoryState,
  action: SidebarHistoryAction,
): SidebarHistoryState {
  if (action.type === 'search-ended') {
    if (state.filteredCollapsedGroups.size === 0) return state;
    return { ...state, filteredCollapsedGroups: EMPTY_KEYS };
  }
  if (action.searching) {
    return {
      ...state,
      filteredCollapsedGroups: toggleKey(state.filteredCollapsedGroups, action.key),
    };
  }
  return { ...state, collapsedGroups: toggleKey(state.collapsedGroups, action.key) };
}

export function isSidebarGroupExpanded(
  state: SidebarHistoryState,
  key: string,
  searching: boolean,
): boolean {
  return searching ? !state.filteredCollapsedGroups.has(key) : !state.collapsedGroups.has(key);
}
