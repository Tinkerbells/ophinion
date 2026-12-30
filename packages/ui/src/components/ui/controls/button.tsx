/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef:
 * packages/app/src/components/ui/button.tsx, press-highlight.tsx and control-size.tsx.
 * Variant and size class conventions adapted from React Native Reusables
 * (https://github.com/founded-labs/react-native-reusables),
 * commit 7df9e76c65c6f866a0865aa2697635c162d3484f:
 * packages/registry/src/nativewind/components/ui/button.tsx.
 * Paseo portions: Apache License, Version 2.0. React Native Reusables portions:
 * Copyright (c) 2025 Founded Labs, MIT License. See THIRD_PARTY_NOTICES.md.
 */

import { InterfaceText as Text } from '../../../theme/fonts';
import { useState, type ReactNode, type Ref } from 'react';
import {
  ActivityIndicator,
  View,
  type AccessibilityRole,
  type AccessibilityState,
  type Role,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { cva } from 'class-variance-authority';

import { useLayout } from '../../../environment';
import { useReducedMotion } from '../../../motion';
import { useTheme } from '../../../theme';
import { AnimatedPressable, useControlMotion } from './control-motion';
import { ControlHint } from './control-hint';

export type ButtonVariant = 'accent' | 'outline' | 'quiet';
export type ButtonSize = 'sm' | 'md';

const DISABLED_OPACITY = 0.5;
const FOCUS_RING_WIDTH = 2;
const DEFAULT_PRESS_SCALE = 0.97;
const ICON_PRESS_SCALE = 0.95;
const BUSY_CUE_SIZE = 16;

const buttonVariants = cva(
  'flex-row shrink-0 items-center justify-center gap-2 rounded-md border',
  {
    variants: {
      variant: {
        accent: 'border-accent bg-accent',
        outline: 'border-borderControl bg-transparent',
        quiet: 'border-transparent bg-transparent',
      },
      size: {
        sm: 'px-3',
        md: 'px-4',
      },
    },
    defaultVariants: {
      variant: 'accent',
      size: 'md',
    },
  },
);

const buttonTextVariants = cva('text-label font-medium', {
  variants: {
    variant: {
      accent: 'text-onAccent',
      outline: 'text-foreground',
      quiet: 'text-foregroundMuted',
    },
  },
  defaultVariants: {
    variant: 'accent',
  },
});

const iconButtonClassName = 'items-center justify-center rounded-md border border-transparent';

function resolveOverrideStyle(
  active: boolean,
  override: StyleProp<ViewStyle> | null | undefined,
  fallback: ViewStyle,
): StyleProp<ViewStyle> | null {
  if (!active) return null;
  return override === undefined ? fallback : override;
}

function resolveStateClassName(input: {
  readonly inactive: boolean;
  readonly pressed: boolean;
  readonly hovered: boolean;
  readonly focused: boolean;
  readonly pressedClassName?: string;
  readonly hoverClassName?: string;
  readonly focusClassName?: string;
}): string {
  const { inactive, pressed, hovered, focused } = input;
  if (inactive) return '';
  let stateClassName = '';
  if (pressed && input.pressedClassName) stateClassName = input.pressedClassName;
  else if (hovered && input.hoverClassName) stateClassName = input.hoverClassName;
  if (focused && input.focusClassName) {
    stateClassName = [stateClassName, input.focusClassName].filter(Boolean).join(' ');
  }
  return stateClassName;
}

export interface PressHighlightProps {
  ref?: Ref<View>;
  children: ReactNode;
  onPress?: () => void;
  disabled?: boolean;
  busy?: boolean;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  tooltip?: string;
  accessibilityRole?: AccessibilityRole;
  role?: Role;
  ariaSelected?: boolean;
  accessibilityState?: AccessibilityState;
  accessibilityCurrent?: 'page' | 'step' | 'location' | 'date' | 'time' | 'true' | 'false';
  testID?: string;
  className?: string;
  /** Class applied while pressed; pair with `highlightStyle={null}` to use it alone. */
  pressedClassName?: string;
  /** Class applied while a pointer hovers the control. */
  hoverClassName?: string;
  /** Class applied while focused. */
  focusClassName?: string;
  style?: StyleProp<ViewStyle>;
  /** Applied while pressed. Defaults to a pressed interaction fill; `null` disables it. */
  highlightStyle?: StyleProp<ViewStyle> | null;
  /** Applied while a pointer hovers the control. Defaults to a raised neutral fill; `null` disables it. */
  hoverStyle?: StyleProp<ViewStyle> | null;
  /** Applied while focused. Defaults to a focus border with an accent ring; `null` disables it. */
  focusStyle?: StyleProp<ViewStyle> | null;
  /** Scale applied while pressed; `1` disables the press dip. */
  pressScale?: number;
}

interface BusyIndicatorProps {
  readonly color: string;
  readonly reduced: boolean;
}

function BusyIndicator({ color, reduced }: BusyIndicatorProps) {
  if (!reduced) return <ActivityIndicator size="small" color={color} />;
  return (
    <View
      accessible={false}
      pointerEvents="none"
      style={{
        width: BUSY_CUE_SIZE,
        height: BUSY_CUE_SIZE,
        borderRadius: BUSY_CUE_SIZE / 2,
        borderWidth: 2,
        borderColor: color,
        borderRightColor: 'transparent',
      }}
    />
  );
}

export function PressHighlight({
  ref,
  children,
  onPress,
  disabled = false,
  busy = false,
  accessibilityLabel,
  accessibilityHint,
  tooltip,
  accessibilityRole,
  role,
  ariaSelected,
  accessibilityState,
  accessibilityCurrent,
  testID,
  className,
  pressedClassName,
  hoverClassName,
  focusClassName,
  style,
  highlightStyle,
  hoverStyle,
  focusStyle,
  pressScale = DEFAULT_PRESS_SCALE,
}: PressHighlightProps) {
  const [pressed, setPressed] = useState(false);
  const colors = useTheme();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const inactive = disabled || busy;
  const busyState = busy || accessibilityState?.busy === true;
  const motionStyle = useControlMotion({
    pressed: pressed && !inactive,
    hovered: hovered && !inactive,
    disabled: inactive,
    pressScale,
  });

  const defaultHoverStyle: ViewStyle = { backgroundColor: colors.surface2 };
  const defaultHighlightStyle: ViewStyle = { backgroundColor: colors.interactionPressed };
  const defaultFocusStyle: ViewStyle = {
    borderColor: colors.borderFocus,
    boxShadow: `0 0 0 ${FOCUS_RING_WIDTH}px ${colors.accent}`,
  };
  // Pressed wins over hover so a single background class is active at a time.
  const stateClassName = resolveStateClassName({
    inactive,
    pressed,
    hovered,
    focused,
    pressedClassName,
    hoverClassName,
    focusClassName,
  });
  const resolvedClassName = ['outline-none', className, stateClassName]
    .filter((value): value is string => Boolean(value))
    .join(' ');

  const [anchor, setAnchor] = useState<unknown>(null);
  function handlePress() {
    if (!inactive) onPress?.();
  }

  return (
    <>
      <AnimatedPressable
        ref={ref}
        accessibilityRole={accessibilityRole ?? 'button'}
        role={role}
        accessibilityLabel={accessibilityLabel}
        accessibilityHint={accessibilityHint}
        accessibilityState={{ ...accessibilityState, disabled: inactive, busy: busyState }}
        aria-selected={ariaSelected}
        aria-busy={busyState || undefined}
        aria-disabled={inactive || undefined}
        aria-current={accessibilityCurrent}
        aria-expanded={accessibilityState?.expanded}
        disabled={inactive}
        onPress={handlePress}
        onHoverIn={(event) => {
          setHovered(true);
          if (tooltip) setAnchor(event.currentTarget);
        }}
        onHoverOut={() => setHovered(false)}
        onFocus={(event) => {
          setFocused(true);
          if (tooltip) setAnchor(event.currentTarget);
        }}
        onBlur={() => setFocused(false)}
        testID={testID}
        className={resolvedClassName}
        onPressIn={() => setPressed(true)}
        onPressOut={() => setPressed(false)}
        style={[
          style,
          resolveOverrideStyle(hovered && !inactive, hoverStyle, defaultHoverStyle),
          resolveOverrideStyle(pressed && !inactive, highlightStyle, defaultHighlightStyle),
          resolveOverrideStyle(focused && !inactive, focusStyle, defaultFocusStyle),
          disabled ? { opacity: DISABLED_OPACITY } : null,
          motionStyle,
        ]}
      >
        {children}
      </AnimatedPressable>
      {tooltip && anchor != null && (hovered || focused) && !pressed && !inactive ? (
        <ControlHint anchor={anchor} text={tooltip} />
      ) : null}
    </>
  );
}

export interface ButtonProps {
  hint?: string;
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
  hint,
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
  const reduced = useReducedMotion();

  const variantStateStyles: Record<ButtonVariant, { hover: ViewStyle; pressed: ViewStyle }> = {
    accent: {
      hover: { opacity: 0.92 },
      pressed: { opacity: 0.84 },
    },
    outline: {
      hover: { backgroundColor: colors.surface2 },
      pressed: { backgroundColor: colors.interactionPressed },
    },
    quiet: {
      hover: { backgroundColor: colors.surface2 },
      pressed: { backgroundColor: colors.interactionPressed },
    },
  };
  const stateStyles = variantStateStyles[variant];

  return (
    <PressHighlight
      ref={ref}
      onPress={onPress}
      busy={busy}
      disabled={disabled}
      accessibilityLabel={children}
      tooltip={hint}
      accessibilityHint={hint}
      testID={testID}
      className={buttonVariants({ variant, size })}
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
        <Text className={buttonTextVariants({ variant })}>{children}</Text>
      </View>
      {busy ? (
        <View
          accessible={false}
          pointerEvents="none"
          className="absolute inset-0 items-center justify-center"
        >
          <BusyIndicator color={spinnerColor} reduced={reduced} />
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
  const reduced = useReducedMotion();

  return (
    <PressHighlight
      ref={ref}
      onPress={onPress}
      busy={busy}
      disabled={disabled}
      accessibilityLabel={label}
      tooltip={label}
      className={iconButtonClassName}
      style={{ width: side, height: side }}
      pressScale={ICON_PRESS_SCALE}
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
          <BusyIndicator color={colors.foreground} reduced={reduced} />
        </View>
      ) : null}
    </PressHighlight>
  );
}
