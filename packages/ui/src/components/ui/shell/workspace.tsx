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
import { useMessages, type MessageId, type Translate } from '../../../messages';
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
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
import { answerSubmitEnabled, manualAnswerEnabled } from './composer-answer';
import type { ComposerAttachment } from './composer-attachments';
import type { ComposerAnswerIntent, ComposerIntent, ComposerRetryTarget } from './composer';
import { feedbackDisclosure } from '../study/copy';
import { isActiveExerciseStage } from '../study/exercise-logic';
import { StudyStepCard } from '../study/study-step-card';
import type {
  LearningInteraction,
  StudyNotice,
  StudyStep,
  StudyWorkspaceActions,
} from '../study/types';
import { TutorAccessNotice } from '../tutor/composer-tutor';
import { TUTOR_PRESENT_TITLES } from '../tutor/copy';
import { TutorEffectCard } from '../tutor/tutor-effect-card';
import type { ComposerTutorProps, TutorEffect, TutorWorkspaceActions } from '../tutor/types';
import { CONVERSATION_MAX_WIDTH, resolveConversationColumnWidth } from './layout';
import { MessageActions, MessageForkAction } from './message-actions';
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

const ROLE_LABELS: Record<ShellMessageRole, MessageId> = {
  learner: 'roleYou',
  assistant: 'roleAssistant',
  system: 'roleSystem',
  study: 'roleStudy',
};

const TRANSCRIPT_CONTENT_STYLE = {
  flexGrow: 1,
  alignItems: 'center' as const,
  paddingVertical: spacing[6],
};

const READING_LINE_OFFSET = 8;

interface PendingPrependAnchor {
  readonly rowId: string;
  readonly top: number;
  readonly previousFirstId: string | undefined;
}

function webTranscriptScroller(column: HTMLElement): HTMLElement | null {
  const scroller = column.closest('[data-testid="transcript-scroller"]');
  return scroller instanceof HTMLElement ? scroller : null;
}

function captureWebPrependAnchor(
  column: HTMLElement,
  previousFirstId: string | undefined,
): { readonly anchor: PendingPrependAnchor; readonly scrollTop: number } | null {
  const scroller = webTranscriptScroller(column);
  if (scroller === null) return null;
  const readingLine = scroller.getBoundingClientRect().top + READING_LINE_OFFSET;
  for (const row of column.querySelectorAll<HTMLElement>('[id^="transcript-row-"]')) {
    const rect = row.getBoundingClientRect();
    if (rect.bottom <= readingLine) continue;
    return {
      anchor: {
        rowId: row.id.slice('transcript-row-'.length),
        top: rect.top,
        previousFirstId,
      },
      scrollTop: scroller.scrollTop,
    };
  }
  return null;
}

function webPrependScrollTop(column: HTMLElement, pending: PendingPrependAnchor): number | null {
  const scroller = webTranscriptScroller(column);
  if (scroller === null) return null;
  const expectedId = `transcript-row-${pending.rowId}`;
  const row = Array.from(column.querySelectorAll<HTMLElement>('[id^="transcript-row-"]')).find(
    (candidate) => candidate.id === expectedId,
  );
  if (row === undefined) return null;
  return scroller.scrollTop + (row.getBoundingClientRect().top - pending.top);
}

function readDomRows(
  column: HTMLElement,
  rows: Map<string, { readonly y: number; readonly height: number }>,
): void {
  for (const row of column.querySelectorAll<HTMLElement>('[id^="transcript-row-"]')) {
    rows.set(row.id.slice('transcript-row-'.length), {
      y: row.offsetTop,
      height: row.offsetHeight,
    });
  }
}

interface PendingPrependOutcome {
  readonly clear: boolean;
  readonly hold: boolean;
  readonly corrected: number | null;
}

