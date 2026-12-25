// New file (not derived from Paseo or T3 Code): shared disclosure primitive composed from the
// Ophinion layout and control layers.

import type { ReactNode } from 'react';
import { View } from 'react-native';
import ChevronDown from 'lucide-react-native/icons/chevron-down';
import ChevronRight from 'lucide-react-native/icons/chevron-right';

import { useLayout } from '../../../environment';
import { useTheme } from '../../../theme';
import { metrics } from '../../../tokens';
import { Stack, Text } from '../layout';
import { PressHighlight } from './button';

const VISUALLY_HIDDEN_STATUS_STYLE = {
  position: 'absolute' as const,
  width: 1,
  height: 1,
  overflow: 'hidden' as const,
  opacity: 0,
};

export interface DisclosureProps {
  readonly label: string;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  /**
   * Coarse accessible state announced politely only when it changes. Never pass streaming
   * content here; the region must stay stable between turn state transitions.
   */
  readonly statusLabel?: string;
  /** Marks the disclosure as in progress for assistive technology and the leading indicator. */
  readonly active?: boolean;
  readonly disabled?: boolean;
  readonly testID?: string;
  readonly children?: ReactNode;
}

/**
 * Shared accessible disclosure row. The trigger is a semantic button with expanded and busy
 * state; the content remains a plain readable region and is never a live region.
 */
export function Disclosure({
  label,
  expanded,
  onToggle,
  statusLabel,
  active = false,
  disabled = false,
  testID,
  children,
}: DisclosureProps) {
  const colors = useTheme();
  const { compact, controlHeight } = useLayout();

  return (
    <View
      className="w-full overflow-hidden rounded-lg border border-border bg-surface1"
      testID={testID === undefined ? undefined : `${testID}-root`}
    >
      {statusLabel === undefined ? null : (
        <View
          accessible
          role="status"
          aria-label={statusLabel}
          aria-live="polite"
          accessibilityLiveRegion="polite"
          style={VISUALLY_HIDDEN_STATUS_STYLE}
        >
          <Text variant="caption">{statusLabel}</Text>
        </View>
      )}
      <PressHighlight
        onPress={onToggle}
        disabled={disabled}
        accessibilityLabel={label}
        accessibilityState={{ expanded, ...(active ? { busy: true } : {}) }}
        testID={testID}
        className="w-full flex-row items-center justify-between gap-2 px-3"
        style={{ minHeight: controlHeight }}
        pressScale={0.99}
      >
        <View className="min-w-0 flex-1 flex-row items-center gap-2">
          {active ? (
            <View
              accessible={false}
              aria-hidden
              className="h-2 w-2 shrink-0 rounded-full bg-accent"
            />
          ) : null}
          <Text variant="label" muted={!expanded && !active}>
            {label}
          </Text>
        </View>
        <View accessible={false} className="shrink-0 items-center justify-center">
          {expanded ? (
            <ChevronDown size={metrics.iconSize.sm} color={colors.foregroundMuted} />
          ) : (
            <ChevronRight size={metrics.iconSize.sm} color={colors.foregroundMuted} />
          )}
        </View>
      </PressHighlight>
      {expanded ? (
        <View
          className={['border-t border-border', compact ? 'px-3 pb-3 pt-3' : 'px-4 pb-4 pt-4'].join(
            ' ',
          )}
        >
          <Stack gap={2}>{children}</Stack>
        </View>
      ) : null}
    </View>
  );
}
