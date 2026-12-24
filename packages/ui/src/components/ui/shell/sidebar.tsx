// New file (not derived from Paseo): sidebar navigation, search and session history.

import type { ReactNode, Ref } from 'react';
import { ScrollView, View } from 'react-native';
import Check from 'lucide-react-native/icons/check';
import Plus from 'lucide-react-native/icons/plus';

import { useLayout } from '../../../environment';
import { useTheme } from '../../../theme';
import { metrics } from '../../../tokens';
import { Button, PressHighlight, PressRow, SearchField, type SearchInputHandle } from '../controls';
import { Alert, EmptyState, LoadingState, StatusBadge } from '../feedback';
import { Section, Stack, Text } from '../layout';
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

function SessionRow({
  session,
  active,
  onSelectSession,
}: {
  readonly session: ShellSessionSummary;
  readonly active: boolean;
  readonly onSelectSession: (id: string) => void;
}) {
  const colors = useTheme();
  const { controlHeight } = useLayout();
  const busy = session.busy === true;

  return (
    <PressHighlight
      onPress={() => onSelectSession(session.id)}
      accessibilityLabel={busy ? `${session.title}, busy` : session.title}
      accessibilityState={{ selected: active }}
      accessibilityCurrent={active ? 'true' : undefined}
      testID={`session-row-${session.id}`}
      className={[
        'flex-row items-center gap-2 border-b border-border px-3',
        active ? 'bg-accentSoft' : 'bg-transparent',
      ].join(' ')}
      style={{ minHeight: controlHeight }}
    >
      <View className="min-w-0 flex-1">
        <Text variant="body">{session.title}</Text>
      </View>
      {busy ? <StatusBadge label="Busy" tone="warning" /> : null}
      {active ? (
        <View accessible={false} className="items-center justify-center">
          <Check size={metrics.iconSize.sm} color={colors.accent} />
        </View>
      ) : null}
    </PressHighlight>
  );
}

/** Sidebar: new session, local title search, destinations and session history. */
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
  const query = searchValue.trim().toLowerCase();
  const filtered =
    query.length === 0
      ? sessions
      : sessions.filter((session) => session.title.toLowerCase().includes(query));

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
    if (filtered.length === 0) {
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
    return (
      <Stack gap={0}>
        {filtered.map((session) => (
          <SessionRow
            key={session.id}
            session={session}
            active={session.id === activeSessionId}
            onSelectSession={onSelectSession}
          />
        ))}
      </Stack>
    );
  }

  return (
    <View className="flex-1 bg-surface1">
      <ScrollView className="flex-1" keyboardShouldPersistTaps="handled">
        <View className="gap-4 p-4" style={{ flexGrow: 1 }}>
          <Button
            onPress={onNewSession}
            testID="new-session"
            icon={<Plus size={metrics.iconSize.sm} color={colors.onAccent} />}
          >
            New session
          </Button>
          <SearchField
            label="Search sessions"
            value={searchValue}
            onChangeText={onSearchChange}
            placeholder="Search by session title"
            clearLabel="Clear session search"
            testID="session-search"
            inputRef={searchInputRef}
          />
          {destinations.length > 0 ? (
            <Section title="Navigate">
              <Stack gap={0}>
                {destinations.map((destination) => (
                  <PressRow
                    key={destination.id}
                    label={destination.label}
                    selected={destination.selected === true}
                    icon={destination.icon}
                    onPress={destination.onPress}
                    testID={`destination-${destination.id}`}
                  />
                ))}
              </Stack>
            </Section>
          ) : null}
          <Section title="Recent sessions">{renderHistory()}</Section>
        </View>
      </ScrollView>
    </View>
  );
}
