/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef:
 * packages/app/src/composer/input/input.tsx and packages/app/src/composer/input/presentation.tsx.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  TextInput,
  View,
  type NativeSyntheticEvent,
  type TextInputContentSizeChangeEventData,
  type TextStyle,
} from 'react-native';
import Maximize2 from 'lucide-react-native/icons/maximize-2';
import Minimize2 from 'lucide-react-native/icons/minimize-2';

import { useFontStyle } from '../../../theme/fonts';
import { useLayout } from '../../../environment';
import { useTheme } from '../../../theme';
import { metrics, type Colors } from '../../../tokens';
import { PressHighlight } from '../controls/button';
import { Text } from '../layout';
import { COMPOSER_FOCUS_HINT, useComposerFocusShortcut } from './composer-input-focus';
import { isComposerSubmitKey } from './composer-input-keys';
import { measureComposerInput } from './composer-input-measure';
import { useShellConversationWidth } from './shell-frame';
import { COMPOSER_INPUT_MIN_HEIGHT } from './composer-input-rails';

export const COMPOSER_PLACEHOLDER = 'Ask a question or describe what you want to learn…';

export interface ComposerInputProps {
  /** Programmatic accessible name; the composer has no separate visible form heading. */
  label: string;
  value: string;
  onChangeText: (value: string) => void;
  /** Enter submits on web and never runs while submission is unavailable (for example busy). */
  onSubmit?: () => void;
  submitEnabled?: boolean;
  placeholder?: string;
  autoFocus?: boolean;
  testID?: string;
  onFocusChange?: (focused: boolean) => void;
  expanded?: boolean;
  onEnterExpanded?: () => void;
  onExitExpanded?: () => void;
  focusRequest?: number;
}

export interface ComposerInputBounds {
  readonly minHeight: number;
  readonly maxHeight: number;
}

function buildComposerInputStyle(input: {
  readonly expanded: boolean;
  readonly bounds: ComposerInputBounds;
  readonly displayedHeight: number;
  readonly overflowing: boolean;
  readonly compact: boolean;
  readonly controlHeight: number;
  readonly colors: Colors;
  readonly font: ReturnType<typeof useFontStyle>;
}): TextStyle {
  const shared = {
    paddingHorizontal: 0,
    paddingVertical: 0,
    margin: 0,
    color: input.colors.foreground,
    ...input.font,
    textAlignVertical: 'top' as const,
  };
  if (input.expanded) return { ...shared, flex: 1, minHeight: 0 };
  return {
    ...shared,
    height: input.displayedHeight,
    minHeight: input.bounds.minHeight,
    maxHeight: input.bounds.maxHeight,
    paddingRight: input.compact ? input.controlHeight : 0,
    overflow: input.overflowing ? 'scroll' : 'hidden',
  };
}

function countRenderedLines(value: string, contentHeight: number, lineHeight: number): number {
  if (value.trim().length === 0) return 0;
  return Math.max(1, Math.ceil(contentHeight / lineHeight));
}

const COMPACT_MAX_HEIGHT = 160;
const WIDE_MAX_HEIGHT = 240;
const VIEWPORT_HEIGHT_RATIO = 0.4;

/**
 * Growth bounds derived once per layout: a multiline field grows with its text, then scrolls
 * internally, while the cap shrinks with the keyboard-safe height available to the workspace.
 */
export function resolveComposerInputBounds(input: {
  readonly availableHeight: number;
  readonly touch: boolean;
  readonly lineHeight: number;
}): ComposerInputBounds {
  const minHeight = input.touch
    ? COMPOSER_INPUT_MIN_HEIGHT.touch
    : COMPOSER_INPUT_MIN_HEIGHT.pointer;
  const available =
    Number.isFinite(input.availableHeight) && input.availableHeight > 0 ? input.availableHeight : 0;
  const preferredMax = input.touch ? COMPACT_MAX_HEIGHT : WIDE_MAX_HEIGHT;
  if (available === 0) return { minHeight, maxHeight: Math.max(minHeight, preferredMax) };
  const keyboardCap = Math.max(minHeight, Math.floor(available * VIEWPORT_HEIGHT_RATIO));
  return { minHeight, maxHeight: Math.max(minHeight, Math.min(preferredMax, keyboardCap)) };
}

/**
 * Dedicated multiline composer field: no inner frame, a programmatic label, an upper-right
 * focus hint on wide pointer layouts, and internal scrolling once the keyboard-safe cap is hit.
 */
