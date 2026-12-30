/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef:
 * packages/app/src/components/ui/form-field.tsx, search-field.tsx and press-highlight.tsx.
 * Input and label styling contracts adapted from React Native Reusables
 * (https://github.com/founded-labs/react-native-reusables),
 * commit 7df9e76c65c6f866a0865aa2697635c162d3484f:
 * packages/registry/src/nativewind/components/ui/input.tsx and label.tsx.
 * Paseo portions: Apache License, Version 2.0. React Native Reusables portions:
 * Copyright (c) 2025 Founded Labs, MIT License. See THIRD_PARTY_NOTICES.md.
 */

import { InterfaceText as Text, useFontStyle } from '../../../theme/fonts';
import { useId, useState, type ReactNode, type Ref } from 'react';
import {
  TextInput,
  View,
  type StyleProp,
  type TextInputProps,
  type TextStyle,
  type ViewStyle,
} from 'react-native';
import { cva } from 'class-variance-authority';
import AlertCircle from 'lucide-react-native/icons/circle-alert';
import SearchIcon from 'lucide-react-native/icons/search';
import X from 'lucide-react-native/icons/x';

import { useLayout } from '../../../environment';
import { useLocalizeText } from '../../../messages';
import { useTheme } from '../../../theme';
import { metrics, spacing } from '../../../tokens';
import { PressHighlight } from './button';
import { AnimatedView, useControlMotion } from './control-motion';

export interface FieldInputHandle {
  focus(): void;
}

export interface FieldProps {
  label: string;
  value: string;
  onChangeText: (value: string) => void;
  error?: string | null;
  description?: string;
  compactLabel?: boolean;
  labelAccessory?: ReactNode;
  multiline?: boolean;
  secureTextEntry?: boolean;
  placeholder?: string;
  large?: boolean;
  autoFocus?: boolean;
  editable?: boolean;
  inputMode?: TextInputProps['inputMode'];
  keyboardType?: TextInputProps['keyboardType'];
  returnKeyType?: TextInputProps['returnKeyType'];
  onSubmitEditing?: () => void;
  onBlur?: () => void;
  maxLength?: number;
  onEscape?: () => void;
  autoCapitalize?: TextInputProps['autoCapitalize'];
  autoCorrect?: boolean;
  inputRef?: Ref<FieldInputHandle>;
  testID?: string;
}

export interface SearchInputHandle {
  focus(): void;
}

export interface SearchFieldProps extends Omit<FieldProps, 'multiline' | 'secureTextEntry'> {
  clearLabel?: string;
  inputRef?: Ref<SearchInputHandle>;
  /** Web key handler for menu-embedded search fields (arrows, Escape). */
  onKeyDown?: (event: { key: string; preventDefault(): void; stopPropagation(): void }) => void;
}

const fieldFrameVariants = cva('flex-row items-center gap-2 rounded-md border bg-surface1 px-3', {
  variants: {
    state: {
      rest: 'border-borderControl',
      focused: 'border-borderFocus',
      error: 'border-statusDanger',
    },
  },
  defaultVariants: {
    state: 'rest',
  },
});

const fieldLabelVariants = cva('text-label font-medium text-foreground');

const fieldErrorTextVariants = cva('flex-1 text-label text-statusDanger');

const inputVariants = cva(
  'min-w-0 flex-1 bg-transparent px-0 font-sans text-foreground outline-none',
  {
    variants: {
      size: {
        default: 'text-body',
        large: 'text-large',
      },
      multiline: {
        true: 'py-2',
        false: 'py-0',
      },
    },
    defaultVariants: {
      size: 'default',
      multiline: false,
    },
  },
);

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

function frameState(
  error: string | null | undefined,
  focused: boolean,
): 'error' | 'focused' | 'rest' {
  if (error) return 'error';
  if (focused) return 'focused';
  return 'rest';
}

function inputMinHeight(large: boolean, multiline: boolean): number | undefined {
  if (!multiline) return undefined;
  return large ? spacing[24] : spacing[20];
}

function inputStyle(large: boolean, multiline: boolean): TextStyle {
  return {
    flex: 1,
    minWidth: 0,
    alignSelf: multiline ? undefined : ('stretch' as const),
    minHeight: inputMinHeight(large, multiline),
    textAlignVertical: multiline ? ('top' as const) : ('center' as const),
  };
}

interface FieldFrameProps {
  label: string;
  description?: string;
  compactLabel?: boolean;
  labelAccessory?: ReactNode;
  error?: string | null;
  errorId: string;
  focused: boolean;
  minHeight: number;
  testID?: string;
  children: ReactNode;
}

function FieldFrame({
  label,
  description,
  compactLabel,
  labelAccessory,
  error,
  errorId,
  focused,
  minHeight,
  testID,
  children,
}: FieldFrameProps) {
  const colors = useTheme();
  const localize = useLocalizeText();
  const state = frameState(error, focused);
  const motionStyle = useControlMotion({
    hovered: state !== 'rest',
    properties: ['borderColor'],
  });
  let borderColor = colors.borderControl;
  if (state === 'error') borderColor = colors.statusDanger;
  else if (state === 'focused') borderColor = colors.borderFocus;
  const frameStyle: StyleProp<ViewStyle> = [
    { minHeight, borderColor },
    focused ? { boxShadow: `0 0 0 ${metrics.focusRingWidth}px ${colors.accent}` } : null,
  ];

  return (
    <View className="gap-2" testID={testID}>
      {!compactLabel && (
        <View className="gap-1">
          <View className="flex-row flex-wrap items-center justify-between gap-2">
            <Text className={fieldLabelVariants()}>{label}</Text>
            {labelAccessory ?? null}
          </View>
          {description ? (
            <Text className="text-caption text-foregroundMuted">{description}</Text>
          ) : null}
        </View>
      )}
      <AnimatedView className={fieldFrameVariants({ state })} style={[frameStyle, motionStyle]}>
        {children}
      </AnimatedView>
      {error ? (
        <View
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="flex-row items-start gap-2"
        >
          <View accessible={false} style={{ paddingTop: spacing[1] }}>
            <AlertCircle size={metrics.iconSize.sm} color={colors.statusDanger} />
          </View>
          <Text nativeID={errorId} className={fieldErrorTextVariants()}>
            {localize(error)}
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
  description,
  compactLabel,
  labelAccessory,
  multiline = false,
  secureTextEntry = false,
  placeholder,
  large = false,
  autoFocus = false,
  editable = true,
  inputMode,
  keyboardType,
  returnKeyType,
  onSubmitEditing,
  onBlur,
  maxLength,
  onEscape,
  autoCapitalize,
  autoCorrect,
  inputRef,
  testID,
}: FieldProps) {
  const colors = useTheme();
  const { controlHeight } = useLayout();
  const [focused, setFocused] = useState(false);
  const font = useFontStyle('interface', large ? 18 : 16, large ? 28 : 24);
  const errorId = `field-error-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;

  return (
    <FieldFrame
      label={label}
      description={description}
      compactLabel={compactLabel}
      labelAccessory={labelAccessory}
      error={error}
      errorId={errorId}
      focused={focused}
      minHeight={controlHeight}
      testID={testID}
    >
      <TextInput
        ref={inputRef as Ref<TextInput>}
        accessibilityLabel={label}
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor={colors.foregroundMuted}
        multiline={multiline && !secureTextEntry}
        secureTextEntry={secureTextEntry}
        editable={editable}
        inputMode={inputMode}
        keyboardType={keyboardType}
        returnKeyType={returnKeyType}
        onSubmitEditing={onSubmitEditing}
        autoCapitalize={secureTextEntry ? 'none' : autoCapitalize}
        autoComplete={secureTextEntry ? 'off' : undefined}
        autoCorrect={secureTextEntry ? false : autoCorrect}
        autoFocus={autoFocus}
        onFocus={() => setFocused(true)}
        onKeyPress={
          onEscape
            ? (event) => {
                if (event.nativeEvent.key === 'Escape') {
                  event.preventDefault();
                  event.stopPropagation();
                  onEscape();
                }
              }
            : undefined
        }
        maxLength={maxLength}
        onBlur={() => {
          setFocused(false);
          onBlur?.();
        }}
        className={inputVariants({ size: large ? 'large' : 'default', multiline })}
        style={[inputStyle(large, multiline), font]}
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
  description,
  compactLabel,
  labelAccessory,
  placeholder,
  large = false,
  clearLabel,
  testID,
  inputRef,
  onKeyDown,
}: SearchFieldProps) {
  const colors = useTheme();
  const { controlHeight, smallHeight } = useLayout();
  const [focused, setFocused] = useState(false);
  const font = useFontStyle('interface', large ? 18 : 16, large ? 28 : 24);
  const errorId = `search-error-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const iconSize = large ? metrics.iconSize.lg : metrics.iconSize.md;

  return (
    <FieldFrame
      label={label}
      description={description}
      compactLabel={compactLabel}
      labelAccessory={labelAccessory}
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
        autoCapitalize="none"
        autoCorrect={false}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        className={inputVariants({ size: large ? 'large' : 'default', multiline: false })}
        style={[inputStyle(large, false), font]}
        onKeyPress={
          onKeyDown
            ? (event) => {
                const raw = event as unknown as {
                  readonly key?: string;
                  readonly nativeEvent?: { readonly key?: string };
                  readonly preventDefault?: () => void;
                  readonly stopPropagation?: () => void;
                };
                onKeyDown({
                  key: raw.nativeEvent?.key ?? raw.key ?? '',
                  preventDefault: () => raw.preventDefault?.(),
                  stopPropagation: () => raw.stopPropagation?.(),
                });
              }
            : undefined
        }
        {...errorAccessibility(error, errorId)}
      />
      {value.length > 0 ? (
        <PressHighlight
          onPress={() => onChangeText('')}
          accessibilityLabel={clearLabel ?? `Clear ${label}`}
          className="items-center justify-center rounded-md"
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