function reconcilePendingPrepend(input: {
  readonly column: HTMLElement | null;
  readonly pending: PendingPrependAnchor | null;
  readonly firstId: string | undefined;
  readonly loadingOlderMessages: boolean;
  readonly olderMessagesError: string | null | undefined;
}): PendingPrependOutcome {
  if (input.pending === null) return { clear: false, hold: false, corrected: null };
  if (input.olderMessagesError) return { clear: true, hold: false, corrected: null };
  if (input.column !== null && input.firstId !== input.pending.previousFirstId) {
    return {
      clear: true,
      hold: false,
      corrected: webPrependScrollTop(input.column, input.pending),
    };
  }
  if (!input.loadingOlderMessages && input.firstId === input.pending.previousFirstId) {
    return { clear: true, hold: false, corrected: null };
  }
  return { clear: false, hold: input.loadingOlderMessages, corrected: null };
}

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
  const t = useMessages();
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
            label={sidebarOpen ? t('hideSidebar') : t('showSidebar')}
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
  readonly study?: StudyWorkspaceActions | undefined;
  readonly tutor?: TutorWorkspaceActions | undefined;
  readonly staleProgram?: boolean;
  readonly embeddedStep?: StudyStep | undefined;
  readonly hideAssessment?: boolean;
  readonly learning?: LearningInteraction | undefined;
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

function currentProgramMessageId(messages: readonly ShellMessage[]): string | undefined {
  let current: string | undefined;
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    const linked = message.tutorProgram?.program.messageId === message.id;
    if (message.tutor?.kind === 'program' || linked) current = message.id;
  }
  return current;
}

function transcriptAccessibilityLabel(
  message: ShellMessage,
  embeddedDocument: boolean,
  t: Translate,
): string {
  if (message.role === 'study') {
    return t('studyTranscriptLabel', { text: message.step?.title ?? message.text });
  }
  if (message.role === 'assistant' && embeddedDocument && message.tutor?.kind === 'present') {
    return t(TUTOR_PRESENT_TITLES[message.tutor.mode]);
  }
  const label = t(ROLE_LABELS[message.role]);
  const textLabel = message.text.length > 0 ? `${label}: ${message.text}` : label;
  const attachments = message.attachments ?? [];
  if (attachments.length === 0) return textLabel;
  const names = attachments.map((attachment) => attachment.name).join(', ');
  return t('transcriptAttachments', { label: textLabel, names });
}

interface MessageBodyProps {
  readonly message: ShellMessage;
  readonly text: string;
  readonly streaming: boolean;
  readonly hideText?: boolean;
  readonly reasoningExpanded: boolean;
  readonly onToggleReasoning?: (messageId: string, expanded: boolean) => void;
}

