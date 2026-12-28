/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef:
 * packages/app/src/composer/index.tsx, packages/app/src/composer/input/input.tsx and
 * packages/app/src/composer/input/presentation.tsx.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { useMemo, useState, type ReactNode } from 'react';
import { Modal, View } from 'react-native';
import AlertCircle from 'lucide-react-native/icons/circle-alert';
import Mic from 'lucide-react-native/icons/mic';
import Send from 'lucide-react-native/icons/send';
import Square from 'lucide-react-native/icons/square';

import { useLayout } from '../../../environment';
import { ThemeSurface, useTheme } from '../../../theme';
import { metrics, spacing, type Colors } from '../../../tokens';
import { mixHexColors, relativeLuminance } from '../../../tokens/contrast';
import { Button, PressHighlight } from '../controls/button';
import { Text } from '../layout';
import {
  ANSWER_INPUT_LABEL,
  feedbackDisclosure,
  MESSAGE_INPUT_LABEL,
  SEND_CHAT_LABEL,
  SUBMIT_FEEDBACK_LABEL,
  SUBMIT_MANUALLY_LABEL,
} from '../study/copy';
import type { StudyMode } from '../study/types';
import { AttachmentButton, AttachmentList, type ComposerAttachment } from './composer-attachments';
import { ComposerConfigurationContext } from './composer-config';
import { COMPOSER_PLACEHOLDER, ComposerInput } from './composer-input';
import type { ComposerPaletteKey } from './composer-input-keys';
import { answerSubmitEnabled } from './composer-answer';
import { ComposerSlashMenu } from './composer-slash-menu';
import {
  CORE_SLASH_COMMANDS,
  filterSlashCommands,
  insertSlashCommand,
  moveSlashCommandSelection,
  slashCommandQuery,
  type SlashCommandDefinition,
} from './slash-commands';
import {
  COMPOSER_DISC_VISUAL_SIZE,
  COMPOSER_ROW_GAP,
  COMPOSER_STOP_SQUARE_SIZE,
  COMPOSER_TRAILING_DISC_MARGIN_TOUCH,
  composerCornerRadius,
  composerPadding,
  composerToolbarOverhang,
  resolveComposerLeadingEdge,
} from './composer-input-rails';

export type ComposerRetryTarget = 'draft' | 'previous';

export type ComposerIntent = 'answer' | 'ask';

export interface ComposerAnswerIntent {
  readonly stepId: string;
  readonly title: string;
  readonly mode: StudyMode;
  /** Only a manual self-diagnosis can omit the explanation. */
  readonly required: boolean;
  /** Structured answers submit the message selection without composer text. */
  readonly structured?: boolean;
  /** Response-group label used as the answer input's accessible name. */
  readonly label?: string;
  readonly canSubmit: boolean;
  readonly submitReason?: string | null;
}

const RETRY_ACTION_LABELS: Record<ComposerRetryTarget, string> = {
  draft: 'Send edited draft',
  previous: 'Try sending again',
};

const EMPTY_ATTACHMENTS: readonly ComposerAttachment[] = [];
const NO_COMMANDS: readonly SlashCommandDefinition[] = [];
const ANSWER_PLACEHOLDER_RECALL = 'Explain it in your own words…';
const ANSWER_PLACEHOLDER_DIAGNOSTIC = 'Explain if you like, then rate below…';
const ANSWER_COMPACT_PLACEHOLDER_RECALL = 'Write your answer…';
const ANSWER_COMPACT_PLACEHOLDER_DIAGNOSTIC = 'Explain (optional)…';

export interface ComposerProps {
  draft: string;
  onDraftChange: (value: string) => void;
  onSend: () => void;
  onStop: () => void;
  onRetrySend?: () => void;
  retryTarget?: ComposerRetryTarget;
  retryDisabledReason?: string | null;
  busy: boolean;
  canSend: boolean;
  disabledReason?: string | null;
  onConfigure?: () => void;
  modelSelector?: ReactNode;
  attachments?: readonly ComposerAttachment[];
  onAttachmentsChange?: (items: readonly ComposerAttachment[]) => void;
  autoFocus?: boolean;
  failureMessage?: string | null;
  /** Active intent when an answerable step exists; defaults to asking. */
  intent?: ComposerIntent;
  /** Present only while the active step accepts an answer; enables the Answer intent. */
  answerIntent?: ComposerAnswerIntent | null;
  /** Answer submission in flight: disables send without turning the action into Stop. */
  sending?: boolean;
  /** Model that will review the submitted answer when feedback is requested. */
  reviewModelId?: string | null;
}

