/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef:
 * packages/app/src/components/ui/combobox.tsx, packages/app/src/components/ui/combobox-trigger.tsx,
 * packages/app/src/composer/agent-controls/model-sheet.tsx and
 * packages/app/src/composer/agent-controls/composer-control.tsx;
 * searchable grouped picker behavior adapted from packages/app/src/provider-selection/model-catalog.ts,
 * packages/app/src/provider-selection/provider-selection.ts and
 * packages/app/src/provider-settings/internal/provider-models.tsx.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Pressable,
  ScrollView,
  View,
  type LayoutChangeEvent,
  type ViewProps,
  type ViewStyle,
} from 'react-native';
import Check from 'lucide-react-native/icons/check';
import { useLayout } from '../../../environment';
import { useMessages } from '../../../messages';
import { useTheme } from '../../../theme';
import { metrics, spacing } from '../../../tokens';
import { AnimatedView } from '../controls/control-motion';
import { SearchField } from '../controls/field';
import { StatusBadge } from '../feedback';
import { useSurfaceMotion } from './surface-motion';
import { Text } from '../layout';
import { AdaptiveModalSheet } from '../overlays';
import { filterMenuOptions, type AnchoredMenuOptions } from './anchored-menu-model';
import { anchoredMenuUsesPortal, AnchoredMenuPopover } from './anchored-menu-popover';

export type { AnchoredMenuOption } from './anchored-menu-model';

export interface AnchoredMenuProps {
  open: boolean;
  onClose: () => void;
  trigger: ReactNode;
  label: string;
  options: AnchoredMenuOptions;
  value?: string;
  onSelect(value: string): void;
  /** Extra controls rendered above the primary list when the adaptive sheet is used. */
  sheetExtra?: ReactNode;
  searchAction?: ReactNode;
  /** Shows a search field over label, description and group text. */
  searchable?: boolean;
  searchLabel?: string;
  searchPlaceholder?: string;
  emptyMessage?: string;
  /** Fills the trigger host width, for form selects rather than toolbar triggers. */
  fullWidth?: boolean;
  /** Horizontal padding and border between the trigger host and its fullWidth field frame. */
  fullWidthInset?: number;
}
type KeyEvent = { key: string; preventDefault(): void; stopPropagation(): void };
type FocusableNode = { focus?: () => void };
type MenuOptions = AnchoredMenuOptions;
const MENU_MIN_WIDTH = 220,
  MENU_MAX_WIDTH = 340,
  MENU_MAX_HEIGHT = 320;
