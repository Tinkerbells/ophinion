/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef,
 * packages/app/src/components/sidebar/sidebar-group-header.tsx,
 * packages/app/src/components/sidebar/sidebar-section-header.tsx,
 * packages/app/src/components/sidebar/sidebar-workspace-row-content.tsx and
 * packages/app/src/components/sidebar/workspaces/internal/sidebar-section.tsx.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from 'react';
import { ScrollView, View } from 'react-native';
import ChevronDown from 'lucide-react-native/icons/chevron-down';
import ChevronRight from 'lucide-react-native/icons/chevron-right';
import Plus from 'lucide-react-native/icons/plus';
import Search from 'lucide-react-native/icons/search';

import { useLayout } from '../../../environment';
import { useTheme } from '../../../theme';
import { metrics } from '../../../tokens';
import {
  Button,
  IconButton,
  PressHighlight,
  SearchField,
  type SearchInputHandle,
} from '../controls';
import { Alert, EmptyState, LoadingState, StatusBadge } from '../feedback';
import { Stack, Text } from '../layout';
import {
  createSidebarHistoryState,
  groupSidebarSessions,
  isSidebarGroupExpanded,
  normalizeSidebarQuery,
  reduceSidebarHistory,
  sessionAccessibilityLabel,
  type SidebarSessionGroup,
} from './sidebar-model';
import type { ShellSessionSummary } from './types';

export interface ShellSidebarDestination {
  readonly id: string;
  readonly label: string;
  readonly selected?: boolean;
  readonly icon?: ReactNode;
  readonly onPress: () => void;
}

export interface ShellSidebarProps {
  sessions: readonly ShellSessionSummary[];
  activeSessionId?: string | null;
  onSelectSession: (id: string) => void;
  onNewSession: () => void;
  searchValue: string;
  onSearchChange: (value: string) => void;
  status?: 'ready' | 'loading' | 'error';
  onRetry?: () => void;
  destinations?: readonly ShellSidebarDestination[];
  searchInputRef?: Ref<SearchInputHandle>;
}

const HISTORY_ERROR_FALLBACK =
  'Session history could not be loaded. Check the local service, then try again.';

const SIDEBAR_ROW_CLASS = 'flex-row items-center gap-2 rounded-lg px-3';
const SIDEBAR_HOVER_CLASS = 'bg-sidebarHover';
const SIDEBAR_SELECTED_CLASS = 'bg-sidebarSelected';

function SessionRow({
  session,
  active,
  onSelectSession,
}: {
  readonly session: ShellSessionSummary;
  readonly active: boolean;
  readonly onSelectSession: (id: string) => void;
}) {
  const { controlHeight } = useLayout();
  const busy = session.busy === true;

  return (
    <PressHighlight
      onPress={() => onSelectSession(session.id)}
      accessibilityLabel={sessionAccessibilityLabel(session)}
      accessibilityState={{ selected: active, busy }}
      accessibilityCurrent={active ? 'true' : undefined}
      testID={`session-row-${session.id}`}
      className={[SIDEBAR_ROW_CLASS, active ? SIDEBAR_SELECTED_CLASS : ''].join(' ').trim()}
      hoverClassName={active ? undefined : SIDEBAR_HOVER_CLASS}
      pressedClassName={active ? undefined : SIDEBAR_SELECTED_CLASS}
      hoverStyle={null}
      highlightStyle={null}
      style={{ minHeight: controlHeight }}
    >
      <View className="min-w-0 flex-1">
        <Text variant="label">{session.title}</Text>
      </View>
      {busy ? <StatusBadge label="Busy" tone="warning" /> : null}
    </PressHighlight>
  );
}

