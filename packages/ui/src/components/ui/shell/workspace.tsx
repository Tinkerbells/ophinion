/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Upstream files:
 * - packages/app/src/components/headers/compact-header.tsx (compact title bar layout)
 * - packages/app/src/components/headers/sidebar-menu-toggle.tsx (asymmetric compact menu icon)
 * - packages/app/src/components/headers/screen-title.tsx (interface title typography)
 * - packages/app/src/components/message.tsx (learner bubble and unframed explanation)
 * - packages/app/src/components/user-message/index.tsx (author attribution above the bubble)
 * - packages/app/src/agent-stream/view.tsx (transcript viewport and centered content column)
 * - packages/app/src/agent-stream/reading-anchor.ts (reading anchor through reflow)
 * - packages/app/src/agent-stream/near-bottom.ts (follow-bottom proximity)
 * Modifications: Ophinion semantic tokens, NativeWind 4 classes, a single centered conversation
 * column shared with the composer, read-only attachment filename chips in the transcript, and
 * shell slot controls; no attachment removal, rewind, tabs, timeline virtualization, tool rows or
 * floating header.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  ActivityIndicator,
  ScrollView,
  Text as NativeText,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import PanelLeft from 'lucide-react-native/icons/panel-left';

import { useLayout } from '../../../environment';
import { useReducedMotion } from '../../../motion';
import { useTheme } from '../../../theme';
import { metrics, shellMetrics, spacing, typography } from '../../../tokens';
import { IconButton } from '../controls/button';
import { EmptyState } from '../feedback';
import { Text } from '../layout';
import { Composer } from './composer';
import type { ComposerAttachment } from './composer-attachments';
import type { ComposerRetryTarget } from './composer';
import { CONVERSATION_MAX_WIDTH, resolveConversationColumnWidth } from './layout';
import { MessageActions } from './message-actions';
import { useShellConversationWidth, useShellOpeners } from './shell-frame';
import {
  createReadingAnchor,
  distanceFromBottom,
  FOLLOW_BOTTOM_THRESHOLD,
  isNearBottom,
  type ReadingAnchor,
  type TranscriptRow,
} from './transcript-anchor';
import type { ShellMessage, ShellMessageRole } from './types';

const ROLE_LABELS: Record<ShellMessageRole, string> = {
  learner: 'You',
  assistant: 'Assistant',
  system: 'System',
};

const WORKING_LABEL = 'Assistant is replying';

const DEFAULT_EMPTY_TITLE = 'Start a learning session';
const DEFAULT_EMPTY_MESSAGE = 'Ask a question or explain what you want to learn.';

const TRANSCRIPT_CONTENT_STYLE = {
  flexGrow: 1,
  alignItems: 'center' as const,
  paddingVertical: spacing[6],
};

const COMPACT_HEADER_HEIGHT = 56;
const COMPACT_MENU_LINE_WIDTH = 16;
const COMPACT_MENU_LINE_SHORT_WIDTH = 8;
const COMPACT_MENU_LINE_HEIGHT = 1.5;

function CompactMenuIcon({ color }: { readonly color: string }) {
  const lineStyle = {
    width: COMPACT_MENU_LINE_WIDTH,
    height: COMPACT_MENU_LINE_HEIGHT,
    borderRadius: 1,
    backgroundColor: color,
  };
  return (
    <View
      className="items-start justify-between"
      pointerEvents="none"
      style={{ width: COMPACT_MENU_LINE_WIDTH, height: 12 }}
    >
      <View style={lineStyle} />
      <View style={lineStyle} />
      <View style={[lineStyle, { width: COMPACT_MENU_LINE_SHORT_WIDTH }]} />
    </View>
  );
}

export interface ShellTopBarProps {
  title: string;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  actions?: ReactNode;
}

