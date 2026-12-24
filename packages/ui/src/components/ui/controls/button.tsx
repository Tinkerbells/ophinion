/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { useState, type ReactNode, type Ref } from 'react';
import {
  ActivityIndicator,
  Pressable,
  Text,
  View,
  type AccessibilityRole,
  type AccessibilityState,
  type StyleProp,
  type ViewStyle,
} from 'react-native';

import { useLayout } from '../../../environment';
import { useTheme } from '../../../theme';

export type ButtonVariant = 'accent' | 'outline' | 'quiet';
export type ButtonSize = 'sm' | 'md';

const DISABLED_OPACITY = 0.5;
const FOCUS_RING_WIDTH = 2;

const BUTTON_VARIANT_CLASSES: Record<ButtonVariant, string> = {
  accent: 'border-accent bg-accent',
  outline: 'border-borderControl bg-transparent',
  quiet: 'border-transparent bg-transparent',
};

const BUTTON_TEXT_CLASSES: Record<ButtonVariant, string> = {
  accent: 'text-onAccent',
  outline: 'text-foreground',
  quiet: 'text-foregroundMuted',
};

const BUTTON_SIZE_CLASSES: Record<ButtonSize, string> = {
  sm: 'px-3',
  md: 'px-4',
};

const BUTTON_TEXT_SIZE_CLASSES: Record<ButtonSize, string> = {
  sm: 'text-label font-medium',
  md: 'text-body font-medium',
};

export interface PressHighlightProps {
  ref?: Ref<View>;
  children: ReactNode;
  onPress?: () => void;
  disabled?: boolean;
  busy?: boolean;
  accessibilityLabel?: string;
  accessibilityRole?: AccessibilityRole;
  accessibilityState?: AccessibilityState;
  accessibilityCurrent?: 'page' | 'step' | 'location' | 'date' | 'time' | 'true' | 'false';
  testID?: string;
  className?: string;
  style?: StyleProp<ViewStyle>;
  /** Applied while pressed. Defaults to a soft accent fill. */
  highlightStyle?: StyleProp<ViewStyle>;
  /** Applied while a pointer hovers the control. Defaults to a soft accent fill. */
  hoverStyle?: StyleProp<ViewStyle>;
  /** Applied while focused. Defaults to a focus border with an accent ring. */
  focusStyle?: StyleProp<ViewStyle>;
}

export function PressHighlight({
  ref,
  children,
  onPress,
  disabled = false,
  busy = false,
  accessibilityLabel,
  accessibilityRole,
  accessibilityState,
  accessibilityCurrent,
  testID,
  className,
  style,
  highlightStyle,
  hoverStyle,
  focusStyle,
}: PressHighlightProps) {
  const [pressed, setPressed] = useState(false);
  const colors = useTheme();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const inactive = disabled || busy;

  const defaultHoverStyle: ViewStyle = { backgroundColor: colors.accentSoft };
  const defaultHighlightStyle: ViewStyle = { backgroundColor: colors.accentSoft };
  const defaultFocusStyle: ViewStyle = {
    borderColor: colors.borderFocus,
    boxShadow: `0 0 0 ${FOCUS_RING_WIDTH}px ${colors.accent}`,
  };

  function handlePress() {
    if (!inactive) onPress?.();
  }

  return (
    <Pressable
      ref={ref}
      accessibilityRole={accessibilityRole ?? 'button'}
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ ...accessibilityState, disabled: inactive, busy }}
      aria-busy={busy || undefined}
      aria-disabled={inactive || undefined}
      aria-current={accessibilityCurrent}
      aria-expanded={accessibilityState?.expanded}
      disabled={inactive}
      onPress={handlePress}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      testID={testID}
      className={className}
      onPressIn={() => setPressed(true)}
      onPressOut={() => setPressed(false)}
      style={[
        style,
        hovered && !inactive ? (hoverStyle ?? defaultHoverStyle) : null,
        pressed && !inactive ? (highlightStyle ?? defaultHighlightStyle) : null,
        focused && !inactive ? (focusStyle ?? defaultFocusStyle) : null,
        disabled ? { opacity: DISABLED_OPACITY } : null,
      ]}
    >
      {children}
    </Pressable>
  );
}

