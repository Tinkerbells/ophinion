/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Upstream files:
 * - packages/app/src/components/message.tsx (TurnCopyButton and AssistantTurnFooter actions)
 * - packages/app/src/components/assistant-fork-menu.tsx (fork trigger label, split icon, disabled lock)
 * - packages/app/src/components/ui/copy-icon-button.tsx (write guard and copied reset)
 * - packages/app/src/i18n/resources/en.ts (message action labels)
 * Modifications: Ophinion semantic tokens and NativeWind classes, shared PressHighlight icon
 * buttons, always-reachable message actions, plain-text clipboard writes, and a single fork action
 * that invokes `onForkMessage(message.id)` instead of Paseo's tab/workspace target menu.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { View } from 'react-native';
import Check from 'lucide-react-native/icons/check';
import Copy from 'lucide-react-native/icons/copy';
import Split from 'lucide-react-native/icons/split';

import { useLayout } from '../../../environment';
import { useMessages } from '../../../messages';
import { useTheme } from '../../../theme';
import { metrics } from '../../../tokens';
import { PressHighlight } from '../controls/button';
import { writeMessageClipboard } from './message-clipboard';
import type { ShellMessage } from './types';

const COPY_MESSAGE_MESSAGE = 'copyMessage' as const;
const COPY_TURN_MESSAGE = 'copyTurn' as const;

const COPIED_RESET_MS = 1500;

interface MessageActionButtonProps {
  readonly label: string;
  readonly icon: ReactNode;
  readonly onPress: () => void;
}

function MessageActionButton({ label, icon, onPress }: MessageActionButtonProps) {
  const { smallHeight } = useLayout();

  return (
    <PressHighlight
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      className="items-center justify-center rounded-md border border-transparent"
      style={{ width: smallHeight, height: smallHeight }}
    >
      <View accessible={false} className="items-center justify-center">
        {icon}
      </View>
    </PressHighlight>
  );
}

interface MessageCopyActionProps {
  readonly text: string;
  readonly label: string;
}

function MessageCopyAction({ text, label }: MessageCopyActionProps) {
  const colors = useTheme();
  const t = useMessages();
  const [copiedAt, setCopiedAt] = useState(0);
  const copied = copiedAt > 0;
  const writingRef = useRef(false);

  useEffect(() => {
    if (copiedAt === 0) return undefined;
    const reset = setTimeout(() => setCopiedAt(0), COPIED_RESET_MS);
    return () => clearTimeout(reset);
  }, [copiedAt]);

  async function handlePress() {
    if (writingRef.current || text.length === 0) return;
    writingRef.current = true;
    const written = await writeMessageClipboard(text);
    writingRef.current = false;
    if (!written) return;

    setCopiedAt((count) => count + 1);
  }

  const icon = copied ? (
    <Check size={metrics.iconSize.sm} color={colors.foregroundMuted} />
  ) : (
    <Copy size={metrics.iconSize.sm} color={colors.foregroundMuted} />
  );

  return (
    <MessageActionButton
      label={copied ? t('copied') : label}
      icon={icon}
      onPress={() => void handlePress()}
    />
  );
}

interface MessageForkActionProps {
  readonly messageId: string;
  readonly onFork: (messageId: string) => void;
}

export function MessageForkAction({ messageId, onFork }: MessageForkActionProps) {
  const colors = useTheme();
  const t = useMessages();

  return (
    <MessageActionButton
      label={t('forkChat')}
      icon={<Split size={metrics.iconSize.sm} color={colors.foregroundMuted} />}
      onPress={() => onFork(messageId)}
    />
  );
}

export interface MessageActionsProps {
  readonly message: ShellMessage;
  readonly onForkMessage?: (messageId: string) => void;
}

export function MessageActions({ message, onForkMessage }: MessageActionsProps) {
  const t = useMessages();
  const hasText = message.text.trim().length > 0;
  const copyLabel = t(message.role === 'assistant' ? COPY_TURN_MESSAGE : COPY_MESSAGE_MESSAGE);
  const onFork = message.role === 'assistant' ? onForkMessage : undefined;

  if (!hasText && onFork === undefined) return null;

  return (
    <View className="flex-row items-center gap-2">
      {hasText ? <MessageCopyAction text={message.text} label={copyLabel} /> : null}
      {onFork !== undefined ? <MessageForkAction messageId={message.id} onFork={onFork} /> : null}
    </View>
  );
}