function SessionGroupHeader({
  group,
  expanded,
  onToggle,
}: {
  readonly group: SidebarSessionGroup;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  const colors = useTheme();
  const { smallHeight } = useLayout();

  return (
    <PressHighlight
      onPress={onToggle}
      accessibilityLabel={group.label}
      accessibilityState={{ expanded }}
      testID={`session-group-${group.key}`}
      className={SIDEBAR_ROW_CLASS}
      hoverClassName={SIDEBAR_HOVER_CLASS}
      pressedClassName={SIDEBAR_SELECTED_CLASS}
      hoverStyle={null}
      highlightStyle={null}
      style={{ minHeight: smallHeight }}
    >
      <View className="min-w-0 flex-1">
        <Text variant="label" muted>
          {group.label}
        </Text>
      </View>
      <View accessible={false} className="items-center justify-center">
        {expanded ? (
          <ChevronDown size={metrics.iconSize.sm} color={colors.foregroundMuted} />
        ) : (
          <ChevronRight size={metrics.iconSize.sm} color={colors.foregroundMuted} />
        )}
      </View>
    </PressHighlight>
  );
}

function DestinationRow({ destination }: { readonly destination: ShellSidebarDestination }) {
  const { controlHeight } = useLayout();
  const selected = destination.selected === true;

  return (
    <PressHighlight
      onPress={destination.onPress}
      accessibilityLabel={destination.label}
      accessibilityState={{ selected }}
      accessibilityCurrent={selected ? 'true' : undefined}
      testID={`destination-${destination.id}`}
      className={[SIDEBAR_ROW_CLASS, selected ? SIDEBAR_SELECTED_CLASS : ''].join(' ').trim()}
      hoverClassName={selected ? undefined : SIDEBAR_HOVER_CLASS}
      pressedClassName={selected ? undefined : SIDEBAR_SELECTED_CLASS}
      hoverStyle={null}
      highlightStyle={null}
      style={{ minHeight: controlHeight }}
    >
      {destination.icon ? (
        <View accessible={false} className="items-center justify-center">
          {destination.icon}
        </View>
      ) : null}
      <View className="min-w-0 flex-1">
        <Text variant="label" muted={!selected}>
          {destination.label}
        </Text>
      </View>
    </PressHighlight>
  );
}

/** Sidebar: search and creation, grouped history, then navigation destinations. */
export function ShellSidebar({
  sessions,
  activeSessionId = null,
  onSelectSession,
  onNewSession,
  searchValue,
  onSearchChange,
  status = 'ready',
  onRetry,
  destinations = [],
  searchInputRef,
}: ShellSidebarProps) {
  const colors = useTheme();
  const query = normalizeSidebarQuery(searchValue);
  const searching = query.length > 0;
  const groups = useMemo(
    () => groupSidebarSessions(sessions, searchValue),
    [sessions, searchValue],
  );
  const [historyState, dispatchHistory] = useReducer(
    reduceSidebarHistory,
    undefined,
    createSidebarHistoryState,
  );
  const [searchOpen, setSearchOpen] = useState(false);
  const [focusRequest, setFocusRequest] = useState(0);
  const searchFieldRef = useRef<SearchInputHandle | null>(null);
  const showSearch = searchOpen || searchValue.length > 0;

  const focusSearch = useCallback(() => {
    setSearchOpen(true);
    setFocusRequest((current) => current + 1);
  }, []);
  const searchHandle = useMemo<SearchInputHandle>(() => ({ focus: focusSearch }), [focusSearch]);

  useEffect(() => {
    if (!searchInputRef) return undefined;
    if (typeof searchInputRef === 'function') {
      searchInputRef(searchHandle);
      return () => {
        searchInputRef(null);
      };
    }
    const target = searchInputRef as { current: SearchInputHandle | null };
    target.current = searchHandle;
    return () => {
      target.current = null;
    };
  }, [searchInputRef, searchHandle]);

  useEffect(() => {
    if (focusRequest === 0 || !showSearch) return undefined;
    const frame = requestAnimationFrame(() => {
      searchFieldRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [focusRequest, showSearch]);

  useEffect(() => {
    if (searching) return;
    dispatchHistory({ type: 'search-ended' });
  }, [searching]);

  function renderGroup(group: SidebarSessionGroup) {
    const expanded = isSidebarGroupExpanded(historyState, group.key, searching);
    return (
      <View key={group.key} className="gap-1">
        <SessionGroupHeader
          group={group}
          expanded={expanded}
          onToggle={() => dispatchHistory({ type: 'toggle-group', key: group.key, searching })}
        />
        {expanded ? (
          <Stack gap={1}>
            {group.sessions.map((session) => (
              <SessionRow
                key={session.id}
                session={session}
                active={session.id === activeSessionId}
                onSelectSession={onSelectSession}
              />
            ))}
          </Stack>
        ) : null}
      </View>
    );
  }

  function renderHistory() {
    if (status === 'loading') return <LoadingState label="Loading sessions" />;
    if (status === 'error') {
      return (
        <Stack gap={3}>
          <Alert title="Session history unavailable" message={HISTORY_ERROR_FALLBACK} />
          {onRetry ? (
            <View className="items-start">
              <Button variant="outline" size="sm" onPress={onRetry}>
                Try again
              </Button>
            </View>
          ) : null}
        </Stack>
      );
    }
    if (sessions.length === 0) {
      return (
        <EmptyState
          title="No sessions yet"
          message="Choose New session to start a learning conversation."
        />
      );
    }
    if (groups.length === 0) {
      return (
        <Stack gap={3}>
          <EmptyState
            title="No matching sessions"
            message="Try another title or clear the search to see every session."
          />
          <View className="items-start">
            <Button variant="outline" size="sm" onPress={() => onSearchChange('')}>
              Clear search
            </Button>
          </View>
        </Stack>
      );
    }
    return <Stack gap={3}>{groups.map(renderGroup)}</Stack>;
  }

  return (
    <View className="flex-1 bg-sidebar">
      <View className="gap-3 p-3">
        <View className="flex-row items-center gap-2">
          <Button
            variant="quiet"
            size="sm"
            onPress={onNewSession}
            testID="new-session"
            icon={<Plus size={metrics.iconSize.sm} color={colors.foregroundMuted} />}
          >
            New session
          </Button>
          <IconButton
            label="Search sessions"
            size="sm"
            onPress={focusSearch}
            icon={<Search size={metrics.iconSize.sm} color={colors.foregroundMuted} />}
          />
        </View>
        {showSearch ? (
          <SearchField
            label="Search sessions"
            value={searchValue}
            onChangeText={onSearchChange}
            placeholder="Search by session title"
            clearLabel="Clear session search"
            testID="session-search"
            inputRef={searchFieldRef}
          />
        ) : null}
      </View>
      <ScrollView className="flex-1" keyboardShouldPersistTaps="handled">
        <View className="gap-4 px-3 pb-3">{renderHistory()}</View>
      </ScrollView>
      {destinations.length > 0 ? (
        <View className="gap-1 px-3 pb-3 pt-2">
          {destinations.map((destination) => (
            <DestinationRow key={destination.id} destination={destination} />
          ))}
        </View>
      ) : null}
    </View>
  );
}