function MessageBody({
  message,
  text,
  streaming,
  hideText = false,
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
      {!hideText && text.length > 0 ? (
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

function scopedStudyNotice(
  notice: (StudyNotice & { readonly stepId?: string }) | null | undefined,
  stepId: string,
): StudyNotice | null {
  if (notice === undefined || notice === null) return null;
  if (notice.stepId !== undefined && notice.stepId !== stepId) return null;
  return { title: notice.title, message: notice.message };
}

function conversationColumnStyle(width: number) {
  return width > 0
    ? { width, maxWidth: '100%' as const }
    : { width: '100%' as const, maxWidth: CONVERSATION_MAX_WIDTH };
}

function emptyStateActions(actions: ReactNode) {
  return actions ? <View className="min-w-0 w-full">{actions}</View> : null;
}

interface StudyTranscriptCardProps {
  readonly rowId: string;
  readonly onForkMessage?: (messageId: string) => void;
  readonly step: StudyStep;
  readonly study: StudyWorkspaceActions | undefined;
  readonly embedded?: boolean;
  readonly hideAssessment?: boolean;
  readonly learning?: LearningInteraction;
  readonly onRowLayout?: (id: string, event: LayoutChangeEvent) => void;
}

function StudyTranscriptCard({
  rowId,
  step,
  study,
  embedded = false,
  hideAssessment = false,
  learning,
  onRowLayout,
  onForkMessage,
}: StudyTranscriptCardProps) {
  const interactive =
    study !== undefined &&
    step.readOnly !== true &&
    (study.interactiveStepId === undefined || study.interactiveStepId === step.id);
  const card = (
    <StudyStepCard
      step={step}
      embedded={embedded}
      hideAssessment={hideAssessment}
      interactive={interactive}
      focusHeading={!embedded && interactive && study?.focusStepId === step.id}
      busy={study?.busyStepId === step.id}
      disabledReason={study?.disabledReason ?? null}
      error={scopedStudyNotice(study?.error, step.id)}
      notice={scopedStudyNotice(study?.notice, step.id)}
      learning={learning}
      exercise={study?.exercise}
      onBegin={study?.onBegin}
      onReveal={study?.onReveal}
      onSkip={study?.onSkip}
      onConfirm={study?.onConfirm}
      onContinue={study?.onContinue}
      onFinish={study?.onFinish}
    />
  );
  if (embedded) return <View className="w-full min-w-0">{card}</View>;
  return (
    <View
      nativeID={`transcript-row-${rowId}`}
      className="max-w-full items-stretch gap-1"
      onLayout={onRowLayout ? (event) => onRowLayout(rowId, event) : undefined}
    >
      {card}
      {onForkMessage && !study?.busyStepId ? (
        <MessageForkAction messageId={rowId} onFork={onForkMessage} />
      ) : null}
    </View>
  );
}

const TranscriptMessage = memo(function TranscriptMessage({
  message,
  pending = false,
  reasoningExpanded = false,
  study,
  tutor,
  staleProgram = false,
  embeddedStep,
  hideAssessment = false,
  learning,
  onToggleReasoning,
  onForkMessage,
  onRowLayout,
}: TranscriptMessageProps) {
  const t = useMessages();
  const learner = message.role === 'learner';
  const streaming = message.status === 'streaming';
  const revealedText = useRevealedText(message.text, streaming ? 'streaming' : 'complete');
  const embeddedDocument = embeddedStep?.tutorRequest?.document !== undefined;

  if (message.role === 'study' && message.step !== undefined) {
    return (
      <StudyTranscriptCard
        rowId={message.id}
        step={message.step}
        hideAssessment={hideAssessment}
        learning={learning}
        onForkMessage={onForkMessage}
        study={study}
        onRowLayout={onRowLayout}
      />
    );
  }

  return (
    <View
      role="article"
      nativeID={`transcript-row-${message.id}`}
      accessibilityLabel={transcriptAccessibilityLabel(message, embeddedDocument, t)}
      className={learner ? 'max-w-full items-end gap-1' : 'max-w-full items-start gap-1'}
      onLayout={onRowLayout ? (event) => onRowLayout(message.id, event) : undefined}
    >
      <MessageBody
        message={message}
        text={revealedText}
        streaming={streaming}
        hideText={embeddedDocument && message.role === 'assistant'}
        reasoningExpanded={reasoningExpanded}
        onToggleReasoning={onToggleReasoning}
      />
      {message.role === 'assistant' && message.tutor !== undefined ? (
        <View className="w-full min-w-0">
          <TutorEffectCard
            messageId={message.id}
            effect={message.tutor}
            programState={message.tutorProgram}
            staleProgram={staleProgram}
            hidePresentBody={embeddedDocument}
            actions={tutor}
          />
        </View>
      ) : null}
      {embeddedStep !== undefined ? (
        <StudyTranscriptCard
          rowId={message.id}
          step={embeddedStep}
          study={study}
          embedded
          hideAssessment={hideAssessment}
          learning={learning}
        />
      ) : null}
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
  visible,
}: {
  readonly visible: boolean;
  readonly atStart: boolean;
  readonly loading: boolean;
  readonly error: string | null | undefined;
  readonly onLoad: () => void;
}) {
  const t = useMessages();
  if (!visible) return null;
  if (atStart) {
    return (
      <Text variant="caption" muted>
        {t('start')}
      </Text>
    );
  }
  return (
    <Stack gap={2}>
      <View className="items-center">
        <Button variant="outline" size="sm" busy={loading} onPress={onLoad}>
          {t('loadOlderMessages')}
        </Button>
      </View>
      {error ? <Alert title={t('olderMessagesUnavailable')} message={error} /> : null}
    </Stack>
  );
}

function shouldScrollStudyActions(layout: ReturnType<typeof useLayout>): boolean {
  const available = layout.height - layout.insets.top - layout.insets.bottom - layout.keyboardInset;
  return available < 400;
}

function WorkspaceStudyActions({
  intent,
  reviewModelId,
  onSubmitManually,
  onSubmitAnswer,
  onIntentChange,
  busy,
  sending,
  answer,
  draft,
}: {
  readonly intent: ComposerIntent | undefined;
  readonly reviewModelId: string | null | undefined;
  readonly onSubmitManually: (() => void) | undefined;
  readonly onSubmitAnswer: (() => void) | undefined;
  readonly onIntentChange: ((intent: ComposerIntent) => void) | undefined;
  readonly busy: boolean;
  readonly sending: boolean;
  readonly answer: ComposerAnswerIntent | null | undefined;
  readonly draft: string;
}) {
  const t = useMessages();
  if (!answer) return null;
  const canSubmitManually = manualAnswerEnabled({
    structured: answer.structured === true,
    canSubmit: answer.canSubmit,
    required: answer.required,
    draftBlank: draft.trim().length === 0,
  });
  const canSubmitStructured = answerSubmitEnabled({
    structured: true,
    canSubmit: answer.canSubmit,
    required: answer.required,
    sending,
    busy,
    draftBlank: draft.trim().length === 0,
  });
  const asking = intent !== 'answer';
  const locked = busy || sending;
  const feedbackModel = !asking ? reviewModelId?.trim() : undefined;
  return (
    <View className="min-w-0 flex-row flex-wrap items-center gap-2 pb-2">
      {!asking && answer.structured === true && onSubmitAnswer !== undefined ? (
        <Button
          variant="accent"
          size="sm"
          onPress={onSubmitAnswer}
          busy={sending}
          disabled={!canSubmitStructured}
          testID="study-submit-answer"
        >
          {feedbackModel ? t('submitFeedback') : t('submitManually')}
        </Button>
      ) : null}
      {feedbackModel && onSubmitManually !== undefined ? (
        <Button
          variant="outline"
          size="sm"
          onPress={onSubmitManually}
          disabled={locked || !canSubmitManually}
          testID="study-submit-manually"
        >
          {t('submitManually')}
        </Button>
      ) : null}
      <Button
        variant="quiet"
        size="sm"
        onPress={() => onIntentChange?.(asking ? 'answer' : 'ask')}
        disabled={locked || onIntentChange === undefined}
        testID="study-question-toggle"
      >
        {asking ? t('backToAnswer') : t('askQuestion')}
      </Button>
    </View>
  );
}

function ReviewDisclosure({
  intent,
  modelId,
}: {
  intent?: ComposerIntent;
  modelId?: string | null;
}) {
  const t = useMessages();
  if (intent !== 'answer' || !modelId) return null;
  return (
    <View className="pb-2">
      <Text variant="caption" muted numberOfLines={2}>
        {feedbackDisclosure(modelId, t)}
      </Text>
    </View>
  );
}

function WorkingIndicator() {
  const colors = useTheme();
  const reduced = useReducedMotion();
  const t = useMessages();
  const label = t('assistantReplying');
  return (
    <View
      accessible
      role="status"
      aria-label={label}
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
        {label}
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
  /** Optional direct study actions shown in an empty session transcript. */
  emptyActions?: ReactNode;
  /** Top-bar manual study actions menu trigger. */
  studyActions?: ReactNode;
  /** Inline study connection, placement and action feedback in the transcript. */
  studyNotice?: ReactNode;
  /** Committed study entries and their active-step controls. */
  study?: StudyWorkspaceActions | undefined;
  /** Active window-local structured interaction for generated learning documents. */
  learning?: LearningInteraction | undefined;
  /** Trusted tutor effects and program/evaluation actions for committed assistant messages. */
  tutor?: TutorWorkspaceActions | undefined;
  /** Tutor access status notice rendered in the transcript. */
  composerTutor?: ComposerTutorProps | null;
  intent?: ComposerIntent;
  onIntentChange?: (intent: ComposerIntent) => void;
  answerIntent?: ComposerAnswerIntent | null;
  sending?: boolean;
  /** Model used when submitting an answer for paid feedback. */
  reviewModelId?: string | null;
  /** Submit plain answer without requesting feedback. */
  onSubmitManually?: () => void;
}

function indexStudyMessages(messages: readonly ShellMessage[], dismissed: ReadonlySet<string>) {
  const questions = new Map<string, StudyStep | undefined>();
  const assessments = new Set<string>();
  for (const { role, tutor, id, step } of messages) {
    if (role === 'assistant' && tutor?.kind === 'present') questions.set(id, undefined);
    if (tutor?.kind === 'assessment' && !dismissed.has(id))
      assessments.add(`${tutor.stepId}:${tutor.revision}`);
    const origin = step?.tutorRequest?.messageId;
    if (origin && questions.has(origin)) questions.set(origin, step);
  }
  return { questions, assessments };
}

function useTranscriptTutor(
  tutor: TutorWorkspaceActions | undefined,
  messages: readonly ShellMessage[],
) {
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const index = useMemo(() => indexStudyMessages(messages, dismissed), [messages, dismissed]);
  const actions = useMemo(
    () =>
      tutor && {
        ...tutor,
        onDismissEffect(messageId: string, effect: TutorEffect) {
          if (effect.kind === 'assessment')
            setDismissed((previous) => new Set(previous).add(messageId));
          tutor.onDismissEffect?.(messageId, effect);
        },
      },
    [tutor],
  );
  return { index, actions };
}

function activeExerciseStep(
  messages: readonly ShellMessage[],
  study: StudyWorkspaceActions | undefined,
): StudyStep | undefined {
  const controls = study?.exercise;
  if (controls === undefined) return undefined;
  for (const message of messages) {
    const candidate = message.step;
    if (
      candidate !== undefined &&
      candidate.id === controls.stepId &&
      candidate.readOnly !== true &&
      candidate.exercise !== undefined &&
      isActiveExerciseStage(candidate.exercise.stage)
    ) {
      return candidate;
    }
  }
  return undefined;
}

function studyRow(message: ShellMessage, index: ReturnType<typeof indexStudyMessages>) {
  const origin = message.step?.tutorRequest?.messageId;
  if (origin && index.questions.get(origin) === message.step) return null;
  const embeddedStep = index.questions.get(message.id);
  const step = embeddedStep ?? message.step;
  return {
    embeddedStep,
    hideAssessment: step !== undefined && index.assessments.has(`${step.id}:${step.revision}`),
  };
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
  emptyTitle,
  emptyMessage,
  emptyActions,
  studyActions,
  studyNotice,
  study,
  learning,
  tutor,
  composerTutor,
  intent,
  onIntentChange,
  answerIntent,
  sending,
  reviewModelId,
  onSubmitManually,
}: SessionWorkspaceProps) {
  const t = useMessages();
  const resolvedEmptyTitle = emptyTitle ?? t('emptySessionTitle');
  const resolvedEmptyMessage = emptyMessage ?? t('emptySessionMessage');
  const layout = useLayout();
  const shellColumnWidth = useShellConversationWidth();
  const columnWidth = shellColumnWidth ?? resolveConversationColumnWidth(layout.width);
  const columnStyle = conversationColumnStyle(columnWidth);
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
  const pendingPrependRef = useRef<PendingPrependAnchor | null>(null);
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
    const column = columnRef.current;
    const domColumn =
      typeof HTMLElement !== 'undefined' && column instanceof HTMLElement ? column : null;
    const captured =
      domColumn === null ? null : captureWebPrependAnchor(domColumn, messages[0]?.id);
    pendingPrependRef.current = captured?.anchor ?? null;
    if (captured !== null) scrollTopRef.current = captured.scrollTop;
    anchor.scroll(rowsCacheRef.current, scrollTopRef.current);
    followingRef.current = false;
    onLoadOlderMessages?.();
  }

  const currentProgramId = currentProgramMessageId(messages);
  const firstId = messages[0]?.id;
  // The final page can arrive before loading clears and the button becomes a caption.
  const atStart = !hasOlderMessages && !loadingOlderMessages && !olderMessagesError;
  useLayoutEffect(() => {
    // RN Web observes resizes, not position-only changes. Read the same unscaled
    // offsets as onLayout before paint; native rows already report when moved.
    const column = columnRef.current;
    const domColumn =
      typeof HTMLElement !== 'undefined' && column instanceof HTMLElement ? column : null;
    const pendingOutcome = reconcilePendingPrepend({
      column: domColumn,
      pending: pendingPrependRef.current,
      firstId,
      loadingOlderMessages,
      olderMessagesError,
    });
    if (pendingOutcome.clear) pendingPrependRef.current = null;
    if (pendingOutcome.corrected !== null && domColumn !== null) {
      const corrected = pendingOutcome.corrected;
      readDomRows(domColumn, rowsRef.current);
      refreshRows();
      anchor.scroll(rowsCacheRef.current, corrected);
      if (Math.abs(corrected - scrollTopRef.current) > 0.5) applyScroll(corrected);
      else scrollTopRef.current = corrected;
      return;
    }
    if (pendingOutcome.hold) return;
    if (anchor.rowId === null || followingRef.current) return;
    if (domColumn === null) return;
    readDomRows(domColumn, rowsRef.current);
    refreshRows();
    if (olderMessagesError) {
      // Keep the retry control in view while the alert appears below it.
      anchor.scroll(rowsCacheRef.current, scrollTopRef.current);
      return;
    }
    const corrected = anchor.reconcile(rowsCacheRef.current, scrollTopRef.current);
    if (Math.abs(corrected - scrollTopRef.current) > 0.5) applyScroll(corrected);
  }, [
    anchor,
    firstId,
    atStart,
    olderMessagesError,
    loadingOlderMessages,
    applyScroll,
    refreshRows,
  ]);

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

  const { index, actions: transcriptTutor } = useTranscriptTutor(tutor, messages);
  const exerciseStep = activeExerciseStep(messages, study);
  const accessNotice =
    exerciseStep === undefined && composerTutor ? (
      <TutorAccessNotice tutor={composerTutor} />
    ) : null;
  const hideComposer = exerciseStep !== undefined && answerIntent == null;
  const effectiveReviewModelId = exerciseStep === undefined ? reviewModelId : null;
  const contextActions = hideComposer ? null : (
    <WorkspaceStudyActions
      answer={answerIntent}
      draft={draft}
      intent={intent}
      reviewModelId={effectiveReviewModelId}
      onSubmitManually={onSubmitManually}
      onSubmitAnswer={onSend}
      onIntentChange={onIntentChange}
      busy={busy}
      sending={sending === true}
    />
  );
  const scrollActions = shouldScrollStudyActions(layout);
  const showWorking = busy && streamingMessage === null;
  function renderMessage(message: ShellMessage) {
    const row = studyRow(message, index);
    if (!row) return null;
    return (
      <TranscriptMessage
        key={message.id}
        message={message}
        reasoningExpanded={reasoningExpandedFor(message)}
        study={study}
        tutor={transcriptTutor}
        staleProgram={message.tutor?.kind === 'program' && message.id !== currentProgramId}
        learning={learning}
        {...row}
        onToggleReasoning={handleToggleReasoning}
        onForkMessage={onForkMessage}
        onRowLayout={handleRowLayout}
      />
    );
  }
  return (
    <View className="flex-1 bg-surface0">
      <ShellTopBar
        title={title}
        sidebarOpen={sidebarOpen}
        onToggleSidebar={onToggleSidebar}
        actions={
          <>
            {studyActions}
            {actions}
          </>
        }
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
          className={['min-w-0 gap-4', empty ? 'grow justify-center' : ''].join(' ').trim()}
          style={columnStyle}
          onLayout={handleColumnLayout}
        >
          {empty ? (
            <EmptyState
              title={resolvedEmptyTitle}
              message={resolvedEmptyMessage}
              action={emptyStateActions(emptyActions)}
            />
          ) : (
            <AssistantSelectionCopySurface style={{ gap: spacing[4] }}>
              <MessageHistoryHeader
                visible={onLoadOlderMessages !== undefined && messages.length > 0}
                atStart={atStart}
                loading={loadingOlderMessages}
                error={olderMessagesError}
                onLoad={loadOlder}
              />
              {messages.map(renderMessage)}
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
              {showWorking && <WorkingIndicator />}
            </AssistantSelectionCopySurface>
          )}
          {studyNotice}
          {accessNotice}
          {scrollActions && contextActions}
        </View>
      </ScrollView>
      {/* Outer ShellFrame owns safe-area and keyboard insets; do not duplicate them here. */}
      {hideComposer ? null : (
        <View className="w-full items-center pb-3">
          <View className="w-full" style={columnStyle}>
            <ReviewDisclosure intent={intent} modelId={effectiveReviewModelId} />
            {!scrollActions && contextActions}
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
              intent={intent}
              answerIntent={answerIntent}
              sending={sending}
              reviewModelId={effectiveReviewModelId}
            />
          </View>
        </View>
      )}
    </View>
  );
}