export interface ButtonProps {
  ref?: Ref<View>;
  children: string;
  onPress: () => void;
  variant?: ButtonVariant;
  size?: ButtonSize;
  busy?: boolean;
  disabled?: boolean;
  icon?: ReactNode;
  testID?: string;
}

export function Button({
  ref,
  children,
  onPress,
  variant = 'accent',
  size = 'md',
  busy = false,
  disabled = false,
  icon,
  testID,
}: ButtonProps) {
  const colors = useTheme();
  const { controlHeight, smallHeight, touch } = useLayout();
  const minHeight = size === 'sm' ? smallHeight : controlHeight;
  const spinnerColor = variant === 'accent' ? colors.onAccent : colors.foreground;

  const variantStateStyles: Record<ButtonVariant, { hover: ViewStyle; pressed: ViewStyle }> = {
    accent: {
      hover: { opacity: 0.92 },
      pressed: { opacity: 0.84 },
    },
    outline: {
      hover: { backgroundColor: colors.accentSoft, borderColor: colors.borderFocus },
      pressed: { backgroundColor: colors.accentSoft, borderColor: colors.accent },
    },
    quiet: {
      hover: { backgroundColor: colors.accentSoft },
      pressed: { backgroundColor: colors.accentSoft, opacity: 0.85 },
    },
  };
  const stateStyles = variantStateStyles[variant];

  const className = [
    'flex-row items-center justify-center rounded-lg border',
    BUTTON_VARIANT_CLASSES[variant],
    BUTTON_SIZE_CLASSES[size],
  ].join(' ');
  const textClassName = [BUTTON_TEXT_SIZE_CLASSES[size], BUTTON_TEXT_CLASSES[variant]].join(' ');

  return (
    <PressHighlight
      ref={ref}
      onPress={onPress}
      busy={busy}
      disabled={disabled}
      accessibilityLabel={children}
      testID={testID}
      className={className}
      style={{ minHeight, minWidth: touch ? controlHeight : undefined }}
      hoverStyle={stateStyles.hover}
      highlightStyle={stateStyles.pressed}
    >
      <View
        className="flex-row items-center justify-center gap-2"
        style={busy ? { opacity: 0 } : undefined}
      >
        {icon ? (
          <View accessible={false} className="items-center justify-center">
            {icon}
          </View>
        ) : null}
        <Text className={textClassName}>{children}</Text>
      </View>
      {busy ? (
        <View
          accessible={false}
          pointerEvents="none"
          className="absolute inset-0 items-center justify-center"
        >
          <ActivityIndicator size="small" color={spinnerColor} />
        </View>
      ) : null}
    </PressHighlight>
  );
}

export interface IconButtonProps {
  ref?: Ref<View>;
  label: string;
  icon: ReactNode;
  onPress: () => void;
  disabled?: boolean;
  busy?: boolean;
  size?: ButtonSize;
}

export function IconButton({
  ref,
  label,
  icon,
  onPress,
  disabled = false,
  busy = false,
  size = 'md',
}: IconButtonProps) {
  const colors = useTheme();
  const { controlHeight, smallHeight } = useLayout();
  const side = size === 'sm' ? smallHeight : controlHeight;

  return (
    <PressHighlight
      ref={ref}
      onPress={onPress}
      busy={busy}
      disabled={disabled}
      accessibilityLabel={label}
      className="items-center justify-center rounded-lg border border-transparent"
      style={{ width: side, height: side }}
      hoverStyle={{ backgroundColor: colors.accentSoft }}
      highlightStyle={{ backgroundColor: colors.accentSoft, opacity: 0.85 }}
    >
      <View
        accessible={false}
        className="items-center justify-center"
        style={busy ? { opacity: 0 } : undefined}
      >
        {icon}
      </View>
      {busy ? (
        <View
          accessible={false}
          pointerEvents="none"
          className="absolute inset-0 items-center justify-center"
        >
          <ActivityIndicator size="small" color={colors.foreground} />
        </View>
      ) : null}
    </PressHighlight>
  );
}
