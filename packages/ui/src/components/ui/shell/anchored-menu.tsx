// New file (not derived from Paseo).

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Pressable, ScrollView, View, type LayoutChangeEvent, type ViewProps } from 'react-native';
import Check from 'lucide-react-native/icons/check';
import { useLayout } from '../../../environment';
import { useTheme } from '../../../theme';
import { metrics, spacing } from '../../../tokens';
import { Text } from '../layout';
import { AdaptiveModalSheet } from '../overlays';

export interface AnchoredMenuOption {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
  readonly disabled?: boolean;
}
export interface AnchoredMenuProps {
  open: boolean;
  onClose: () => void;
  trigger: ReactNode;
  label: string;
  options: readonly AnchoredMenuOption[];
  value?: string;
  onSelect(value: string): void;
}
type KeyEvent = { key: string; preventDefault(): void; stopPropagation(): void };
type FocusableNode = { focus?: () => void };
type MenuOptions = readonly AnchoredMenuOption[];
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
/** Single-select menu: anchored listbox on wide viewports, shared modal sheet on compact. */
export function AnchoredMenu(props: AnchoredMenuProps) {
  const { open, onClose, trigger, label, options, value, onSelect } = props;
  const { compact, controlHeight, height: viewportHeight } = useLayout();
  const colors = useTheme();
  const rootRef = useRef<View>(null);
  const triggerHostRef = useRef<View>(null);
  const optionRefs = useRef<Array<FocusableNode | null>>([]);
  const [openUpward, setOpenUpward] = useState(false);
  const openerRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [anchor, setAnchor] = useState({ width: 0, height: 0 });
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null);
  function handleRootFocus(): void {
    if (open || typeof document === 'undefined') return;
    if (document.activeElement instanceof HTMLElement) openerRef.current = document.activeElement;
  }
  function handleLayout(event: LayoutChangeEvent): void {
    const { width, height } = event.nativeEvent.layout;
    setAnchor((current) =>
      current.width === width && current.height === height ? current : { width, height },
    );
  }
  function currentIndex(): number {
    if (focusedIndex !== null && !options[focusedIndex]?.disabled) return focusedIndex;
    return initialFocus(options, value);
  }
  function focusIndex(index: number): void {
    if (index < 0 || options[index]?.disabled) return;
    setFocusedIndex(index);
    focusOption(optionRefs.current[index]);
  }
  function choose(index: number): void {
    const option = options[index];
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
    const next = moveFocus(options, event.key, currentIndex());
    if (next >= 0) {
      event.preventDefault();
      focusIndex(next);
    }
  }

  useEffect(() => {
    if (open) {
      if (wasOpenRef.current) return;
      wasOpenRef.current = true;
      if (
        !compact &&
        openerRef.current === null &&
        typeof document !== 'undefined' &&
        document.activeElement instanceof HTMLElement
      ) {
        openerRef.current = document.activeElement;
      }
      const next = initialFocus(options, value);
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
    if (!compact) restoreOpener(opener);
  }, [open, compact, options, value]);
  useEffect(() => {
    if (!open || compact) {
      setOpenUpward(false);
      return undefined;
    }
    let cancelled = false;
    triggerHostRef.current?.measureInWindow((_x, y, _width, height) => {
      const below = viewportHeight - y - height;
      if (!cancelled) setOpenUpward(below < MENU_MAX_HEIGHT + spacing[1] && y > below);
    });
    return () => {
      cancelled = true;
    };
  }, [compact, open, viewportHeight, anchor.height]);

  useEffect(() => {
    if (!open || compact || typeof document === 'undefined') return undefined;
    const handlePointerDown = (event: PointerEvent) => {
      const root = rootRef.current as unknown as { contains?: (node: Node) => boolean } | null;
      const inside =
        root !== null &&
        typeof root.contains === 'function' &&
        event.target instanceof Node &&
        root.contains(event.target);
      if (!inside) onCloseRef.current();
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    return () => document.removeEventListener('pointerdown', handlePointerDown, true);
  }, [open, compact]);

  const listboxProps = { role: 'listbox', onKeyDown: handleKeyDown } as unknown as ViewProps;
  const focusableIndex = currentIndex();
  const focusStyle = {
    backgroundColor: colors.accentSoft,
    boxShadow: `0 0 0 ${metrics.focusRingWidth}px ${colors.accent}`,
  };
  const items =
    open &&
    options.map((option, index) => {
      const selected = option.value === value;
      const disabled = option.disabled === true;
      const labelText = option.description
        ? `${option.label}. ${option.description}`
        : option.label;
      const rowClass = `flex-row items-center gap-3 border-b border-border px-3 ${selected ? 'bg-accentSoft' : 'bg-transparent'} ${disabled ? '' : 'hover:bg-surface2'}`;
      return (
        <Pressable
          key={option.value}
          ref={(node) => {
            optionRefs.current[index] = node as unknown as FocusableNode | null;
          }}
          role="option"
          accessibilityLabel={labelText}
          accessibilityState={{ selected, disabled }}
          aria-selected={selected}
          aria-disabled={disabled}
          disabled={disabled}
          tabIndex={!disabled && index === focusableIndex ? 0 : -1}
          onPress={() => choose(index)}
          onFocus={() => setFocusedIndex(index)}
          onBlur={() => setFocusedIndex((current) => (current === index ? null : current))}
          className={rowClass}
          style={({ pressed }) => [
            { minHeight: controlHeight },
            pressed && !disabled ? { opacity: 0.85 } : null,
            focusedIndex === index ? focusStyle : null,
            disabled ? { opacity: 0.5 } : null,
          ]}
        >
          <View className="min-w-0 flex-1 gap-1 py-2">
            <Text variant="body">{option.label}</Text>
            {option.description ? (
              <Text variant="caption" muted>
                {option.description}
              </Text>
            ) : null}
          </View>
          {selected ? (
            <View accessible={false} className="items-center justify-center">
              <Check size={metrics.iconSize.sm} color={colors.accent} />
            </View>
          ) : null}
        </Pressable>
      );
    });
  const menu = open ? (
    <View
      {...listboxProps}
      accessibilityLabel={label}
      className="rounded-lg border border-border bg-surface1"
      style={{
        position: 'absolute',
        top: openUpward ? undefined : anchor.height + spacing[1],
        bottom: openUpward ? anchor.height + spacing[1] : undefined,
        left: 0,
        width: Math.min(Math.max(anchor.width, MENU_MIN_WIDTH), MENU_MAX_WIDTH),
        zIndex: 20,
      }}
    >
      <ScrollView keyboardShouldPersistTaps="handled" style={{ maxHeight: MENU_MAX_HEIGHT }}>
        {items}
      </ScrollView>
    </View>
  ) : null;
  const sheet = compact ? (
    <AdaptiveModalSheet open={open} title={label} onClose={onClose}>
      <View {...listboxProps} accessibilityLabel={label} className="gap-1">
        {items}
      </View>
    </AdaptiveModalSheet>
  ) : null;

  return (
    <View
      ref={rootRef}
      onFocus={handleRootFocus}
      className="self-start max-w-full"
      style={{ zIndex: open ? 1 : 0 }}
    >
      <View ref={triggerHostRef} onLayout={handleLayout}>
        {trigger}
      </View>
      {compact ? sheet : menu}
    </View>
  );
}
