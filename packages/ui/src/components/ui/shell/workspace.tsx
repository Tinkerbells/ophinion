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

import { InterfaceText as NativeText } from '../../../theme/fonts';
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  ActivityIndicator,
  ScrollView,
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
import { Button, IconButton } from '../controls/button';
import { Alert, EmptyState, StatusBadge } from '../feedback';
import { Inline, Stack, Text } from '../layout';
import { MarkdownRenderer } from '../markdown';
import { AssistantSelectionCopySurface } from '../markdown/selection-copy/surface';
import { Composer } from './composer';
import type { ComposerAttachment } from './composer-attachments';
import type { ComposerRetryTarget } from './composer';
import { CONVERSATION_MAX_WIDTH, resolveConversationColumnWidth } from './layout';
import { MessageActions } from './message-actions';
import { ReasoningBlock } from './reasoning-block';
import { useRevealedText } from './use-revealed-text';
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
  readonly reasoningExpanded?: boolean;
  readonly onToggleReasoning?: (messageId: string, expanded: boolean) => void;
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

function transcriptAccessibilityLabel(message: ShellMessage): string {
  const label = ROLE_LABELS[message.role];
  const textLabel = message.text.length > 0 ? `${label}: ${message.text}` : label;
  const attachments = message.attachments ?? [];
  if (attachments.length === 0) return textLabel;
  const names = attachments.map((attachment) => attachment.name).join(', ');
  return `${textLabel}. Attachments: ${names}`;
}

interface MessageBodyProps {
  readonly message: ShellMessage;
  readonly text: string;
  readonly streaming: boolean;
  readonly reasoningExpanded: boolean;
  readonly onToggleReasoning?: (messageId: string, expanded: boolean) => void;
}

function MessageBody({
  message,
  text,
  streaming,
  reasoningExpanded,
  onToggleReasoning,
}: MessageBodyProps) {
  const attachments = message.attachments ?? [];
  if (message.role === 'learner') {
    return (
      <View className="max-w-full break-words rounded-xl bg-messageUser p-4">
        <View className="gap-2">
          <MessageAttachments attachments={attachments} />
          <MarkdownRenderer text={text} streaming={streaming} />
        </View>
      </View>
    );
  }
  const reasoning = message.reasoning ?? '';
  // ShellModel sets reasoningActive only while reasoning streams before answer text. The label
  // transitions once from Thinking to Reasoning and never flaps on interleaved reasoning.
  const reasoningStreaming = message.reasoningActive === true;
  return (
    <View className="max-w-full items-start gap-2">
      <MessageAttachments attachments={attachments} />
      {reasoning.length > 0 ? (
        <ReasoningBlock
          messageId={message.id}
          reasoning={reasoning}
          streaming={reasoningStreaming}
          expanded={reasoningExpanded}
          onToggle={(messageId) => onToggleReasoning?.(messageId, reasoningExpanded)}
        />
      ) : null}
      {text.length > 0 ? (
        <View className="max-w-full" testID={`message-answer-${message.id}`}>
          <MarkdownRenderer text={text} streaming={streaming} />
        </View>
      ) : null}
    </View>
  );
}

interface MessageFooterProps {
  readonly message: ShellMessage;
  readonly settled: boolean;
  readonly onForkMessage?: (messageId: string) => void;
}

function MessageFooter({ message, settled, onForkMessage }: MessageFooterProps) {
  if (!settled) return null;
  const showActions =
    message.text.trim().length > 0 || (message.role === 'assistant' && onForkMessage !== undefined);
  if (message.status !== 'stopped' && !showActions) return null;
  return (
    <Inline gap={2}>
      {message.status === 'stopped' ? <StatusBadge label="Stopped" /> : null}
      {showActions ? <MessageActions message={message} onForkMessage={onForkMessage} /> : null}
    </Inline>
  );
}

