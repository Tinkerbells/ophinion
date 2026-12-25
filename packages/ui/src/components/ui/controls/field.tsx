/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { useId, useState, type ReactNode, type Ref } from 'react';
import {
  Text,
  TextInput,
  View,
  type StyleProp,
  type TextInputProps,
  type ViewStyle,
} from 'react-native';
import AlertCircle from 'lucide-react-native/icons/circle-alert';
import SearchIcon from 'lucide-react-native/icons/search';
import X from 'lucide-react-native/icons/x';

import { useLayout } from '../../../environment';
import { useTheme } from '../../../theme';
import { metrics, spacing, typography, type Colors } from '../../../tokens';
import { PressHighlight } from './button';

export interface FieldProps {
  label: string;
  value: string;
  onChangeText: (value: string) => void;
  error?: string | null;
  multiline?: boolean;
  secureTextEntry?: boolean;
  placeholder?: string;
  large?: boolean;
  autoFocus?: boolean;
  testID?: string;
}

export interface SearchInputHandle {
  focus(): void;
}

export interface SearchFieldProps extends Omit<FieldProps, 'multiline' | 'secureTextEntry'> {
  clearLabel?: string;
  inputRef?: Ref<SearchInputHandle>;
}

function borderClass(error: string | null | undefined, focused: boolean): string {
  if (error) return 'border-statusDanger';
  return focused ? 'border-borderFocus' : 'border-borderControl';
}

function errorAccessibility(
  error: string | null | undefined,
  errorId: string,
): Partial<TextInputProps> {
  if (!error) return {};
  return {
    accessibilityHint: error,
    'aria-invalid': true,
    'aria-describedby': errorId,
  } as unknown as Partial<TextInputProps>;
}

function inputMinHeight(large: boolean, multiline: boolean): number | undefined {
  if (!multiline) return undefined;
  return large ? spacing[24] : spacing[20];
}

function inputStyle(colors: Colors, large: boolean, multiline: boolean) {
  return {
    flex: 1,
    minWidth: 0,
    paddingHorizontal: 0,
    paddingVertical: multiline ? spacing[2] : 0,
    alignSelf: multiline ? undefined : ('stretch' as const),
    color: colors.foreground,
    fontFamily: typography.fontFamily.sans,
    fontSize: large ? typography.fontSize.bodyLarge : typography.fontSize.body,
    lineHeight: large ? typography.lineHeight.bodyLarge : typography.lineHeight.body,
    minHeight: inputMinHeight(large, multiline),
    textAlignVertical: multiline ? ('top' as const) : ('center' as const),
  };
}

interface FieldFrameProps {
  label: string;
  error?: string | null;
  errorId: string;
  focused: boolean;
  minHeight: number;
  testID?: string;
  children: ReactNode;
}

function FieldFrame({
  label,
  error,
  errorId,
  focused,
  minHeight,
  testID,
  children,
}: FieldFrameProps) {
  const colors = useTheme();
  const frameStyle: StyleProp<ViewStyle> = [
    { minHeight },
    focused ? { boxShadow: `0 0 0 ${metrics.focusRingWidth}px ${colors.accent}` } : null,
  ];

  return (
    <View className="gap-2" testID={testID}>
      <Text
        className="font-medium text-foreground"
        style={{
          fontSize: typography.fontSize.label,
          lineHeight: typography.lineHeight.label,
        }}
      >
        {label}
      </Text>
      <View
        className={[
          'flex-row items-center gap-2 rounded-md border bg-surface1 px-3',
          borderClass(error, focused),
        ].join(' ')}
        style={frameStyle}
      >
        {children}
      </View>
      {error ? (
        <View
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="flex-row items-start gap-2"
        >
          <View accessible={false} style={{ paddingTop: spacing[1] }}>
            <AlertCircle size={metrics.iconSize.sm} color={colors.statusDanger} />
          </View>
          <Text
            nativeID={errorId}
            className="flex-1 text-statusDanger"
            style={{
              fontSize: typography.fontSize.label,
              lineHeight: typography.lineHeight.label,
            }}
          >
            {error}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

export function Field({
  label,
  value,
  onChangeText,
  error = null,
  multiline = false,
  secureTextEntry = false,
  placeholder,
  large = false,
  autoFocus = false,
  testID,
}: FieldProps) {
  const colors = useTheme();
  const { controlHeight } = useLayout();
  const [focused, setFocused] = useState(false);
  const errorId = `field-error-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;

  return (
    <FieldFrame
      label={label}
      error={error}
      errorId={errorId}
      focused={focused}
      minHeight={controlHeight}
      testID={testID}
    >
      <TextInput
        accessibilityLabel={label}
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor={colors.foregroundMuted}
        multiline={multiline && !secureTextEntry}
        secureTextEntry={secureTextEntry}
        autoCapitalize={secureTextEntry ? 'none' : undefined}
        autoComplete={secureTextEntry ? 'off' : undefined}
        autoCorrect={secureTextEntry ? false : undefined}
        autoFocus={autoFocus}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        className="flex-1 bg-transparent outline-none"
        style={inputStyle(colors, large, multiline)}
        {...errorAccessibility(error, errorId)}
      />
    </FieldFrame>
  );
}

export function SearchField({
  label,
  value,
  onChangeText,
  error = null,
  placeholder,
  large = false,
  clearLabel,
  testID,
  inputRef,
}: SearchFieldProps) {
  const colors = useTheme();
  const { controlHeight, smallHeight } = useLayout();
  const [focused, setFocused] = useState(false);
  const errorId = `search-error-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const iconSize = large ? metrics.iconSize.lg : metrics.iconSize.md;

  return (
    <FieldFrame
      label={label}
      error={error}
      errorId={errorId}
      focused={focused}
      minHeight={controlHeight}
      testID={testID}
    >
      <View accessible={false} className="items-center justify-center">
        <SearchIcon size={iconSize} color={colors.foregroundMuted} />
      </View>
      <TextInput
        ref={inputRef as Ref<TextInput>}
        accessibilityLabel={label}
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor={colors.foregroundMuted}
        returnKeyType="search"
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        className="flex-1 bg-transparent outline-none"
        style={inputStyle(colors, large, false)}
        {...errorAccessibility(error, errorId)}
      />
      {value.length > 0 ? (
        <PressHighlight
          onPress={() => onChangeText('')}
          accessibilityLabel={clearLabel ?? `Clear ${label}`}
          className="items-center justify-center rounded-sm"
          style={{ width: smallHeight, height: smallHeight }}
        >
          <X
            size={large ? metrics.iconSize.md : metrics.iconSize.sm}
            color={colors.foregroundMuted}
          />
        </PressHighlight>
      ) : null}
    </FieldFrame>
  );
}
