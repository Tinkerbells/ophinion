// New file (not derived from Paseo): session workspace and shared shell top bar.

import { useEffect, useRef, type ReactNode } from 'react';
import { ScrollView, View, type NativeScrollEvent, type NativeSyntheticEvent } from 'react-native';
import PanelLeft from 'lucide-react-native/icons/panel-left';

import { useTheme } from '../../../theme';
import { metrics, shellMetrics, spacing, typography } from '../../../tokens';
import { IconButton } from '../controls/button';
import { EmptyState } from '../feedback';
import { Text } from '../layout';
import { Composer } from './composer';
import { useShellOpeners } from './shell-frame';
import type { ShellMessage, ShellMessageRole } from './types';

const ROLE_LABELS: Record<ShellMessageRole, string> = {
  learner: 'You',
  assistant: 'Assistant',
  system: 'System',
};

const DEFAULT_EMPTY_TITLE = 'Start a learning session';
const DEFAULT_EMPTY_MESSAGE = 'Ask a question or explain what you want to learn.';
const READING_MEASURE_WIDTH = Math.round(typography.fontSize.body * typography.measure * 0.55);
const FOLLOW_THRESHOLD = spacing[6];

const TRANSCRIPT_CONTENT_STYLE = { flexGrow: 1 };
const TRANSCRIPT_COLUMN_STYLE = {
  flexGrow: 1,
  width: '100%' as const,
  maxWidth: READING_MEASURE_WIDTH,
  alignSelf: 'center' as const,
  gap: spacing[4],
  paddingHorizontal: spacing[4],
  paddingVertical: spacing[6],
};
const EMPTY_GUIDANCE_STYLE = { flex: 1, justifyContent: 'center' as const };
const TOP_BAR_STYLE = {
  minHeight: shellMetrics.topBarHeight,
};

export interface ShellTopBarProps {
  title: string;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  actions?: ReactNode;
}

export function ShellTopBar({ title, sidebarOpen, onToggleSidebar, actions }: ShellTopBarProps) {
  const colors = useTheme();
  const openers = useShellOpeners();

  return (
    <View
      className="flex-row items-center gap-2 border-b border-border bg-surface0 px-3"
      style={TOP_BAR_STYLE}
    >
      <IconButton
        ref={openers?.sidebar}
        label={sidebarOpen ? 'Hide sidebar' : 'Show sidebar'}
        onPress={onToggleSidebar}
        icon={<PanelLeft size={metrics.iconSize.md} color={colors.foregroundMuted} />}
      />
      <View className="min-w-0 flex-1 overflow-hidden">
        <Text variant="title">{title}</Text>
      </View>
      {actions ? <View className="flex-row items-center gap-2">{actions}</View> : null}
    </View>
  );
}

export interface SessionWorkspaceProps {
  title: string;
  messages: readonly ShellMessage[];
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  actions?: ReactNode;
  modelSelector?: ReactNode;
  draft: string;
  onDraftChange: (value: string) => void;
  onSend: () => void;
  onStop: () => void;
  onRetrySend?: () => void;
  busy: boolean;
  canSend: boolean;
  disabledReason?: string | null;
  onConfigure?: () => void;
  failureMessage?: string | null;
  emptyTitle?: string;
  emptyMessage?: string;
}

export function SessionWorkspace({
  title,
  messages,
  sidebarOpen,
  onToggleSidebar,
  actions,
  modelSelector,
  draft,
  onDraftChange,
  onSend,
  onStop,
  onRetrySend,
  busy,
  canSend,
  disabledReason,
  onConfigure,
  failureMessage,
  emptyTitle = DEFAULT_EMPTY_TITLE,
  emptyMessage = DEFAULT_EMPTY_MESSAGE,
}: SessionWorkspaceProps) {
  const transcriptRef = useRef<ScrollView>(null);
  const followingRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const suppressScrollRef = useRef(false);
  const previousMessagesRef = useRef(messages);
  const empty = messages.length === 0;

  if (previousMessagesRef.current !== messages) {
    previousMessagesRef.current = messages;
    suppressScrollRef.current = true;
  }

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      if (followingRef.current) transcriptRef.current?.scrollToEnd({ animated: false });
      suppressScrollRef.current = false;
    });
    return () => cancelAnimationFrame(frame);
  }, [messages]);

  function handleScroll(event: NativeSyntheticEvent<NativeScrollEvent>) {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    const offset = contentOffset.y;
    const distance = contentSize.height - layoutMeasurement.height - offset;
    if (distance <= FOLLOW_THRESHOLD) {
      lastScrollTopRef.current = offset;
      followingRef.current = true;
      return;
    }
    if (suppressScrollRef.current) return;
    const previous = lastScrollTopRef.current;
    lastScrollTopRef.current = offset;
    if (offset < previous - 1) followingRef.current = false;
  }

  function handleContentSizeChange() {
    if (followingRef.current) {
      transcriptRef.current?.scrollToEnd({ animated: false });
    }
  }

  return (
    <View className="flex-1 bg-surface0">
      <ShellTopBar
        title={title}
        sidebarOpen={sidebarOpen}
        onToggleSidebar={onToggleSidebar}
        actions={actions}
      />
      <ScrollView
        ref={transcriptRef}
        className="flex-1"
        contentContainerStyle={TRANSCRIPT_CONTENT_STYLE}
        keyboardShouldPersistTaps="handled"
        scrollEventThrottle={16}
        onScroll={handleScroll}
        onContentSizeChange={handleContentSizeChange}
      >
        <View style={TRANSCRIPT_COLUMN_STYLE}>
          {empty ? (
            <View style={EMPTY_GUIDANCE_STYLE}>
              <EmptyState title={emptyTitle} message={emptyMessage} />
            </View>
          ) : (
            messages.map((message) => (
              <View
                key={message.id}
                accessible
                accessibilityRole="text"
                accessibilityLabel={`${ROLE_LABELS[message.role]}: ${message.text}`}
                className="gap-1"
              >
                <Text variant="label" muted>
                  {ROLE_LABELS[message.role]}
                </Text>
                <Text variant="body" measure>
                  {message.text}
                </Text>
              </View>
            ))
          )}
        </View>
      </ScrollView>
      {/* Outer ShellFrame owns safe-area and keyboard insets; do not duplicate them here. */}
      <Composer
        draft={draft}
        onDraftChange={onDraftChange}
        onSend={onSend}
        onStop={onStop}
        onRetrySend={onRetrySend}
        busy={busy}
        canSend={canSend}
        disabledReason={disabledReason}
        onConfigure={onConfigure}
        modelSelector={modelSelector}
        autoFocus={empty}
        failureMessage={failureMessage}
      />
    </View>
  );
}