const firstEnabled = (options: MenuOptions) => options.findIndex((o) => !o.disabled);
const lastEnabled = (options: MenuOptions) => options.findLastIndex((o) => !o.disabled);
function focusOption(node: unknown): void {
  if (node === null || typeof node !== 'object') return;
  const focus = (node as FocusableNode).focus;
  if (typeof focus === 'function') focus.call(node);
}
function initialFocus(options: MenuOptions, value: string | undefined): number {
  const selected = options.findIndex((option) => option.value === value && !option.disabled);
  return selected >= 0 ? selected : firstEnabled(options);
}
function nextEnabled(options: MenuOptions, from: number, step: 1 | -1): number {
  for (let count = 0; count < options.length; count += 1) {
    const index = (from + step * (count + 1) + options.length * (count + 1)) % options.length;
    if (!options[index]?.disabled) return index;
  }
  return -1;
}
function moveFocus(options: MenuOptions, key: string, current: number): number {
  if (key === 'Home') return firstEnabled(options);
  if (key === 'End') return lastEnabled(options);
  if (key === 'ArrowDown') {
    return nextEnabled(options, current < 0 ? lastEnabled(options) : current, 1);
  }
  if (key === 'ArrowUp') {
    return nextEnabled(options, current < 0 ? firstEnabled(options) : current, -1);
  }
  return -1;
}
function restoreOpener(opener: HTMLElement | null): void {
  if (opener === null || !opener.isConnected) return;
  if (opener.hasAttribute('disabled') || opener.getAttribute('aria-disabled') === 'true') return;
  if (opener.closest('dialog:not([open])') !== null) return;
  opener.focus({ preventScroll: true });
}
/** Keyboard overlap constrains available space; only compact layouts use a sheet. */
// eslint-disable-next-line sonarjs/cognitive-complexity -- dropdown and sheet share one picker
export function AnchoredMenu(props: AnchoredMenuProps) {
  const {
    open,
    onClose,
    trigger,
    label,
    options,
    value,
    onSelect,
    sheetExtra,
    searchable = false,
    searchLabel,
    searchPlaceholder,
    emptyMessage,
    fullWidth = false,
    fullWidthInset = 0,
  } = props;
  const t = useMessages();
  const layout = useLayout();
  const { compact, controlHeight, height: viewportHeight, insets, keyboardInset, width } = layout;
  const colors = useTheme();
  const useSheet = compact;
  const dropdown = useSurfaceMotion(open && !useSheet);
  const rootRef = useRef<View>(null);
  const menuRef = useRef<View>(null);
  const triggerHostRef = useRef<View>(null);
  const optionRefs = useRef<Array<FocusableNode | null>>([]);
  const [openUpward, setOpenUpward] = useState(true);
  const [offset, setOffset] = useState(0);
  const [maxMenuHeight, setMaxMenuHeight] = useState(MENU_MAX_HEIGHT);
  const openerRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [anchor, setAnchor] = useState({ width: 0, height: 0 });
  const [popoverOrigin, setPopoverOrigin] = useState({ x: 0, y: 0, height: 0 });
  const fieldInset = fullWidth ? fullWidthInset : 0;
  const triggerWidth = Math.min(Math.max(anchor.width, MENU_MIN_WIDTH), MENU_MAX_WIDTH);
  const popoverWidth = searchable ? MENU_MAX_WIDTH : triggerWidth;
  const preferredMenuWidth = fullWidth
    ? Math.max(anchor.width + 2 * fieldInset, MENU_MIN_WIDTH)
    : popoverWidth;
  const menuWidth = Math.min(preferredMenuWidth, width - insets.left - insets.right - spacing[4]);
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null);
  const [keyboardFocus, setKeyboardFocus] = useState(false);
  const [query, setQuery] = useState('');
  const visibleOptions = useMemo(
    () => (searchable ? filterMenuOptions(options, query) : options),
    [searchable, options, query],
  );
  const resolvedSearchLabel =
    searchLabel ?? t('anchoredMenuSearch', { label: label.toLowerCase() });
  const resolvedEmptyMessage = emptyMessage ?? t('anchoredMenuNoMatches');
  useEffect(() => {
    if (!open) setQuery('');
  }, [open]);
  useEffect(() => {
    setFocusedIndex(null);
  }, [query]);
  function handleRootFocus(): void {
    if (open || typeof document === 'undefined') return;
    if (document.activeElement instanceof HTMLElement) openerRef.current = document.activeElement;
  }
  function handleLayout(event: LayoutChangeEvent): void {
    const { width: nextWidth, height: nextHeight } = event.nativeEvent.layout;
    setAnchor((current) =>
      current.width === nextWidth && current.height === nextHeight
        ? current
        : { width: nextWidth, height: nextHeight },
    );
  }
  function currentIndex(): number {
    if (focusedIndex !== null && !visibleOptions[focusedIndex]?.disabled) return focusedIndex;
    return initialFocus(visibleOptions, value);
  }
  function focusIndex(index: number): void {
    if (index < 0 || visibleOptions[index]?.disabled) return;
    setFocusedIndex(index);
    focusOption(optionRefs.current[index]);
  }
  function choose(index: number): void {
    const option = visibleOptions[index];
    if (!option || option.disabled) return;
    onSelect(option.value);
    onClose();
  }
  function handleKeyDown(event: KeyEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === ' ' || event.key === 'Spacebar') {
      event.preventDefault();
      const index = currentIndex();
      if (index >= 0) choose(index);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      const index = currentIndex();
      if (index >= 0) choose(index);
      return;
    }
    const next = moveFocus(visibleOptions, event.key, currentIndex());
    if (next >= 0) {
      event.preventDefault();
      setKeyboardFocus(true);
      focusIndex(next);
    }
  }
  function handleSearchKeyDown(event: KeyEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const first = currentIndex();
      let index = first;
      if (index < 0) {
        index =
          event.key === 'ArrowDown'
            ? nextEnabled(visibleOptions, -1, 1)
            : nextEnabled(visibleOptions, 0, -1);
      }
      if (index >= 0) {
        setKeyboardFocus(true);
        focusIndex(index);
      }
    }
  }

  useEffect(() => {
    if (open) {
      if (wasOpenRef.current) return;
      wasOpenRef.current = true;
      if (
        !useSheet &&
        openerRef.current === null &&
        typeof document !== 'undefined' &&
        document.activeElement instanceof HTMLElement
      ) {
        openerRef.current = document.activeElement;
      }
      const next = initialFocus(visibleOptions, value);
      if (next >= 0) {
        setFocusedIndex(next);
        focusOption(optionRefs.current[next]);
      }
      return;
    }
    if (!wasOpenRef.current) return;
    wasOpenRef.current = false;
    const opener = openerRef.current;
    openerRef.current = null;
    if (!useSheet) restoreOpener(opener);
  }, [open, useSheet, visibleOptions, value]);
  useEffect(() => {
    if (!open || useSheet) return undefined;
    let cancelled = false;
    triggerHostRef.current?.measureInWindow((x, y, _width, height) => {
      if (cancelled) return;
      setPopoverOrigin({ x, y, height });
      const safeTop = insets.top;
      const safeBottom = viewportHeight - insets.bottom - keyboardInset;
      setOffset(Math.min(0, width - insets.right - spacing[2] - (x - fieldInset) - menuWidth));
      const above = Math.max(0, y - safeTop - spacing[2]);
      const below = Math.max(0, safeBottom - y - height - spacing[2]);
      const openUp = below < MENU_MAX_HEIGHT && above > below;
      setOpenUpward(openUp);
      setMaxMenuHeight(Math.min(MENU_MAX_HEIGHT, openUp ? above : below));
    });
    return () => {
      cancelled = true;
    };
  }, [
    open,
    useSheet,
    width,
    menuWidth,
    viewportHeight,
    insets.top,
    insets.bottom,
    insets.right,
    keyboardInset,
    anchor.height,
  ]);

  useEffect(() => {
    if (!open || useSheet || typeof document === 'undefined') return undefined;
    const handlePointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      const root = rootRef.current as unknown as { contains?: (node: Node) => boolean } | null;
      const menuNode = menuRef.current as unknown as { contains?: (node: Node) => boolean } | null;
      const insideRoot = root?.contains?.(event.target) === true;
      const insideMenu = menuNode?.contains?.(event.target) === true;
      if (!insideRoot && !insideMenu) onCloseRef.current();
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    return () => document.removeEventListener('pointerdown', handlePointerDown, true);
  }, [open, useSheet]);

  const listboxProps = { role: 'listbox', onKeyDown: handleKeyDown } as unknown as ViewProps;
  const focusableIndex = currentIndex();
  const focusStyle = {
    backgroundColor: colors.accentSoft,
    boxShadow: `inset 0 0 0 ${metrics.focusRingWidth}px ${colors.accent}`,
  };
  const items =
    (open || dropdown.present) &&
    visibleOptions.map((option, index) => {
      const selected = option.value === value;
      const disabled = option.disabled === true;
      const labelText = [option.label, option.badge?.label, option.description]
        .filter((part): part is string => part !== undefined && part.length > 0)
        .join('. ');
      const rowClass = `flex-row items-center gap-2 px-3 ${selected ? 'bg-accentSoft' : 'bg-transparent'} ${disabled ? 'opacity-50' : 'active:opacity-[0.85]'} ${disabled || selected ? '' : 'hover:bg-surface2'}`;
      const previousGroup = index > 0 ? visibleOptions[index - 1]?.group : undefined;
      const showGroup = option.group !== undefined && option.group !== previousGroup;
      return (
        <Fragment key={option.value}>
          {showGroup ? (
            <View accessible={false} className="px-3 pb-1 pt-2">
              <Text variant="caption" muted>
                {option.group}
              </Text>
            </View>
          ) : null}
          <Pressable
            ref={(node) => {
              optionRefs.current[index] = node as unknown as FocusableNode | null;
            }}
            role="option"
            accessibilityLabel={labelText}
            accessibilityState={{ selected, disabled }}
            aria-selected={selected}
            aria-disabled={disabled}
            disabled={disabled}
            tabIndex={open && !disabled && index === focusableIndex ? 0 : -1}
            onPress={() => choose(index)}
            onFocus={(event) => {
              setFocusedIndex(index);
              const node: unknown = event.currentTarget;
              setKeyboardFocus(
                typeof HTMLElement === 'undefined' ||
                  !(node instanceof HTMLElement) ||
                  node.matches(':focus-visible'),
              );
            }}
            onBlur={() => setFocusedIndex((current) => (current === index ? null : current))}
            className={rowClass}
            style={[
              { minHeight: controlHeight },
              keyboardFocus && focusedIndex === index ? focusStyle : null,
            ]}
          >
            {option.leadingIcon ? (
              <View accessible={false} className="items-center justify-center">
                {option.leadingIcon}
              </View>
            ) : null}
            <View className="min-w-0 flex-1 gap-1 overflow-hidden py-2">
              <View className="min-w-0 flex-row flex-wrap items-center gap-2">
                <View className="min-w-0 shrink">
                  <Text variant="label">{option.label}</Text>
                </View>
                {option.badge ? (
                  <StatusBadge label={option.badge.label} tone={option.badge.tone} />
                ) : null}
              </View>
              {option.description ? (
                <Text variant="caption" muted>
                  {option.description}
                </Text>
              ) : null}
            </View>
            {selected ? (
              <View accessible={false} className="items-center justify-center">
                <Check size={metrics.iconSize.sm} color={colors.foregroundMuted} />
              </View>
            ) : null}
          </Pressable>
        </Fragment>
      );
    });
  const searchControl = searchable ? (
    <View className={useSheet ? undefined : 'border-b border-border p-2'}>
      <SearchField
        label={resolvedSearchLabel}
        labelAccessory={props.searchAction}
        value={query}
        onChangeText={setQuery}
        placeholder={searchPlaceholder}
        clearLabel={t('clearField', { label: resolvedSearchLabel })}
        onKeyDown={typeof document === 'undefined' ? undefined : handleSearchKeyDown}
      />
    </View>
  ) : null;
  const emptyResult =
    searchable && items !== false && visibleOptions.length === 0 ? (
      <View accessible={false} className="px-3 py-3">
        <Text variant="caption" muted>
          {resolvedEmptyMessage}
        </Text>
      </View>
    ) : null;
  const menuPositionStyle: ViewStyle = anchoredMenuUsesPortal
    ? ({
        position: 'fixed',
        backgroundColor: colors.surface0,
        top: openUpward ? undefined : popoverOrigin.y + popoverOrigin.height + spacing[2],
        bottom: openUpward ? viewportHeight - popoverOrigin.y + spacing[2] : undefined,
        left: popoverOrigin.x - fieldInset + offset,
        width: menuWidth,
        zIndex: 2000,
        boxShadow: '0 4px 16px rgba(0, 0, 0, 0.14)',
        pointerEvents: open ? 'auto' : 'none',
        transformOrigin: openUpward ? 'left bottom' : 'left top',
      } as unknown as ViewStyle)
    : {
        position: 'absolute',
        backgroundColor: colors.surface0,
        top: openUpward ? undefined : anchor.height + spacing[2],
        bottom: openUpward ? anchor.height + spacing[2] : undefined,
        left: offset,
        width: menuWidth,
        zIndex: 20,
        boxShadow: '0 4px 16px rgba(0, 0, 0, 0.14)',
        pointerEvents: open ? 'auto' : 'none',
        transformOrigin: openUpward ? 'left bottom' : 'left top',
      };
  const anchoredMenu = dropdown.present ? (
    <AnimatedView
      ref={menuRef}
      {...({ role: 'listbox' } as unknown as ViewProps)}
      accessibilityLabel={label}
      aria-hidden={!open}
      className="overflow-hidden rounded-lg border border-border bg-surface0"
      style={[menuPositionStyle, dropdown.style, { maxHeight: maxMenuHeight }]}
    >
      {searchControl}
      <ScrollView keyboardShouldPersistTaps="handled" style={{ flexShrink: 1 }}>
        <View {...({ onKeyDown: handleKeyDown } as unknown as ViewProps)}>{items}</View>
        {emptyResult}
      </ScrollView>
    </AnimatedView>
  ) : null;
  const menu =
    anchoredMenu !== null && anchoredMenuUsesPortal ? (
      <AnchoredMenuPopover anchor={triggerHostRef.current}>{anchoredMenu}</AnchoredMenuPopover>
    ) : (
      anchoredMenu
    );
  const sheet = useSheet ? (
    <AdaptiveModalSheet open={open} title={label} onClose={onClose}>
      <View className="gap-4">
        {sheetExtra}
        {searchControl}
        <View {...listboxProps} accessibilityLabel={label} className="gap-1">
          {items}
          {emptyResult}
        </View>
      </View>
    </AdaptiveModalSheet>
  ) : null;

  return (
    <View
      ref={rootRef}
      onFocus={handleRootFocus}
      className={fullWidth ? 'w-full min-w-0 max-w-full' : 'min-w-0 max-w-full shrink self-start'}
      style={{ zIndex: open ? 1 : 0 }}
    >
      <View
        ref={triggerHostRef}
        onLayout={handleLayout}
        className={fullWidth ? 'w-full' : 'min-w-0 max-w-full'}
      >
        {trigger}
      </View>
      {useSheet ? sheet : menu}
    </View>
  );
}