const TranscriptMessage = memo(function TranscriptMessage({
  message,
  pending = false,
  reasoningExpanded = false,
  onToggleReasoning,
  onForkMessage,
  onRowLayout,
}: TranscriptMessageProps) {
  const learner = message.role === 'learner';
  const streaming = message.status === 'streaming';
  const revealedText = useRevealedText(message.text, streaming ? 'streaming' : 'complete');

  return (
    <View
      role="article"
      nativeID={`transcript-row-${message.id}`}
      accessibilityLabel={transcriptAccessibilityLabel(message)}
      className={learner ? 'max-w-full items-end gap-1' : 'max-w-full items-start gap-1'}
      onLayout={onRowLayout ? (event) => onRowLayout(message.id, event) : undefined}
    >
      <MessageBody
        message={message}
        text={revealedText}
        streaming={streaming}
        reasoningExpanded={reasoningExpanded}
        onToggleReasoning={onToggleReasoning}
      />
      <MessageFooter
        message={message}
        settled={!pending && !streaming}
        onForkMessage={onForkMessage}
      />
    </View>
  );
});

function MessageHistoryHeader({
  atStart,
  loading,
  error,
  onLoad,
}: {
  readonly atStart: boolean;
  readonly loading: boolean;
  readonly error: string | null | undefined;
  readonly onLoad: () => void;
}) {
  if (atStart) {
    return (
      <Text variant="caption" muted>
        Start of conversation
      </Text>
    );
  }
  return (
    <Stack gap={2}>
      <View className="items-center">
        <Button variant="outline" size="sm" busy={loading} onPress={onLoad}>
          Load older messages
        </Button>
      </View>
      {error ? <Alert title="Older messages unavailable" message={error} /> : null}
    </Stack>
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
  hasOlderMessages?: boolean | undefined;
  loadingOlderMessages?: boolean | undefined;
  olderMessagesError?: string | null | undefined;
  onLoadOlderMessages?: (() => void) | undefined;
  /** Learner turn shown while its reply is still being generated. */
  pendingMessage?: ShellMessage | null;
  /** In-progress assistant turn rendered after the pending learner turn. */
  streamingMessage?: ShellMessage | null;
  /** Reads reasoning disclosure state keyed by message id; defaults to streaming-expanded. */
  isReasoningExpanded?: (messageId: string) => boolean;
  /** Toggles reasoning disclosure state keyed by message id. */
  onToggleReasoningExpanded?: (messageId: string) => void;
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
  hasOlderMessages,
  loadingOlderMessages = false,
  olderMessagesError,
  onLoadOlderMessages,
  pendingMessage = null,
  streamingMessage = null,
  isReasoningExpanded,
  onToggleReasoningExpanded,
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
  const columnRef = useRef<View>(null);
  const [anchor] = useState<ReadingAnchor>(createReadingAnchor);
  const [localReasoningExpansion, setLocalReasoningExpansion] = useState<
    ReadonlyMap<string, boolean>
  >(() => new Map());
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
  const disclosureHoldRef = useRef<{
    readonly id: string;
    readonly offset: number;
    remainingFrames: number;
  } | null>(null);
  const reconcileRef = useRef<() => void>(() => undefined);
  const previousMessagesRef = useRef(messages);
  const empty =
    messages.length === 0 && pendingMessage === null && streamingMessage === null && !busy;

  const refreshRows = useCallback((): readonly TranscriptRow[] => {
    const columnTop = columnTopRef.current;
    rowsCacheRef.current = Array.from(rowsRef.current, ([id, row]) => ({
      id,
      top: columnTop + row.y,
      height: row.height,
    })).sort((left, right) => left.top - right.top);
    return rowsCacheRef.current;
  }, []);

  const releaseSuppression = useCallback(() => {
    if (suppressFrameRef.current !== null) cancelAnimationFrame(suppressFrameRef.current);
    suppressFrameRef.current = requestAnimationFrame(() => {
      suppressFrameRef.current = null;
      suppressScrollRef.current = false;
    });
  }, []);

  const applyScroll = useCallback(
    (y: number) => {
      const next = Math.max(0, y);
      suppressScrollRef.current = true;
      scrollTopRef.current = next;
      transcriptRef.current?.scrollTo({ y: next, animated: false });
      releaseSuppression();
    },
    [releaseSuppression],
  );

  const applyScrollToEnd = useCallback(() => {
    suppressScrollRef.current = true;
    scrollTopRef.current = Math.max(0, contentHeightRef.current - viewportHeightRef.current);
    transcriptRef.current?.scrollToEnd({ animated: false });
    releaseSuppression();
  }, [releaseSuppression]);

  const scheduleReconcile = useCallback(() => {
    if (reconcileFrameRef.current !== null) return;
    reconcileFrameRef.current = requestAnimationFrame(() => reconcileRef.current());
  }, []);

  const applyDisclosureHold = useCallback((): boolean => {
    const hold = disclosureHoldRef.current;
    if (hold === null) return false;
    const row = rowsCacheRef.current.find((candidate) => candidate.id === hold.id);
    if (row !== undefined) {
      const maxScroll = Math.max(0, contentHeightRef.current - viewportHeightRef.current);
      const target = Math.min(maxScroll, Math.max(0, row.top + hold.offset));
      if (Math.abs(target - scrollTopRef.current) > 0.5) applyScroll(target);
      else scrollTopRef.current = target;
    }
    hold.remainingFrames -= 1;
    if (hold.remainingFrames > 0) {
      scheduleReconcile();
      return true;
    }
    disclosureHoldRef.current = null;
    const near = isNearBottom(
      distanceFromBottom({
        contentHeight: contentHeightRef.current,
        viewportHeight: viewportHeightRef.current,
        scrollTop: scrollTopRef.current,
      }),
      FOLLOW_BOTTOM_THRESHOLD,
    );
    followingRef.current = near;
    if (near) anchor.reset();
    else anchor.scroll(rowsCacheRef.current, scrollTopRef.current);
    return true;
  }, [anchor, applyScroll, scheduleReconcile]);

  const reconcile = useCallback(() => {
    reconcileFrameRef.current = null;
    if (applyDisclosureHold()) return;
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
  }, [anchor, applyDisclosureHold, applyScroll, applyScrollToEnd]);
  reconcileRef.current = reconcile;

  function loadOlder() {
    // Even a short tail that currently fits the viewport should stay put on prepend.
    anchor.scroll(rowsCacheRef.current, scrollTopRef.current);
    followingRef.current = false;
    onLoadOlderMessages?.();
  }

  const firstId = messages[0]?.id;
  // The final page can arrive before loading clears and the button becomes a caption.
  const atStart = !hasOlderMessages && !loadingOlderMessages && !olderMessagesError;
  useLayoutEffect(() => {
    if (anchor.rowId === null || followingRef.current) return;
    // RN Web observes resizes, not position-only changes. Read the same unscaled
    // offsets as onLayout before paint; native rows already report when moved.
    const column = columnRef.current;
    if (typeof HTMLElement === 'undefined' || !(column instanceof HTMLElement)) return;
    for (const row of column.querySelectorAll<HTMLElement>('[id^="transcript-row-"]')) {
      rowsRef.current.set(row.id.slice('transcript-row-'.length), {
        y: row.offsetTop,
        height: row.offsetHeight,
      });
    }
    refreshRows();
    if (olderMessagesError) {
      // Keep the retry control in view while the alert appears below it.
      anchor.scroll(rowsCacheRef.current, scrollTopRef.current);
      return;
    }
    const corrected = anchor.reconcile(rowsCacheRef.current, scrollTopRef.current);
    if (Math.abs(corrected - scrollTopRef.current) > 0.5) applyScroll(corrected);
  }, [anchor, firstId, atStart, olderMessagesError, applyScroll, refreshRows]);

  const handleRowLayout = useCallback(
    (id: string, event: LayoutChangeEvent) => {
      const { y, height } = event.nativeEvent.layout;
      const previous = rowsRef.current.get(id);
      if (previous !== undefined && previous.y === y && previous.height === height) return;
      rowsRef.current.set(id, { y, height });
      refreshRows();
      const hold = disclosureHoldRef.current;
      if (hold !== null) hold.remainingFrames = Math.max(hold.remainingFrames, 2);
      scheduleReconcile();
    },
    [refreshRows, scheduleReconcile],
  );

  const handleColumnLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const { y } = event.nativeEvent.layout;
      if (columnTopRef.current === y) return;
      columnTopRef.current = y;
      refreshRows();
      scheduleReconcile();
    },
    [refreshRows, scheduleReconcile],
  );

  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
      contentHeightRef.current = contentSize.height;
      viewportHeightRef.current = layoutMeasurement.height;
      const offset = contentOffset.y;
      // Ignore only our own scroll. A reader can move away before the next animation frame.
      if (suppressScrollRef.current && Math.abs(offset - scrollTopRef.current) <= 0.5) return;
      disclosureHoldRef.current = null;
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
    },
    [anchor],
  );

  const handleContentSizeChange = useCallback(
    (_width: number, height: number) => {
      contentHeightRef.current = height;
      const hold = disclosureHoldRef.current;
      if (hold !== null) hold.remainingFrames = Math.max(hold.remainingFrames, 2);
      if (followingRef.current) applyScrollToEnd();
      else scheduleReconcile();
    },
    [applyScrollToEnd, scheduleReconcile],
  );

  const handleToggleReasoning = useCallback(
    (messageId: string, expanded: boolean) => {
      const row = rowsRef.current.get(messageId);
      if (row !== undefined) {
        disclosureHoldRef.current = {
          id: messageId,
          offset: scrollTopRef.current - (columnTopRef.current + row.y),
          remainingFrames: 3,
        };
        followingRef.current = false;
      }
      if (onToggleReasoningExpanded !== undefined) {
        onToggleReasoningExpanded(messageId);
      } else {
        setLocalReasoningExpansion((previous) => {
          const next = new Map(previous);
          next.set(messageId, !expanded);
          return next;
        });
      }
      scheduleReconcile();
    },
    [onToggleReasoningExpanded, scheduleReconcile],
  );

  function reasoningExpandedFor(message: ShellMessage): boolean {
    if (isReasoningExpanded !== undefined) return isReasoningExpanded(message.id);
    const explicit = localReasoningExpansion.get(message.id);
    if (explicit !== undefined) return explicit;
    return message.status === 'streaming';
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
  }, [messages, refreshRows, scheduleReconcile]);

  useEffect(() => {
    if (pendingMessage !== null || streamingMessage !== null) return;
    const ids = new Set(messages.map((message) => message.id));
    let pruned = false;
    for (const id of rowsRef.current.keys()) {
      if (!ids.has(id)) {
        rowsRef.current.delete(id);
        pruned = true;
      }
    }
    if (pruned) refreshRows();
  }, [messages, pendingMessage, streamingMessage, refreshRows]);

  useEffect(
    () => () => {
      if (reconcileFrameRef.current !== null) {
        cancelAnimationFrame(reconcileFrameRef.current);
      }
      if (suppressFrameRef.current !== null) {
        cancelAnimationFrame(suppressFrameRef.current);
      }
      disclosureHoldRef.current = null;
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
        testID="transcript-scroller"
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
          ref={columnRef}
          className={['min-w-0 gap-4', empty ? 'flex-1 justify-center' : ''].join(' ').trim()}
          style={columnStyle}
          onLayout={handleColumnLayout}
        >
          {empty ? (
            <EmptyState title={emptyTitle} message={emptyMessage} />
          ) : (
            <AssistantSelectionCopySurface style={{ gap: spacing[4] }}>
              {onLoadOlderMessages && messages.length > 0 ? (
                <MessageHistoryHeader
                  atStart={atStart}
                  loading={loadingOlderMessages}
                  error={olderMessagesError}
                  onLoad={loadOlder}
                />
              ) : null}
              {messages.map((message) => (
                <TranscriptMessage
                  key={message.id}
                  message={message}
                  reasoningExpanded={reasoningExpandedFor(message)}
                  onToggleReasoning={handleToggleReasoning}
                  onForkMessage={onForkMessage}
                  onRowLayout={handleRowLayout}
                />
              ))}
              {pendingMessage === null ? null : (
                <TranscriptMessage
                  key={pendingMessage.id}
                  message={pendingMessage}
                  pending
                  onRowLayout={handleRowLayout}
                />
              )}
              {streamingMessage === null ? null : (
                <TranscriptMessage
                  key={streamingMessage.id}
                  message={streamingMessage}
                  reasoningExpanded={reasoningExpandedFor(streamingMessage)}
                  onToggleReasoning={handleToggleReasoning}
                  onForkMessage={onForkMessage}
                  onRowLayout={handleRowLayout}
                />
              )}
              {busy && streamingMessage === null ? <WorkingIndicator /> : null}
            </AssistantSelectionCopySurface>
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