export function ShellTopBar({ title, sidebarOpen, onToggleSidebar, actions }: ShellTopBarProps) {
  const colors = useTheme();
  const openers = useShellOpeners();
  const { compact, controlHeight } = useLayout();
  const { fontScale } = useWindowDimensions();
  const compactHeight = COMPACT_HEADER_HEIGHT + Math.ceil(28 * Math.max(0, fontScale - 1));
  const wideMinHeight = Math.max(shellMetrics.topBarHeight, controlHeight);

  return (
    <View
      className={compact ? 'px-3' : 'border-b border-border bg-surface0 px-3'}
      style={compact ? { paddingTop: spacing[2] } : undefined}
    >
      <View
        className="flex-row items-center gap-2"
        style={{ minHeight: compact ? compactHeight : wideMinHeight }}
      >
        <View className="flex-row items-center">
          <IconButton
            ref={openers?.sidebar}
            label={sidebarOpen ? 'Hide sidebar' : 'Show sidebar'}
            onPress={onToggleSidebar}
            icon={
              compact ? (
                <CompactMenuIcon color={colors.foregroundMuted} />
              ) : (
                <PanelLeft size={metrics.iconSize.md} color={colors.foregroundMuted} />
              )
            }
          />
        </View>
        <View role="heading" className="min-w-0 flex-1 items-stretch">
          <NativeText
            numberOfLines={1}
            style={{
              fontSize: compact ? typography.fontSize.body : typography.fontSize.title,
              fontWeight: typography.fontWeight.medium,
              color: colors.foreground,
              textAlign: 'left',
            }}
          >
            {title}
          </NativeText>
        </View>
        {actions ? (
          <View className="min-w-0 shrink flex-row items-center gap-2">{actions}</View>
        ) : null}
      </View>
    </View>
  );
}

interface TranscriptMessageProps {
  readonly message: ShellMessage;
  readonly pending?: boolean;
  readonly onForkMessage?: (messageId: string) => void;
  readonly onRowLayout?: (id: string, event: LayoutChangeEvent) => void;
}

interface MessageAttachmentsProps {
  readonly attachments: readonly ComposerAttachment[];
}

function MessageAttachments({ attachments }: MessageAttachmentsProps) {
  if (attachments.length === 0) return null;
  return (
    <View className="flex-row flex-wrap gap-2">
      {attachments.map((attachment) => (
        <View
          key={attachment.id}
          className="max-w-full flex-row items-center rounded-md border border-border bg-surface2 px-2 py-1"
        >
          <Text variant="caption" muted>
            {attachment.name}
          </Text>
        </View>
      ))}
    </View>
  );
}

function TranscriptMessage({
  message,
  pending = false,
  onForkMessage,
  onRowLayout,
}: TranscriptMessageProps) {
  const learner = message.role === 'learner';
  const label = ROLE_LABELS[message.role];
  const attachments = message.attachments ?? [];
  const attachmentNames = attachments.map((attachment) => attachment.name).join(', ');
  const accessibilityLabel =
    attachments.length === 0
      ? `${label}: ${message.text}`
      : `${label}: ${message.text}. Attachments: ${attachmentNames}`;

  return (
    <View
      role="article"
      accessibilityLabel={accessibilityLabel}
      className={learner ? 'max-w-full items-end gap-1' : 'max-w-full items-start gap-1'}
      onLayout={onRowLayout ? (event) => onRowLayout(message.id, event) : undefined}
    >
      {learner ? (
        <View className="max-w-full break-words rounded-xl bg-messageUser p-4">
          <View className="gap-2">
            <MessageAttachments attachments={attachments} />
            <Text variant="body">{message.text}</Text>
          </View>
        </View>
      ) : (
        <View className="max-w-full items-start gap-2">
          <MessageAttachments attachments={attachments} />
          <Text variant="body" measure>
            {message.text}
          </Text>
        </View>
      )}
      {pending ? null : <MessageActions message={message} onForkMessage={onForkMessage} />}
    </View>
  );
}

function WorkingIndicator() {
  const colors = useTheme();
  const reduced = useReducedMotion();
  return (
    <View
      accessible
      role="status"
      aria-label={WORKING_LABEL}
      aria-busy
      aria-live="polite"
      className="max-w-full flex-row items-center gap-2"
    >
      <View accessible={false} aria-hidden className="h-5 w-5 items-center justify-center">
        {reduced ? (
          <View className="h-2 w-2 rounded-full bg-foregroundMuted" />
        ) : (
          <ActivityIndicator size="small" color={colors.foregroundMuted} />
        )}
      </View>
      <Text variant="caption" muted>
        {WORKING_LABEL}
      </Text>
    </View>
  );
}