function safeText(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

interface ComposerActionButtonProps {
  readonly label: string;
  readonly tone: 'accent' | 'danger';
  readonly disabled?: boolean;
  readonly onPress: () => void;
  readonly icon: ReactNode;
}

function ComposerActionButton({
  label,
  tone,
  disabled = false,
  onPress,
  icon,
}: ComposerActionButtonProps) {
  const colors = useTheme();
  const { controlHeight, touch } = useLayout();
  const accent = tone === 'accent';
  const visual = touch ? COMPOSER_DISC_VISUAL_SIZE.touch : COMPOSER_DISC_VISUAL_SIZE.pointer;
  return (
    <PressHighlight
      onPress={onPress}
      disabled={disabled}
      accessibilityLabel={label}
      className="items-center justify-center rounded-full"
      style={{ width: controlHeight, height: controlHeight }}
      hoverStyle={accent ? { opacity: 0.92 } : { opacity: 0.9 }}
      highlightStyle={accent ? { opacity: 0.84 } : { opacity: 0.8 }}
    >
      <View
        accessible={false}
        style={{
          width: visual,
          height: visual,
          borderRadius: visual / 2,
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: accent ? colors.accent : colors.stop,
        }}
      >
        {icon}
      </View>
    </PressHighlight>
  );
}

interface ComposerFailureNoticeProps {
  readonly message: string;
  readonly onRetry?: () => void;
  readonly retryLabel: string;
  readonly retryDisabledReason: string | null;
  readonly busy: boolean;
}

function ComposerFailureNotice({
  message,
  onRetry,
  retryLabel,
  retryDisabledReason,
  busy,
}: ComposerFailureNoticeProps) {
  const colors = useTheme();
  return (
    <View accessibilityRole="alert" className="min-w-0 flex-row flex-wrap items-center gap-2">
      <View accessible={false}>
        <AlertCircle size={metrics.iconSize.sm} color={colors.statusDanger} />
      </View>
      <View className="min-w-0 flex-1">
        <Text variant="label">Message not sent</Text>
        <Text variant="caption" muted>
          {message}
        </Text>
        {retryDisabledReason ? (
          <Text variant="caption" muted>
            {retryDisabledReason}
          </Text>
        ) : null}
      </View>
      {onRetry ? (
        <Button
          variant="quiet"
          size="sm"
          onPress={onRetry}
          disabled={busy || retryDisabledReason !== null}
        >
          {retryLabel}
        </Button>
      ) : null}
    </View>
  );
}

interface ComposerToolbarProps {
  readonly controlHeight: number;
  readonly touch: boolean;
  readonly colors: Colors;
  readonly attachments: readonly ComposerAttachment[];
  readonly onAttachmentsChange?: (items: readonly ComposerAttachment[]) => void;
  readonly modelSelector?: ReactNode;
  readonly leadingOverhang: number;
  readonly trailingOverhang: number;
  readonly toolbarGap: number;
  readonly trailingDiscMargin: number;
  readonly action: ReactNode;
}

function ComposerToolbar({
  controlHeight,
  touch,
  colors,
  attachments,
  onAttachmentsChange,
  modelSelector,
  leadingOverhang,
  trailingOverhang,
  toolbarGap,
  trailingDiscMargin,
  action,
}: ComposerToolbarProps) {
  const hasAttachments = onAttachmentsChange !== undefined;
  const iconSize = touch ? metrics.iconSize.md : metrics.iconSize.sm;
  return (
    <View
      className="flex-row items-center"
      style={{
        marginLeft: -leadingOverhang,
        marginRight: -trailingOverhang,
        minHeight: controlHeight,
      }}
    >
      <View className="min-w-0 flex-1 flex-row items-center" style={{ gap: toolbarGap }}>
        {hasAttachments ? (
          <View
            className="items-center justify-center"
            style={{ width: controlHeight, height: controlHeight }}
          >
            <AttachmentButton items={attachments} onChange={onAttachmentsChange} />
          </View>
        ) : null}
        <View className="min-w-0 flex-1">{modelSelector}</View>
      </View>
      <View className="shrink-0 flex-row items-center" style={{ gap: toolbarGap }}>
        <PressHighlight
          disabled
          accessibilityLabel="Dictation unavailable"
          className="items-center justify-center rounded-full border border-transparent"
          style={{ width: controlHeight, height: controlHeight }}
        >
          <Mic size={iconSize} color={colors.foregroundMuted} />
        </PressHighlight>
        <View style={{ marginLeft: trailingDiscMargin }}>{action}</View>
      </View>
    </View>
  );
}

interface ExpandedComposerProps {
  readonly draft: string;
  readonly onDraftChange: (value: string) => void;
  readonly onSubmit: () => void;
  readonly submitEnabled: boolean;
  readonly failure: string | null;
  readonly onRetrySend?: () => void;
  readonly retryLabel: string;
  readonly retryDisabledReason: string | null;
  readonly focusRequest: number;
  readonly busy: boolean;
  readonly onFocusChange: (focused: boolean) => void;
  readonly onExit: () => void;
  readonly action: ReactNode;
  readonly slashMenu: ReactNode;
  readonly inputLabel: string;
  readonly reviewModelId?: string | null;
  readonly placeholder: string;
  readonly compactPlaceholder: string;
  readonly slashPaletteOpen: boolean;
  readonly onSlashCommandKey: (key: ComposerPaletteKey) => void;
}

function ExpandedComposer({
  draft,
  onDraftChange,
  onSubmit,
  submitEnabled,
  failure,
  onRetrySend,
  retryLabel,
  retryDisabledReason,
  focusRequest,
  busy,
  onFocusChange,
  onExit,
  action,
  slashMenu,
  inputLabel,
  reviewModelId,
  placeholder,
  compactPlaceholder,
  slashPaletteOpen,
  onSlashCommandKey,
}: ExpandedComposerProps) {
  const layout = useLayout();
  return (
    <Modal visible transparent={false} animationType="none" onRequestClose={onExit}>
      <ThemeSurface className="flex-1 bg-composer">
        <View
          className="flex-1"
          style={{
            paddingTop: layout.insets.top + spacing[4],
            paddingBottom: layout.insets.bottom + layout.keyboardInset + spacing[4],
            paddingLeft: layout.insets.left + spacing[4],
            paddingRight: layout.insets.right + spacing[4],
            gap: spacing[3],
          }}
        >
          {slashMenu}
          <View className="min-h-0 flex-1">
            <ComposerInput
              label={inputLabel}
              value={draft}
              onChangeText={onDraftChange}
              onSubmit={onSubmit}
              submitEnabled={submitEnabled}
              autoFocus
              placeholder={placeholder}
              compactPlaceholder={compactPlaceholder}
              onFocusChange={onFocusChange}
              expanded
              onExitExpanded={onExit}
              focusRequest={focusRequest}
              slashPaletteOpen={slashPaletteOpen}
              onSlashCommandKey={onSlashCommandKey}
            />
          </View>
          {failure ? (
            <ComposerFailureNotice
              message={failure}
              onRetry={onRetrySend}
              retryLabel={retryLabel}
              retryDisabledReason={retryDisabledReason}
              busy={busy}
            />
          ) : null}
          {reviewModelId ? (
            <Text variant="caption" muted>
              {feedbackDisclosure(reviewModelId)}
            </Text>
          ) : null}
          <View className="flex-row items-center justify-end">{action}</View>
        </View>
      </ThemeSurface>
    </Modal>
  );
}

function composerRestingBorder(colors: Colors): string {
  if (relativeLuminance(colors.composer) >= 0.2) return colors.composerBorder;
  return mixHexColors(colors.composerBorder, colors.borderControl, 0.5);
}

function isComposerSendDisabled(canSend: boolean, busy: boolean, draft: string): boolean {
  return !canSend || busy || draft.trim().length === 0;
}

function composerChrome(touch: boolean) {
  const sizing = touch ? 'touch' : 'pointer';
  return {
    sizing,
    padding: composerPadding(sizing),
    cornerRadius: composerCornerRadius(sizing),
    toolbarGap: touch ? 0 : spacing[1],
    trailingDiscMargin: touch ? COMPOSER_TRAILING_DISC_MARGIN_TOUCH : 0,
  } as const;
}

interface ComposerPrimaryActionProps {
  readonly busy: boolean;
  readonly sendDisabled: boolean;
  readonly sendLabel: string;
  readonly sending: boolean;
  readonly colors: Colors;
  readonly onSend: () => void;
  readonly onStop: () => void;
}

function ComposerPrimaryAction({
  busy,
  sendDisabled,
  sendLabel,
  sending,
  colors,
  onSend,
  onStop,
}: ComposerPrimaryActionProps) {
  if (busy) {
    return (
      <ComposerActionButton
        label="Stop"
        tone="danger"
        onPress={onStop}
        icon={
          <Square size={COMPOSER_STOP_SQUARE_SIZE} color={colors.onStop} fill={colors.onStop} />
        }
      />
    );
  }
  if (sendLabel !== SEND_CHAT_LABEL) {
    return (
      <Button variant="accent" size="sm" disabled={sendDisabled} busy={sending} onPress={onSend}>
        {sendLabel}
      </Button>
    );
  }
  return (
    <ComposerActionButton
      label={sendLabel}
      tone="accent"
      disabled={sendDisabled}
      onPress={onSend}
      icon={<Send size={metrics.iconSize.sm} color={colors.onAccent} />}
    />
  );
}

interface ComposerSurfaceProps {
  readonly menu: ReactNode;
  readonly className: string;
  readonly style: {
    gap: number;
    paddingTop: number;
    paddingBottom: number;
    paddingHorizontal: number;
    borderRadius: number;
    borderColor: string;
  };
  readonly children: ReactNode;
}

function ComposerSurface({ menu, className, style, children }: ComposerSurfaceProps) {
  const [height, setHeight] = useState(0);
  return (
    <View className="relative w-full min-w-0">
      {menu !== null && height > 0 ? (
        <View
          className="absolute left-0 right-0"
          style={{ bottom: height + spacing[2], zIndex: 20, elevation: 20 }}
        >
          {menu}
        </View>
      ) : null}
      <View
        className={className}
        style={style}
        onLayout={(event) => {
          const next = event.nativeEvent.layout.height;
          setHeight((current) => (current === next ? current : next));
        }}
      >
        {children}
      </View>
    </View>
  );
}

function resolveDraftChrome(
  answer: ComposerAnswerIntent | null,
  answering: boolean,
  feedbackModelId: string | null,
): Pick<
  ComposerRuntimeState,
  'inputLabel' | 'inputPlaceholder' | 'compactPlaceholder' | 'sendLabel'
> {
  if (!answering || answer === null) {
    return {
      inputLabel: MESSAGE_INPUT_LABEL,
      inputPlaceholder: COMPOSER_PLACEHOLDER,
      compactPlaceholder: 'Ask a question…',
      sendLabel: SEND_CHAT_LABEL,
    };
  }
  const diagnostic = answer.mode === 'diagnostic' && !answer.required;
  return {
    inputLabel: safeText(answer.label) ?? ANSWER_INPUT_LABEL,
    inputPlaceholder: diagnostic ? ANSWER_PLACEHOLDER_DIAGNOSTIC : ANSWER_PLACEHOLDER_RECALL,
    compactPlaceholder: diagnostic
      ? ANSWER_COMPACT_PLACEHOLDER_DIAGNOSTIC
      : ANSWER_COMPACT_PLACEHOLDER_RECALL,
    sendLabel: feedbackModelId !== null ? SUBMIT_FEEDBACK_LABEL : SUBMIT_MANUALLY_LABEL,
  };
}

function resolveAnswerCanSubmit(
  answering: boolean,
  answer: ComposerAnswerIntent | null,
  sending: boolean,
  busy: boolean,
  draftBlank: boolean,
): boolean {
  if (!answering || answer === null) return false;
  return answerSubmitEnabled({
    structured: answer.structured === true,
    canSubmit: answer.canSubmit,
    required: answer.required,
    sending,
    busy,
    draftBlank,
  });
}

function resolveStandaloneConfiguration(
  answering: boolean,
  hasModelSelector: boolean,
  reason: string | null,
  onConfigure: (() => void) | undefined,
): { readonly reason: string | null; readonly onConfigure?: () => void } {
  if (answering || hasModelSelector) return { reason: null };
  if (reason === null && onConfigure === undefined) return { reason: null };
  return { reason, onConfigure };
}

interface ComposerChannels {
  readonly attachments: readonly ComposerAttachment[];
  readonly onAttachmentsChange?: (items: readonly ComposerAttachment[]) => void;
  readonly modelSelector?: ReactNode;
}

function resolveComposerChannels(
  answering: boolean,
  attachments: readonly ComposerAttachment[],
  onAttachmentsChange: ((items: readonly ComposerAttachment[]) => void) | undefined,
  modelSelector: ReactNode,
): ComposerChannels {
  if (answering) return { attachments: EMPTY_ATTACHMENTS };
  return { attachments, onAttachmentsChange, modelSelector };
}

interface ComposerRuntimeState {
  readonly answering: boolean;
  readonly failure: string | null;
  readonly sendDisabled: boolean;
  readonly sendingAnswer: boolean;
  readonly channels: ComposerChannels;
  readonly inputLabel: string;
  readonly inputPlaceholder: string;
  readonly compactPlaceholder: string;
  readonly sendLabel: string;
  readonly standaloneReason: string | null;
  readonly standaloneConfigure?: () => void;
}

function resolveComposerState(input: {
  readonly intent: ComposerIntent;
  readonly answerIntent: ComposerAnswerIntent | null;
  readonly sending: boolean;
  readonly busy: boolean;
  readonly draft: string;
  readonly canSend: boolean;
  readonly disabledReason: string | null | undefined;
  readonly modelSelector: ReactNode;
  readonly attachments: readonly ComposerAttachment[];
  readonly onAttachmentsChange: ((items: readonly ComposerAttachment[]) => void) | undefined;
  readonly onConfigure: (() => void) | undefined;
  readonly failureMessage: string | null | undefined;
  readonly reviewModelId: string | null;
}): ComposerRuntimeState {
  const answer = input.answerIntent;
  const answering = answer !== null && input.intent === 'answer';
  const feedbackModelId = answering ? safeText(input.reviewModelId) : null;
  const draftBlank = input.draft.trim().length === 0;
  const canSubmitAnswer = resolveAnswerCanSubmit(
    answering,
    answer,
    input.sending,
    input.busy,
    draftBlank,
  );
  const sendDisabled = answering
    ? !canSubmitAnswer
    : isComposerSendDisabled(input.canSend, input.busy, input.draft);
  const standardReason = answering ? null : safeText(input.disabledReason);
  const standalone = resolveStandaloneConfiguration(
    answering,
    input.modelSelector !== undefined,
    standardReason,
    input.onConfigure,
  );
  const failure = safeText(input.failureMessage);
  return {
    answering,
    failure,
    sendDisabled,
    sendingAnswer: answering && input.sending,
    channels: resolveComposerChannels(
      answering,
      input.attachments,
      input.onAttachmentsChange,
      input.modelSelector,
    ),
    ...resolveDraftChrome(answer, answering, feedbackModelId),
    standaloneReason: standalone.reason,
    standaloneConfigure: standalone.onConfigure,
  };
}

function ComposerConfigurationNotice({
  reason,
  onConfigure,
}: {
  readonly reason: string | null;
  readonly onConfigure?: () => void;
}) {
  if (reason === null && onConfigure === undefined) return null;
  return (
    <View className="flex-row flex-wrap items-center gap-2">
      {reason !== null ? (
        <View className="min-w-0 flex-1">
          <Text variant="label" muted>
            {reason}
          </Text>
        </View>
      ) : null}
      {onConfigure !== undefined ? (
        <Button variant="outline" size="sm" onPress={onConfigure}>
          Configure
        </Button>
      ) : null}
    </View>
  );
}

export function Composer(props: ComposerProps) {
  if (props.intent === 'answer' && props.answerIntent?.structured === true) return null;
  return <ComposerView {...props} />;
}

function ComposerView({
  draft,
  onDraftChange,
  onSend,
  onStop,
  onRetrySend,
  retryTarget,
  retryDisabledReason,
  busy,
  canSend,
  disabledReason,
  onConfigure,
  modelSelector,
  attachments = [],
  onAttachmentsChange,
  autoFocus = false,
  failureMessage,
  intent = 'ask',
  answerIntent = null,
  sending = false,
  reviewModelId = null,
}: ComposerProps) {
  const colors = useTheme();
  const layout = useLayout();
  const [focused, setFocused] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [focusOnReturn, setFocusOnReturn] = useState(false);
  const [focusRequest, setFocusRequest] = useState(0);
  const [dismissedDraft, setDismissedDraft] = useState<string | null>(null);
  const [slashSelection, setSlashSelection] = useState<{
    readonly query: string;
    readonly index: number;
  } | null>(null);
  const state = resolveComposerState({
    intent,
    answerIntent: answerIntent ?? null,
    sending,
    busy,
    draft,
    canSend,
    disabledReason,
    modelSelector,
    attachments,
    onAttachmentsChange,
    onConfigure,
    failureMessage,
    reviewModelId,
  });
  const retryDisabled = safeText(retryDisabledReason);
  const retryLabel = RETRY_ACTION_LABELS[retryTarget ?? 'previous'];
  const { sizing, padding, cornerRadius, toolbarGap, trailingDiscMargin } = composerChrome(
    layout.touch,
  );
  const configuration = useMemo(
    () => (onConfigure === undefined || state.answering ? null : { onConfigure }),
    [onConfigure, state.answering],
  );
  const restingBorder = composerRestingBorder(colors);
  const hasAttachments = state.channels.onAttachmentsChange !== undefined;
  const leadingEdge = resolveComposerLeadingEdge({
    showsAttach: hasAttachments,
    showsModelSelector: state.channels.modelSelector !== undefined,
  });
  const leadingOverhang = composerToolbarOverhang(leadingEdge, sizing);
  const trailingOverhang = composerToolbarOverhang('disc', sizing);
  const slashQuery = slashCommandQuery(state.answering ? '' : draft);
  const slashMatches = slashQuery.open
    ? filterSlashCommands(CORE_SLASH_COMMANDS, slashQuery.query)
    : NO_COMMANDS;
  const slashPaletteOpen = slashMatches.length > 0 && dismissedDraft !== draft;
  const selectedSlashIndex =
    slashSelection !== null && slashSelection.query === slashQuery.query
      ? moveSlashCommandSelection(slashSelection.index, 0, slashMatches.length)
      : 0;
  const slashMenu = slashPaletteOpen ? (
    <ComposerSlashMenu
      commands={slashMatches}
      selectedIndex={selectedSlashIndex}
      onSelect={selectSlashCommand}
    />
  ) : null;
  const action = (
    <ComposerPrimaryAction
      busy={busy}
      sendDisabled={state.sendDisabled}
      sendLabel={state.sendLabel}
      sending={state.sendingAnswer}
      colors={colors}
      onSend={handleSend}
      onStop={onStop}
    />
  );

  function handleSend() {
    if (state.sendDisabled) return;
    onSend();
  }

  function handleFocusChange(next: boolean): void {
    setFocused(next);
    if (next && focusOnReturn) setFocusOnReturn(false);
  }

  function requestInputFocus(): void {
    setFocusRequest((current) => current + 1);
  }

  function handleRetry(): void {
    onRetrySend?.();
    requestInputFocus();
  }

  function selectSlashCommand(command: SlashCommandDefinition): void {
    onDraftChange(insertSlashCommand(draft, command));
    setDismissedDraft(null);
    setSlashSelection(null);
    requestInputFocus();
  }

  function handleSlashCommandKey(key: ComposerPaletteKey): void {
    if (!slashPaletteOpen) return;
    if (key === 'dismiss') {
      setDismissedDraft(draft);
      return;
    }
    if (key === 'select') {
      const command = slashMatches[selectedSlashIndex];
      if (command !== undefined) selectSlashCommand(command);
      return;
    }
    const delta = key === 'next' ? 1 : -1;
    setSlashSelection({
      query: slashQuery.query,
      index: moveSlashCommandSelection(selectedSlashIndex, delta, slashMatches.length),
    });
  }

  function exitExpanded(): void {
    setExpanded(false);
    setFocusOnReturn(true);
  }

  if (expanded) {
    return (
      <ComposerConfigurationContext.Provider value={configuration}>
        <ExpandedComposer
          draft={draft}
          onDraftChange={onDraftChange}
          onSubmit={handleSend}
          submitEnabled={!state.sendDisabled}
          failure={state.failure}
          onRetrySend={handleRetry}
          retryLabel={retryLabel}
          retryDisabledReason={retryDisabled}
          focusRequest={focusRequest}
          busy={busy}
          onFocusChange={handleFocusChange}
          onExit={exitExpanded}
          action={action}
          slashMenu={slashMenu}
          inputLabel={state.inputLabel}
          reviewModelId={state.answering ? reviewModelId : null}
          placeholder={state.inputPlaceholder}
          compactPlaceholder={state.compactPlaceholder}
          slashPaletteOpen={slashPaletteOpen}
          onSlashCommandKey={handleSlashCommandKey}
        />
      </ComposerConfigurationContext.Provider>
    );
  }

  return (
    <ComposerConfigurationContext.Provider value={configuration}>
      <ComposerSurface
        menu={slashMenu}
        className={[
          'border bg-composer',
          layout.compact ? 'shadow-sm' : '',
          focused ? 'border-borderFocus' : 'border-composerBorder',
        ]
          .join(' ')
          .trim()}
        style={{
          gap: COMPOSER_ROW_GAP,
          paddingTop: padding.top,
          paddingBottom: padding.bottom,
          paddingHorizontal: padding.horizontal,
          borderRadius: cornerRadius,
          borderColor: focused ? colors.borderFocus : restingBorder,
        }}
      >
        {state.failure ? (
          <ComposerFailureNotice
            message={state.failure}
            onRetry={handleRetry}
            retryLabel={retryLabel}
            retryDisabledReason={retryDisabled}
            busy={busy}
          />
        ) : null}
        {hasAttachments ? (
          <AttachmentList
            items={state.channels.attachments}
            onChange={state.channels.onAttachmentsChange}
            onFocusFallback={requestInputFocus}
          />
        ) : null}
        <ComposerInput
          label={state.inputLabel}
          value={draft}
          onChangeText={onDraftChange}
          onSubmit={handleSend}
          submitEnabled={!state.sendDisabled}
          autoFocus={autoFocus || focusOnReturn}
          placeholder={state.inputPlaceholder}
          compactPlaceholder={state.compactPlaceholder}
          onFocusChange={handleFocusChange}
          onEnterExpanded={() => setExpanded(true)}
          focusRequest={focusRequest}
          slashPaletteOpen={slashPaletteOpen}
          onSlashCommandKey={handleSlashCommandKey}
        />
        <ComposerConfigurationNotice
          reason={state.standaloneReason}
          onConfigure={state.standaloneConfigure}
        />
        {state.answering ? (
          <View className="flex-row justify-end">{action}</View>
        ) : (
          <ComposerToolbar
            controlHeight={layout.controlHeight}
            touch={layout.touch}
            colors={colors}
            attachments={state.channels.attachments}
            onAttachmentsChange={state.channels.onAttachmentsChange}
            modelSelector={state.channels.modelSelector}
            leadingOverhang={leadingOverhang}
            trailingOverhang={trailingOverhang}
            toolbarGap={toolbarGap}
            trailingDiscMargin={trailingDiscMargin}
            action={action}
          />
        )}
      </ComposerSurface>
    </ComposerConfigurationContext.Provider>
  );
}
