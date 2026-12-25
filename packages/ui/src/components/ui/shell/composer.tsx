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
import { AttachmentButton, AttachmentList, type ComposerAttachment } from './composer-attachments';
import { ComposerConfigurationContext } from './composer-config';
import { COMPOSER_PLACEHOLDER, ComposerInput } from './composer-input';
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

const RETRY_ACTION_LABELS: Record<ComposerRetryTarget, string> = {
  draft: 'Send edited draft',
  previous: 'Try sending again',
};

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
          <View className="min-h-0 flex-1">
            <ComposerInput
              label="Message"
              value={draft}
              onChangeText={onDraftChange}
              onSubmit={onSubmit}
              submitEnabled={submitEnabled}
              autoFocus
              placeholder={COMPOSER_PLACEHOLDER}
              onFocusChange={onFocusChange}
              expanded
              onExitExpanded={onExit}
              focusRequest={focusRequest}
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

function shouldShowStandaloneConfiguration(
  hasModelSelector: boolean,
  reason: string | null,
  onConfigure?: () => void,
): boolean {
  return !hasModelSelector && (reason !== null || onConfigure !== undefined);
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
  readonly colors: Colors;
  readonly onSend: () => void;
  readonly onStop: () => void;
}

function ComposerPrimaryAction({
  busy,
  sendDisabled,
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
  return (
    <ComposerActionButton
      label="Send"
      tone="accent"
      disabled={sendDisabled}
      onPress={onSend}
      icon={<Send size={metrics.iconSize.sm} color={colors.onAccent} />}
    />
  );
}

export function Composer({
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
}: ComposerProps) {
  const colors = useTheme();
  const layout = useLayout();
  const [focused, setFocused] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [focusOnReturn, setFocusOnReturn] = useState(false);
  const [focusRequest, setFocusRequest] = useState(0);
  const reason = safeText(disabledReason);
  const failure = safeText(failureMessage);
  const retryDisabled = safeText(retryDisabledReason);
  const retryLabel = RETRY_ACTION_LABELS[retryTarget ?? 'previous'];
  const sendDisabled = isComposerSendDisabled(canSend, busy, draft);
  const { sizing, padding, cornerRadius, toolbarGap, trailingDiscMargin } = composerChrome(
    layout.touch,
  );
  const configuration = useMemo(
    () => (onConfigure === undefined ? null : { onConfigure }),
    [onConfigure],
  );
  const showComposerConfiguration = shouldShowStandaloneConfiguration(
    modelSelector !== undefined,
    reason,
    onConfigure,
  );
  const restingBorder = composerRestingBorder(colors);
  const hasAttachments = onAttachmentsChange !== undefined;
  const leadingEdge = resolveComposerLeadingEdge({
    showsAttach: hasAttachments,
    showsModelSelector: modelSelector !== undefined,
  });
  const leadingOverhang = composerToolbarOverhang(leadingEdge, sizing);
  const trailingOverhang = composerToolbarOverhang('disc', sizing);
  const action = (
    <ComposerPrimaryAction
      busy={busy}
      sendDisabled={sendDisabled}
      colors={colors}
      onSend={handleSend}
      onStop={onStop}
    />
  );

  function handleSend() {
    if (sendDisabled) return;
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
          submitEnabled={!sendDisabled}
          failure={failure}
          onRetrySend={handleRetry}
          retryLabel={retryLabel}
          retryDisabledReason={retryDisabled}
          focusRequest={focusRequest}
          busy={busy}
          onFocusChange={handleFocusChange}
          onExit={exitExpanded}
          action={action}
        />
      </ComposerConfigurationContext.Provider>
    );
  }

  return (
    <ComposerConfigurationContext.Provider value={configuration}>
      <View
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
        {failure ? (
          <ComposerFailureNotice
            message={failure}
            onRetry={handleRetry}
            retryLabel={retryLabel}
            retryDisabledReason={retryDisabled}
            busy={busy}
          />
        ) : null}
        {hasAttachments ? (
          <AttachmentList
            items={attachments}
            onChange={onAttachmentsChange}
            onFocusFallback={requestInputFocus}
          />
        ) : null}
        <ComposerInput
          label="Message"
          value={draft}
          onChangeText={onDraftChange}
          onSubmit={handleSend}
          submitEnabled={!sendDisabled}
          autoFocus={autoFocus || focusOnReturn}
          placeholder={COMPOSER_PLACEHOLDER}
          onFocusChange={handleFocusChange}
          onEnterExpanded={() => setExpanded(true)}
          focusRequest={focusRequest}
        />
        {showComposerConfiguration ? (
          <View className="flex-row flex-wrap items-center gap-2">
            {reason ? (
              <View className="min-w-0 flex-1">
                <Text variant="label" muted>
                  {reason}
                </Text>
              </View>
            ) : null}
            {onConfigure ? (
              <Button variant="outline" size="sm" onPress={onConfigure}>
                Configure
              </Button>
            ) : null}
          </View>
        ) : null}
        <ComposerToolbar
          controlHeight={layout.controlHeight}
          touch={layout.touch}
          colors={colors}
          attachments={attachments}
          onAttachmentsChange={onAttachmentsChange}
          modelSelector={modelSelector}
          leadingOverhang={leadingOverhang}
          trailingOverhang={trailingOverhang}
          toolbarGap={toolbarGap}
          trailingDiscMargin={trailingDiscMargin}
          action={action}
        />
      </View>
    </ComposerConfigurationContext.Provider>
  );
}
