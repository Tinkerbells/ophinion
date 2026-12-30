import { describe, expect, it } from 'vitest';
import {
  SIDEBAR_RECENT_GROUP_KEY,
  SIDEBAR_RECENT_GROUP_LABEL,
  createSidebarHistoryState,
  groupSidebarSessions,
  isSidebarGroupExpanded,
  normalizeSidebarQuery,
  reduceSidebarHistory,
  sessionAccessibilityLabel,
} from './sidebar-model';
import { englishTranslate } from '../../../messages';
import type { ShellSessionSummary } from './types';

const SESSIONS: readonly ShellSessionSummary[] = [
  { id: 'alpha', title: 'Alpha foundations' },
  { id: 'beta', title: 'Beta interview', goal: '  Interview prep  ' },
  { id: 'gamma', title: 'Gamma review', goal: 'Interview prep' },
  { id: 'delta', title: 'Delta notes', goal: '   ' },
];

describe('sidebar session grouping', () => {
  it('groups by goal metadata and puts sessions without a goal in Recent', () => {
    const groups = groupSidebarSessions(SESSIONS, '');
    expect(groups).toEqual([
      {
        key: SIDEBAR_RECENT_GROUP_KEY,
        label: SIDEBAR_RECENT_GROUP_LABEL,
        sessions: [SESSIONS[0], SESSIONS[3]],
      },
      {
        key: 'goal:interview prep',
        label: 'Interview prep',
        sessions: [SESSIONS[1], SESSIONS[2]],
      },
    ]);
  });

  it('filters titles case-insensitively across groups and drops empty groups', () => {
    const groups = groupSidebarSessions(SESSIONS, '  DELTA ');
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      key: SIDEBAR_RECENT_GROUP_KEY,
      label: SIDEBAR_RECENT_GROUP_LABEL,
    });
    expect(groups[0]?.sessions.map((session) => session.id)).toEqual(['delta']);
    expect(groupSidebarSessions(SESSIONS, 'missing')).toEqual([]);
    expect(normalizeSidebarQuery('  MiXeD ')).toBe('mixed');
  });

  it('announces busy independently from the row title', () => {
    expect(sessionAccessibilityLabel({ id: 'idle', title: 'Idle' }, englishTranslate)).toBe('Idle');
    expect(
      sessionAccessibilityLabel({ id: 'busy', title: 'Busy', busy: true }, englishTranslate),
    ).toBe('Busy, busy');
  });
});

describe('sidebar history expansion', () => {
  it('shows matches in collapsed groups without mutating stored expansion', () => {
    let state = createSidebarHistoryState();
    state = reduceSidebarHistory(state, {
      type: 'toggle-group',
      key: SIDEBAR_RECENT_GROUP_KEY,
      searching: false,
    });
    expect(isSidebarGroupExpanded(state, SIDEBAR_RECENT_GROUP_KEY, false)).toBe(false);

    const matches = groupSidebarSessions(SESSIONS, 'delta');
    expect(matches[0]?.sessions.map((session) => session.id)).toEqual(['delta']);
    expect(isSidebarGroupExpanded(state, SIDEBAR_RECENT_GROUP_KEY, true)).toBe(true);

    state = reduceSidebarHistory(state, {
      type: 'toggle-group',
      key: SIDEBAR_RECENT_GROUP_KEY,
      searching: true,
    });
    expect(isSidebarGroupExpanded(state, SIDEBAR_RECENT_GROUP_KEY, true)).toBe(false);
    expect(isSidebarGroupExpanded(state, SIDEBAR_RECENT_GROUP_KEY, false)).toBe(false);
  });

  it('restores stored expansion when search ends', () => {
    let state = createSidebarHistoryState();
    state = reduceSidebarHistory(state, {
      type: 'toggle-group',
      key: SIDEBAR_RECENT_GROUP_KEY,
      searching: false,
    });
    state = reduceSidebarHistory(state, {
      type: 'toggle-group',
      key: SIDEBAR_RECENT_GROUP_KEY,
      searching: true,
    });
    state = reduceSidebarHistory(state, { type: 'search-ended' });
    expect(isSidebarGroupExpanded(state, SIDEBAR_RECENT_GROUP_KEY, true)).toBe(true);
    expect(isSidebarGroupExpanded(state, SIDEBAR_RECENT_GROUP_KEY, false)).toBe(false);
    expect(reduceSidebarHistory(state, { type: 'search-ended' })).toBe(state);
  });
});