export interface SessionWorkspaceProps {
  title: string;
  messages: readonly ShellMessage[];
  /** Learner turn shown while its reply is still being generated. */
  pendingMessage?: ShellMessage | null;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  actions?: ReactNode;
  modelSelector?: ReactNode;
  draft: string;
  onDraftChange: (value: string) => void;
  onSend: () => void;
  onStop: () => void;
  onRetrySend?: () => void;
  retryTarget?: ComposerRetryTarget;
  retryDisabledReason?: string | null;
  onForkMessage?: (messageId: string) => void;
  attachments?: readonly ComposerAttachment[];
  onAttachmentsChange?: (items: readonly ComposerAttachment[]) => void;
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
  pendingMessage = null,
  sidebarOpen,
  onToggleSidebar,
  actions,
  modelSelector,
  draft,
  onDraftChange,
  onSend,
  onStop,
  onRetrySend,
  retryTarget,
  retryDisabledReason,
  onForkMessage,
  attachments,
  onAttachmentsChange,
  busy,
  canSend,
  disabledReason,
  onConfigure,
  failureMessage,
  emptyTitle = DEFAULT_EMPTY_TITLE,
  emptyMessage = DEFAULT_EMPTY_MESSAGE,
}: SessionWorkspaceProps) {
  const layout = useLayout();
  const shellColumnWidth = useShellConversationWidth();
  const columnWidth = shellColumnWidth ?? resolveConversationColumnWidth(layout.width);
  const columnStyle =
    columnWidth > 0
      ? { width: columnWidth, maxWidth: '100%' as const }
      : { width: '100%' as const, maxWidth: CONVERSATION_MAX_WIDTH };
  const transcriptRef = useRef<ScrollView>(null);
  const [anchor] = useState<ReadingAnchor>(createReadingAnchor);
  const rowsRef = useRef(new Map<string, { readonly y: number; readonly height: number }>());
  const rowsCacheRef = useRef<readonly TranscriptRow[]>([]);
  const columnTopRef = useRef(0);
  const scrollTopRef = useRef(0);
  const contentHeightRef = useRef(0);
  const viewportHeightRef = useRef(0);
  const followingRef = useRef(true);
  const suppressScrollRef = useRef(false);
  const suppressFrameRef = useRef<number | null>(null);
  const reconcileFrameRef = useRef<number | null>(null);
  const previousMessagesRef = useRef(messages);
  const empty = messages.length === 0 && pendingMessage === null && !busy;

  function refreshRows(): readonly TranscriptRow[] {
    const columnTop = columnTopRef.current;
    rowsCacheRef.current = Array.from(rowsRef.current, ([id, row]) => ({
      id,
      top: columnTop + row.y,
      height: row.height,
    })).sort((left, right) => left.top - right.top);
    return rowsCacheRef.current;
  }

  function releaseSuppression() {
    if (suppressFrameRef.current !== null) cancelAnimationFrame(suppressFrameRef.current);
    suppressFrameRef.current = requestAnimationFrame(() => {
      suppressFrameRef.current = null;
      suppressScrollRef.current = false;
    });
  }

  function applyScroll(y: number) {
    const next = Math.max(0, y);
    suppressScrollRef.current = true;
    scrollTopRef.current = next;
    transcriptRef.current?.scrollTo({ y: next, animated: false });
    releaseSuppression();
  }

  function applyScrollToEnd() {
    suppressScrollRef.current = true;
    scrollTopRef.current = Math.max(0, contentHeightRef.current - viewportHeightRef.current);
    transcriptRef.current?.scrollToEnd({ animated: false });
    releaseSuppression();
  }

  function reconcile() {
    reconcileFrameRef.current = null;
    if (followingRef.current) {
      applyScrollToEnd();
      return;
    }
    const corrected = anchor.reconcile(rowsCacheRef.current, scrollTopRef.current);
    if (Math.abs(corrected - scrollTopRef.current) > 0.5) {
      applyScroll(corrected);
      return;
    }
    scrollTopRef.current = corrected;
  }

  function scheduleReconcile() {
    if (reconcileFrameRef.current !== null) return;
    reconcileFrameRef.current = requestAnimationFrame(reconcile);
  }

  function handleRowLayout(id: string, event: LayoutChangeEvent) {
    const { y, height } = event.nativeEvent.layout;
    const previous = rowsRef.current.get(id);
    if (previous !== undefined && previous.y === y && previous.height === height) return;
    rowsRef.current.set(id, { y, height });
    refreshRows();
    scheduleReconcile();
  }

  function handleColumnLayout(event: LayoutChangeEvent) {
    const { y } = event.nativeEvent.layout;
    if (columnTopRef.current === y) return;
    columnTopRef.current = y;
    refreshRows();
    scheduleReconcile();
  }

  function handleScroll(event: NativeSyntheticEvent<NativeScrollEvent>) {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    contentHeightRef.current = contentSize.height;
    viewportHeightRef.current = layoutMeasurement.height;
    const offset = contentOffset.y;
    // Ignore only our own scroll. A reader can move away before the next animation frame.
    if (suppressScrollRef.current && Math.abs(offset - scrollTopRef.current) <= 0.5) return;
    scrollTopRef.current = offset;
    const distance = distanceFromBottom({
      contentHeight: contentSize.height,
      viewportHeight: layoutMeasurement.height,
      scrollTop: offset,
    });
    const near = isNearBottom(distance, FOLLOW_BOTTOM_THRESHOLD);
    followingRef.current = near;
    if (near) anchor.reset();
    else anchor.scroll(rowsCacheRef.current, offset);
  }

  function handleContentSizeChange(_width: number, height: number) {
    contentHeightRef.current = height;
    if (followingRef.current) applyScrollToEnd();
    else scheduleReconcile();
  }

  useEffect(() => {
    if (previousMessagesRef.current === messages) return;
    previousMessagesRef.current = messages;
    const ids = new Set(messages.map((message) => message.id));
    let pruned = false;
    for (const id of rowsRef.current.keys()) {
      if (!ids.has(id)) {
        rowsRef.current.delete(id);
        pruned = true;
      }
    }
    if (pruned) refreshRows();
    scheduleReconcile();
  }, [messages]);

  useEffect(
    () => () => {
      if (reconcileFrameRef.current !== null) {
        cancelAnimationFrame(reconcileFrameRef.current);
      }
      if (suppressFrameRef.current !== null) {
        cancelAnimationFrame(suppressFrameRef.current);
      }
    },
    [],
  );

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
        onLayout={(event) => {
          viewportHeightRef.current = event.nativeEvent.layout.height;
        }}
        onScroll={handleScroll}
        onContentSizeChange={handleContentSizeChange}
      >
        <View
          className={['min-w-0 gap-4', empty ? 'flex-1 justify-center' : ''].join(' ').trim()}
          style={columnStyle}
          onLayout={handleColumnLayout}
        >
          {empty ? (
            <EmptyState title={emptyTitle} message={emptyMessage} />
          ) : (
            <>
              {messages.map((message) => (
                <TranscriptMessage
                  key={message.id}
                  message={message}
                  onForkMessage={onForkMessage}
                  onRowLayout={handleRowLayout}
                />
              ))}
              {pendingMessage === null ? null : (
                <TranscriptMessage key={pendingMessage.id} message={pendingMessage} pending />
              )}
              {busy ? <WorkingIndicator /> : null}
            </>
          )}
        </View>
      </ScrollView>
      {/* Outer ShellFrame owns safe-area and keyboard insets; do not duplicate them here. */}
      <View className="w-full items-center pb-3">
        <View className="w-full" style={columnStyle}>
          <Composer
            draft={draft}
            onDraftChange={onDraftChange}
            onSend={onSend}
            onStop={onStop}
            onRetrySend={onRetrySend}
            retryTarget={retryTarget}
            retryDisabledReason={retryDisabledReason}
            busy={busy}
            canSend={canSend}
            disabledReason={disabledReason}
            onConfigure={onConfigure}
            modelSelector={modelSelector}
            attachments={attachments}
            onAttachmentsChange={onAttachmentsChange}
            autoFocus={empty}
            failureMessage={failureMessage}
          />
        </View>
      </View>
    </View>
  );
}
