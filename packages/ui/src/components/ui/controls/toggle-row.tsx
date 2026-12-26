/*
 * Copyright (c) 2025 Founded Labs.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from React Native Reusables (https://github.com/founded-labs/react-native-reusables),
 * commit 7df9e76c65c6f866a0865aa2697635c162d3484f:
 * packages/registry/src/nativewind/components/ui/checkbox.tsx and switch.tsx.
 * React Native Reusables portions: MIT License. See THIRD_PARTY_NOTICES.md.
 */

import { InterfaceText as Text } from '../../../theme/fonts';
import { useState, type ReactNode } from 'react';
import { View, type PressableProps } from 'react-native';

import { useLayout } from '../../../environment';
import { useReducedMotion } from '../../../motion';
import { useTheme } from '../../../theme';
import { metrics, radii, spacing, type Colors } from '../../../tokens';
import { AnimatedPressable, useControlMotion } from './control-motion';
import { toggleDescriptionTextVariants, toggleLabelTextVariants } from './toggle-variants';

const DISABLED_OPACITY = 0.5;

interface WebKeyEvent {
  readonly key: string;
  preventDefault: () => void;
}

function keyboardProps(
  disabled: boolean,
  checked: boolean,
  onCheckedChange: (checked: boolean) => void,
): Partial<PressableProps> {
  if (typeof document === 'undefined') return {};
  return {
    tabIndex: disabled ? -1 : 0,
    onKeyDown: (event: WebKeyEvent) => {
      if (disabled) return;
      if (event.key === ' ' || event.key === 'Spacebar') {
        event.preventDefault();
        onCheckedChange(!checked);
      }
    },
  } as unknown as Partial<PressableProps>;
}

function rowLayoutStyle(controlHeight: number, align: 'start' | 'between') {
  return {
    width: '100%' as const,
    minHeight: controlHeight,
    borderRadius: radii.md,
    paddingHorizontal: spacing[1],
    gap: spacing[3],
    flexDirection: 'row' as const,
    alignItems: 'center' as const,
    justifyContent: align === 'between' ? ('space-between' as const) : ('flex-start' as const),
  };
}

function focusStyle(colors: Colors) {
  return {
    borderRadius: radii.md,
    boxShadow: `0 0 0 ${metrics.focusRingWidth}px ${colors.accent}`,
  };
}

export interface ToggleRowState {
  readonly pressed: boolean;
  readonly hovered: boolean;
  readonly focused: boolean;
  readonly reduced: boolean;
}

export interface ToggleRowProps {
  readonly role: 'checkbox' | 'switch';
  readonly checked: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
  readonly label: string;
  readonly description?: string;
  readonly disabled?: boolean;
  readonly testID?: string;
  readonly align: 'start' | 'between';
  readonly controlFirst?: boolean;
  readonly children: (state: ToggleRowState) => ReactNode;
}

export function ToggleRow({
  role,
  checked,
  onCheckedChange,
  label,
  description,
  disabled = false,
  testID,
  align,
  controlFirst = false,
  children,
}: ToggleRowProps) {
  const colors = useTheme();
  const { controlHeight } = useLayout();
  const reduced = useReducedMotion();
  const [pressed, setPressed] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const motionStyle = useControlMotion({ pressed, hovered, disabled });
  let rowBackground: string | null = null;
  if (pressed) rowBackground = colors.interactionPressed;
  else if (hovered) rowBackground = colors.surface2;

  function handlePress() {
    if (!disabled) onCheckedChange(!checked);
  }

  const labelBlock = (
    <View className="flex-1">
      <Text className={toggleLabelTextVariants()}>{label}</Text>
      {description ? <Text className={toggleDescriptionTextVariants()}>{description}</Text> : null}
    </View>
  );
  const control = children({ pressed, hovered, focused, reduced });

  return (
    <AnimatedPressable
      accessibilityRole={role}
      accessibilityLabel={label}
      accessibilityHint={description}
      accessibilityState={{ checked, disabled }}
      aria-checked={checked}
      aria-disabled={disabled || undefined}
      disabled={disabled}
      onPress={handlePress}
      onPressIn={() => setPressed(true)}
      onPressOut={() => setPressed(false)}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      testID={testID}
      {...keyboardProps(disabled, checked, onCheckedChange)}
      className="w-full outline-none"
      style={[
        rowLayoutStyle(controlHeight, align),
        rowBackground ? { backgroundColor: rowBackground } : null,
        focused && !disabled ? focusStyle(colors) : null,
        disabled ? { opacity: DISABLED_OPACITY } : null,
        motionStyle,
      ]}
    >
      {controlFirst ? (
        <>
          {control}
          {labelBlock}
        </>
      ) : (
        <>
          {labelBlock}
          {control}
        </>
      )}
    </AnimatedPressable>
  );
}