export function ComposerInput({
  label,
  value,
  onChangeText,
  onSubmit,
  submitEnabled = false,
  placeholder = COMPOSER_PLACEHOLDER,
  autoFocus = false,
  testID,
  onFocusChange,
  expanded = false,
  onEnterExpanded,
  onExitExpanded,
  focusRequest,
}: ComposerInputProps) {
  const colors = useTheme();
  const layout = useLayout();
  const font = useFontStyle('prompt');
  const availableHeight =
    layout.height - layout.insets.top - layout.insets.bottom - layout.keyboardInset;
  const bounds = resolveComposerInputBounds({
    availableHeight,
    touch: layout.touch,
    lineHeight: font.lineHeight,
  });
  const [contentHeight, setContentHeight] = useState(bounds.minHeight);
  const [focused, setFocused] = useState(false);
  const inputRef = useRef<TextInput>(null);
  const displayedHeight = Math.min(
    bounds.maxHeight,
    Math.max(bounds.minHeight, Math.ceil(contentHeight)),
  );
  const overflowing = contentHeight > bounds.maxHeight;
  const renderedLines = countRenderedLines(value, contentHeight, font.lineHeight);
  const columnWidth = useShellConversationWidth() ?? layout.width;
  const showFocusHint =
    COMPOSER_FOCUS_HINT !== null &&
    !expanded &&
    !layout.touch &&
    !focused &&
    value.length === 0 &&
    columnWidth >= 500;
  const showExpand =
    layout.compact && !expanded && renderedLines > 2 && onEnterExpanded !== undefined;

  useComposerFocusShortcut(inputRef, expanded, onExitExpanded);

  useEffect(() => {
    if (value.length === 0) setContentHeight(bounds.minHeight);
  }, [bounds.minHeight, value.length]);

  useEffect(() => {
    if (!expanded) return undefined;
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [expanded]);

  useEffect(() => {
    if (focusRequest === undefined || focusRequest <= 0) return;
    inputRef.current?.focus();
  }, [focusRequest]);

  function measureWebInput(): void {
    const measured = measureComposerInput(inputRef.current);
    if (measured === null) return;
    setContentHeight((current) => (current === measured ? current : measured));
  }

  useLayoutEffect(() => {
    measureWebInput();
    // value and bounds are the inputs that change wrapped text height.
  }, [value, bounds.maxHeight, bounds.minHeight, font.fontFamily, font.fontSize]);

  function handleContentSizeChange(
    event: NativeSyntheticEvent<TextInputContentSizeChangeEventData>,
  ) {
    const height = event.nativeEvent.contentSize.height;
    if (!Number.isFinite(height) || height <= 0) return;
    setContentHeight((current) => (current === height ? current : height));
  }

  function handleKeyPress(event: Parameters<typeof isComposerSubmitKey>[0]): void {
    if (!submitEnabled || onSubmit === undefined) return;
    if (!isComposerSubmitKey(event)) return;
    event.preventDefault();
    onSubmit();
  }

  function handleFocus(next: boolean): void {
    setFocused(next);
    onFocusChange?.(next);
  }

  const inputStyle = buildComposerInputStyle({
    expanded,
    bounds,
    displayedHeight,
    overflowing,
    compact: layout.compact,
    controlHeight: layout.controlHeight,
    colors,
    font,
  });

  const textInput = (
    <TextInput
      ref={inputRef}
      accessibilityLabel={label}
      value={value}
      onChangeText={onChangeText}
      placeholder={layout.compact ? 'Ask a question…' : placeholder}
      placeholderTextColor={colors.foregroundMuted}
      multiline
      numberOfLines={1}
      autoFocus={autoFocus}
      onFocus={() => handleFocus(true)}
      onBlur={() => handleFocus(false)}
      onKeyPress={handleKeyPress}
      onContentSizeChange={handleContentSizeChange}
      onLayout={measureWebInput}
      scrollEnabled={overflowing || expanded}
      testID={testID}
      className={['w-full min-w-0 bg-transparent outline-none', expanded ? 'flex-1' : '']
        .join(' ')
        .trim()}
      style={inputStyle}
    />
  );

  if (expanded) {
    return (
      <View className="min-h-0 flex-1" testID="composer-fullscreen-input">
        <View className="flex-row justify-end">
          <PressHighlight
            onPress={onExitExpanded}
            accessibilityLabel="Exit fullscreen"
            className="items-center justify-center rounded-full border border-transparent"
            style={{ width: layout.controlHeight, height: layout.controlHeight }}
          >
            <Minimize2
              size={layout.touch ? metrics.iconSize.md : metrics.iconSize.sm}
              color={colors.foregroundMuted}
            />
          </PressHighlight>
        </View>
        {textInput}
      </View>
    );
  }

  return (
    <View className="relative w-full min-w-0 flex-row items-start">
      <View className="min-w-0 flex-1">{textInput}</View>
      {showFocusHint ? (
        <View pointerEvents="none" className="pl-2 pt-1">
          <Text variant="caption" muted>
            {COMPOSER_FOCUS_HINT}
          </Text>
        </View>
      ) : null}
      {showExpand ? (
        <PressHighlight
          onPress={onEnterExpanded}
          accessibilityLabel="Fullscreen"
          className="absolute right-0 top-0 items-center justify-center rounded-full border border-transparent"
          style={{ width: layout.controlHeight, height: layout.controlHeight }}
        >
          <Maximize2
            size={layout.touch ? metrics.iconSize.md : metrics.iconSize.sm}
            color={colors.foregroundMuted}
          />
        </PressHighlight>
      ) : null}
    </View>
  );
}
