// New file (not derived from Paseo): session composer built from public design-system controls.

import type { ReactNode } from 'react';
import { View } from 'react-native';
import Send from 'lucide-react-native/icons/send';
import Square from 'lucide-react-native/icons/square';

import { useTheme } from '../../../theme';
import { metrics, spacing } from '../../../tokens';
import { Button } from '../controls/button';
import { Field } from '../controls/field';
import { Alert } from '../feedback';
import { Text } from '../layout';

export interface ComposerProps {
  draft: string;
  onDraftChange: (value: string) => void;
  onSend: () => void;
  onStop: () => void;
  onRetrySend?: () => void;
  busy: boolean;
  canSend: boolean;
  disabledReason?: string | null;
  onConfigure?: () => void;
  modelSelector?: ReactNode;
  autoFocus?: boolean;
  failureMessage?: string | null;
}

function safeText(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export function Composer({
  draft,
  onDraftChange,
  onSend,
  onStop,
  onRetrySend,
  busy,
  canSend,
  disabledReason,
  onConfigure,
  modelSelector,
  autoFocus = false,
  failureMessage,
}: ComposerProps) {
  const colors = useTheme();
  const reason = safeText(disabledReason);
  const failure = safeText(failureMessage);
  const sendDisabled = !canSend || busy || draft.trim().length === 0;

  function handleSend() {
    if (sendDisabled) return;
    onSend();
  }

  return (
    <View className="gap-3 border-t border-border bg-surface0 px-4 py-3">
      {failure ? (
        <View className="gap-2">
          <Alert title="Message not sent" message={failure} />
          {onRetrySend ? (
            <View className="items-start">
              <Button variant="outline" size="sm" onPress={onRetrySend} disabled={sendDisabled}>
                Try sending again
              </Button>
            </View>
          ) : null}
        </View>
      ) : null}
      <Field
        label="Message"
        value={draft}
        onChangeText={onDraftChange}
        multiline
        autoFocus={autoFocus}
        placeholder="Write a message"
      />
      {reason || onConfigure ? (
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
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        <View className="min-w-0 grow shrink" style={{ flexBasis: spacing[24] * 2 }}>
          {modelSelector}
        </View>
        <View className="flex-row items-center gap-2">
          {busy ? (
            <Button
              variant="outline"
              onPress={onStop}
              icon={<Square size={metrics.iconSize.sm} color={colors.foreground} />}
            >
              Stop
            </Button>
          ) : null}
          <Button
            onPress={handleSend}
            disabled={sendDisabled}
            icon={<Send size={metrics.iconSize.sm} color={colors.onAccent} />}
          >
            Send
          </Button>
        </View>
      </View>
    </View>
  );
}
