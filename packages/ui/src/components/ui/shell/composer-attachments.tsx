/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef:
 * packages/app/src/composer/index.tsx, packages/app/src/composer/input/input.tsx,
 * packages/app/src/composer/attachments/compact-tray.tsx,
 * packages/app/src/components/compact-attachments/chip.tsx,
 * packages/app/src/components/compact-attachments/chips.tsx,
 * packages/app/src/components/compact-attachments/summary.tsx and
 * packages/app/src/components/compact-attachments/lead.tsx.
 * Modifications: local-only composer attachments, desktop anchored action menu above the
 * trigger (top start, offset 8, min width 220), compact adaptive sheet, removable chips and
 * compact summary, Ophinion semantic tokens and NativeWind 4 classes.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { InterfaceText as NativeText } from '../../../theme/fonts';
import { useEffect, useRef, useState } from 'react';
import { Image, Pressable, View, type LayoutChangeEvent, type ViewProps } from 'react-native';
import AlertCircle from 'lucide-react-native/icons/circle-alert';
import ChevronUp from 'lucide-react-native/icons/chevron-up';
import FileText from 'lucide-react-native/icons/file-text';
import ImageIcon from 'lucide-react-native/icons/image';
import Paperclip from 'lucide-react-native/icons/paperclip';
import Plus from 'lucide-react-native/icons/plus';
import X from 'lucide-react-native/icons/x';

import { useLayout } from '../../../environment';
import { useMessages, type Translate } from '../../../messages';
import { useTheme } from '../../../theme';
import { metrics, typography } from '../../../tokens';
import { PressHighlight } from '../controls/button';
import { AnimatedView } from '../controls/control-motion';
import { useSurfaceMotion } from './surface-motion';
import { Text } from '../layout';
import { AdaptiveModalSheet } from '../overlays';
import {
  attachmentDisplayName,
  attachmentTypeLabel,
  isImageAttachment,
  pickComposerAttachments,
  type AttachmentPickerKind,
  type ComposerAttachment,
} from './composer-attachment-picker';

export type { ComposerAttachment } from './composer-attachment-picker';

const MENU_OFFSET = 8;
const MENU_MIN_WIDTH = 220;
const CHIP_MAX_WIDTH = 260;
const SUMMARY_CLUSTER_SIZE = 18;
const SUMMARY_CLUSTER_LIMIT = 3;
const FIT_TOLERANCE = 0.5;

const ACTIONS: readonly {
  readonly kind: AttachmentPickerKind;
  readonly labelId: 'addImage' | 'uploadFiles';
  readonly icon: typeof ImageIcon;
}[] = [
  { kind: 'image', labelId: 'addImage', icon: ImageIcon },
  { kind: 'file', labelId: 'uploadFiles', icon: Paperclip },
];

type FocusableNode = { focus?: () => void };
type KeyEvent = { key: string; preventDefault(): void; stopPropagation(): void };

function focusNode(node: unknown): void {
  if (node === null || typeof node !== 'object') return;
  const focus = (node as FocusableNode).focus;
  if (typeof focus === 'function') focus.call(node);
}

function attachmentCountLabel(count: number, t: Translate): string {
  return t('attachmentCount', { count });
}

function describeAttachmentKinds(items: readonly ComposerAttachment[], t: Translate): string {
  const groups: { readonly kind: string; count: number }[] = [];
  for (const item of items) {
    const label = isImageAttachment(item)
      ? 'image'
      : attachmentTypeLabel(attachmentDisplayName(item)) || 'file';
    const existing = groups.find((group) => group.kind === label);
    if (existing) existing.count += 1;
    else groups.push({ kind: label, count: 1 });
  }
  return groups
    .map(({ kind, count }) => {
      if (kind === 'image') return t('imageCount', { count });
      if (kind === 'file') return t('fileCount', { count });
      return `${count} ${kind}`;
    })
    .join(', ');
}

function estimateChipWidth(attachment: ComposerAttachment, removeSize: number): number {
  const name = attachmentDisplayName(attachment);
  const textWidth = Math.min(name.length * 7, 180);
  const leadWidth = isImageAttachment(attachment) ? 18 : 16;
  return 2 + 8 + leadWidth + 4 + textWidth + removeSize;
}

function AttachmentLead({
  attachment,
  size = SUMMARY_CLUSTER_SIZE,
  radius = 4,
}: {
  readonly attachment: ComposerAttachment;
  readonly size?: number;
  readonly radius?: number;
}) {
  const colors = useTheme();
  if (isImageAttachment(attachment)) {
    return (
      <Image
        source={{ uri: attachment.uri }}
        accessible={false}
        resizeMode="cover"
        style={{ width: size, height: size, borderRadius: radius }}
      />
    );
  }
  return (
    <View
      accessible={false}
      className="items-center justify-center overflow-hidden bg-surface2"
      style={{ width: size, height: size, borderRadius: radius }}
    >
      <FileText size={Math.max(12, Math.round(size * 0.7))} color={colors.foregroundMuted} />
    </View>
  );
}

interface AttachmentChipProps {
  readonly attachment: ComposerAttachment;
  readonly onRemove: () => void;
  readonly shrink?: boolean;
  readonly removeButtonRef?: (node: FocusableNode | null) => void;
  readonly onRemoveFocus?: () => void;
  readonly onRemoveBlur?: () => void;
}

function AttachmentChip({
  attachment,
  onRemove,
  shrink = true,
  removeButtonRef,
  onRemoveFocus,
  onRemoveBlur,
}: AttachmentChipProps) {
  const colors = useTheme();
  const t = useMessages();
  const { smallHeight } = useLayout();
  const name = attachmentDisplayName(attachment);
  const image = isImageAttachment(attachment);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);

  return (
    <View
      testID="composer-attachment-chip"
      className={[
        'flex-row items-center rounded-md border border-border bg-surface1',
        shrink ? 'min-w-0 shrink' : 'shrink-0',
      ].join(' ')}
      style={{ height: smallHeight, maxWidth: CHIP_MAX_WIDTH }}
    >
      <View
        accessible={false}
        className="min-w-0 shrink flex-row items-center"
        style={{ gap: 4, paddingLeft: 8 }}
      >
        {image ? (
          <Image
            source={{ uri: attachment.uri }}
            accessible={false}
            resizeMode="cover"
            style={{ width: 18, height: 18, borderRadius: 3 }}
          />
        ) : (
          <FileText size={metrics.iconSize.sm} color={colors.foregroundMuted} />
        )}
        <NativeText
          numberOfLines={1}
          ellipsizeMode="middle"
          style={{
            color: colors.foreground,
            fontFamily: typography.fontFamily.sans,
            fontSize: typography.fontSize.label,
            lineHeight: typography.lineHeight.label,
            fontWeight: typography.fontWeight.medium,
            flexShrink: 1,
          }}
        >
          {name}
        </NativeText>
      </View>
      <Pressable
        ref={(node) => removeButtonRef?.(node as unknown as FocusableNode | null)}
        accessibilityRole="button"
        accessibilityLabel={
          image ? t('removeImageAttachment', { name }) : t('removeFileAttachment', { name })
        }
        hitSlop={8}
        onPress={onRemove}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        onFocus={() => {
          setFocused(true);
          onRemoveFocus?.();
        }}
        onBlur={() => {
          setFocused(false);
          onRemoveBlur?.();
        }}
        className="items-center justify-center rounded-sm"
        style={[
          { width: smallHeight, height: smallHeight },
          hovered ? { backgroundColor: colors.surface2 } : null,
          focused
            ? {
                borderColor: colors.borderFocus,
                boxShadow: `0 0 0 ${metrics.focusRingWidth}px ${colors.accent}`,
              }
            : null,
        ]}
      >
        <View accessible={false}>
          <X size={12} color={colors.foregroundMuted} />
        </View>
      </Pressable>
    </View>
  );
}

function AttachmentSummary({
  items,
  onPress,
}: {
  readonly items: readonly ComposerAttachment[];
  readonly onPress: () => void;
}) {
  const colors = useTheme();
  const t = useMessages();
  const { smallHeight } = useLayout();
  const countLabel = attachmentCountLabel(items.length, t);
  const kindsLabel = describeAttachmentKinds(items, t);
  return (
    <PressHighlight
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={`${countLabel}, ${kindsLabel}`}
      testID="attachment-summary"
      className="min-w-0 shrink flex-row items-center gap-2 rounded-md border border-border bg-surface1 px-2"
      style={{ height: smallHeight }}
      hoverStyle={{ backgroundColor: colors.surface2 }}
      highlightStyle={{ backgroundColor: colors.interactionPressed }}
    >
      <View accessible={false} className="flex-row shrink-0 items-center">
        {items.slice(0, SUMMARY_CLUSTER_LIMIT).map((attachment, index) => (
          <View
            key={attachment.id ?? `${attachment.uri}-${index}`}
            style={index === 0 ? undefined : { marginLeft: -5 }}
          >
            <AttachmentLead attachment={attachment} />
          </View>
        ))}
      </View>
      <Text variant="label">{countLabel}</Text>
      <NativeText
        numberOfLines={1}
        style={{
          color: colors.foregroundMuted,
          fontFamily: typography.fontFamily.sans,
          fontSize: typography.fontSize.caption,
          lineHeight: typography.lineHeight.caption,
          fontWeight: typography.fontWeight.regular,
          flexShrink: 1,
          minWidth: 0,
        }}
      >
        {kindsLabel}
      </NativeText>
      <View accessible={false}>
        <ChevronUp size={14} color={colors.foregroundMuted} />
      </View>
    </PressHighlight>
  );
}

export interface AttachmentListProps {
  readonly items: readonly ComposerAttachment[];
  readonly onChange: (items: readonly ComposerAttachment[]) => void;
  readonly onFocusFallback?: () => void;
}

/** Draft attachments: removable chips, or a compact summary on phone when chips overflow. */
export function AttachmentList({ items, onChange, onFocusFallback }: AttachmentListProps) {
  const t = useMessages();
  const layout = useLayout();
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onFocusFallbackRef = useRef(onFocusFallback);
  onFocusFallbackRef.current = onFocusFallback;
  const removeRefs = useRef<Array<FocusableNode | null>>([]);
  const pendingFocusRef = useRef<{ readonly targetId: string | null } | null>(null);
  const [focusedRemoveId, setFocusedRemoveId] = useState<string | null>(null);
  const [containerWidth, setContainerWidth] = useState<number | null>(null);
  const [listOpen, setListOpen] = useState(false);

  const compact = layout.compact;
  const estimatedWidth =
    items.reduce((total, item) => total + estimateChipWidth(item, layout.smallHeight), 0) +
    Math.max(0, items.length - 1) * 8;
  const shouldCollapse =
    compact &&
    items.length > 1 &&
    containerWidth !== null &&
    estimatedWidth > containerWidth + FIT_TOLERANCE;

  useEffect(() => {
    if (!shouldCollapse) setListOpen(false);
  }, [shouldCollapse]);

  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (pending === null) return;
    pendingFocusRef.current = null;
    if (pending.targetId === null) {
      onFocusFallbackRef.current?.();
      return;
    }
    const index = items.findIndex((item) => item.id === pending.targetId);
    const target = index >= 0 ? removeRefs.current[index] : null;
    if (target) focusNode(target);
    else onFocusFallbackRef.current?.();
  }, [items]);

  if (items.length === 0) return null;

  function handleLayout(event: LayoutChangeEvent): void {
    const width = event.nativeEvent.layout.width;
    setContainerWidth((current) => (current === width ? current : width));
  }

  function removeAt(index: number): void {
    const current = itemsRef.current;
    const removed = current[index];
    if (!removed) return;
    const remaining = current.filter((_, itemIndex) => itemIndex !== index);
    if (focusedRemoveId === removed.id) {
      const next = remaining[index] ?? remaining[index - 1] ?? null;
      pendingFocusRef.current = { targetId: next?.id ?? null };
      setFocusedRemoveId(null);
    }
    onChangeRef.current(remaining);
  }

  const chips = (shrink: boolean) =>
    items.map((attachment, index) => (
      <AttachmentChip
        key={attachment.id}
        attachment={attachment}
        shrink={shrink}
        onRemove={() => removeAt(index)}
        removeButtonRef={(node) => {
          removeRefs.current[index] = node;
        }}
        onRemoveFocus={() => setFocusedRemoveId(attachment.id)}
        onRemoveBlur={() => {
          setFocusedRemoveId((current) => (current === attachment.id ? null : current));
        }}
      />
    ));

  if (shouldCollapse) {
    return (
      <View className="min-w-0 max-w-full" onLayout={handleLayout}>
        <AttachmentSummary items={items} onPress={() => setListOpen(true)} />
        <AdaptiveModalSheet
          open={listOpen}
          title={attachmentCountLabel(items.length, t)}
          onClose={() => setListOpen(false)}
        >
          <View className="flex-row flex-wrap gap-2">{chips(false)}</View>
        </AdaptiveModalSheet>
      </View>
    );
  }

  if (compact) {
    return (
      <View className="min-w-0 max-w-full overflow-hidden" onLayout={handleLayout}>
        <View className="min-w-0 flex-row items-start gap-2">{chips(true)}</View>
      </View>
    );
  }

  return (
    <View className="min-w-0 max-w-full" onLayout={handleLayout}>
      <View className="min-w-0 flex-row flex-wrap items-start gap-2">{chips(false)}</View>
    </View>
  );
}

interface AttachmentActionRowProps {
  readonly label: string;
  readonly icon: typeof ImageIcon;
  readonly rowHeight: number;
  readonly sheet: boolean;
  readonly index: number;
  readonly focusedIndex: number;
  readonly onFocus: (index: number) => void;
  readonly onSelect: (index: number) => void;
  readonly rowRef: (node: FocusableNode | null) => void;
}

function AttachmentActionRow({
  label,
  icon: Icon,
  rowHeight,
  sheet,
  index,
  focusedIndex,
  onFocus,
  onSelect,
  rowRef,
}: AttachmentActionRowProps) {
  const colors = useTheme();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pressed, setPressed] = useState(false);

  return (
    <Pressable
      ref={(node) => rowRef(node as unknown as FocusableNode | null)}
      role="menuitem"
      accessibilityLabel={label}
      tabIndex={sheet || focusedIndex === index ? 0 : -1}
      onPress={() => onSelect(index)}
      onPressIn={() => setPressed(true)}
      onPressOut={() => setPressed(false)}
      onFocus={() => {
        setFocused(true);
        onFocus(index);
      }}
      onBlur={() => setFocused(false)}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      className="flex-row items-center gap-2 rounded-md border border-transparent px-2"
      style={[
        { minHeight: rowHeight },
        (hovered || focused) && !pressed ? { backgroundColor: colors.surface2 } : null,
        pressed ? { backgroundColor: colors.interactionPressed } : null,
        focused && !hovered ? { borderColor: colors.borderFocus } : null,
      ]}
    >
      <View accessible={false} className="items-center justify-center">
        <Icon size={metrics.iconSize.sm} color={colors.foregroundMuted} />
      </View>
      <Text variant="label">{label}</Text>
    </Pressable>
  );
}

export interface AttachmentButtonProps {
  readonly items: readonly ComposerAttachment[];
  readonly onChange: (items: readonly ComposerAttachment[]) => void;
  readonly disabled?: boolean;
}

/** Quiet plus button opening local image/file pickers; no server upload occurs. */
export function AttachmentButton({ items, onChange, disabled = false }: AttachmentButtonProps) {
  const layout = useLayout();
  const t = useMessages();
  const { smallHeight, compact } = layout;
  const colors = useTheme();
  const [open, setOpen] = useState(false);
  const dropdown = useSurfaceMotion(open && !compact);
  const [error, setError] = useState<string | null>(null);
  const [focusedIndex, setFocusedIndex] = useState(0);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const pickingRef = useRef(false);
  const triggerRef = useRef<View>(null);
  const rootRef = useRef<View>(null);
  const rowRefs = useRef<Array<FocusableNode | null>>([]);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    const wasOpen = wasOpenRef.current;
    wasOpenRef.current = open;
    if (wasOpen && !open && !compact) focusNode(triggerRef.current);
  }, [open, compact]);

  useEffect(() => {
    if (!open || compact) return;
    setFocusedIndex(0);
    focusNode(rowRefs.current[0]);
  }, [open, compact]);

  useEffect(() => {
    if (!open || compact || typeof document === 'undefined') return undefined;
    const handlePointerDown = (event: PointerEvent) => {
      const root = rootRef.current as unknown as { contains?: (node: Node) => boolean } | null;
      const inside =
        root !== null &&
        typeof root.contains === 'function' &&
        event.target instanceof Node &&
        root.contains(event.target);
      if (!inside) setOpen(false);
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    return () => document.removeEventListener('pointerdown', handlePointerDown, true);
  }, [open, compact]);

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  function moveFocus(step: 1 | -1): void {
    const count = ACTIONS.length;
    const next = (focusedIndex + step + count) % count;
    setFocusedIndex(next);
    focusNode(rowRefs.current[next]);
  }

  function choose(index: number): void {
    const action = ACTIONS[index];
    if (!action) return;
    setOpen(false);
    void handlePick(action.kind);
  }

  function handleMenuKeyDown(event: KeyEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      event.stopPropagation();
      moveFocus(1);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      moveFocus(-1);
      return;
    }
    if (event.key === 'Home') {
      event.preventDefault();
      event.stopPropagation();
      setFocusedIndex(0);
      focusNode(rowRefs.current[0]);
      return;
    }
    if (event.key === 'End') {
      event.preventDefault();
      event.stopPropagation();
      setFocusedIndex(ACTIONS.length - 1);
      focusNode(rowRefs.current[ACTIONS.length - 1]);
      return;
    }
    if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
      event.preventDefault();
      event.stopPropagation();
      choose(focusedIndex);
    }
  }

  async function handlePick(kind: AttachmentPickerKind): Promise<void> {
    if (pickingRef.current) return;
    pickingRef.current = true;
    setError(null);
    try {
      const picked = await pickComposerAttachments(kind);
      if (picked.length === 0) return;
      onChangeRef.current([...itemsRef.current, ...picked]);
    } catch {
      setError(t('attachmentPickError'));
    } finally {
      pickingRef.current = false;
    }
  }

  function toggleMenu(): void {
    if (disabled) return;
    setError(null);
    setOpen((current) => !current);
  }

  const menuAccessibilityProps = {
    role: 'menu',
    accessibilityLabel: t('addAttachment'),
    onKeyDown: handleMenuKeyDown,
  } as unknown as ViewProps;
  const rows = (sheet: boolean) =>
    ACTIONS.map((action, index) => (
      <AttachmentActionRow
        key={action.kind}
        label={t(action.labelId)}
        icon={action.icon}
        rowHeight={smallHeight}
        sheet={sheet}
        index={index}
        focusedIndex={focusedIndex}
        onFocus={setFocusedIndex}
        onSelect={choose}
        rowRef={(node) => {
          rowRefs.current[index] = node;
        }}
      />
    ));

  return (
    <View className="min-w-0 shrink-0">
      <View ref={rootRef} className="relative items-start">
        <PressHighlight
          ref={triggerRef}
          onPress={toggleMenu}
          disabled={disabled}
          accessibilityLabel={t('addAttachment')}
          accessibilityState={{ expanded: open, disabled }}
          testID="composer-attachment-button"
          className="items-center justify-center rounded-full border border-transparent"
          style={{ width: smallHeight, height: smallHeight }}
          hoverStyle={{ backgroundColor: colors.surface2 }}
          highlightStyle={{ backgroundColor: colors.interactionPressed }}
        >
          <View accessible={false} className="items-center justify-center">
            <Plus size={metrics.iconSize.sm} color={colors.foregroundMuted} />
          </View>
        </PressHighlight>
        {dropdown.present && !compact ? (
          <AnimatedView
            {...menuAccessibilityProps}
            aria-hidden={!open}
            {...{ inert: !open }}
            className="rounded-md border border-border bg-surface1 p-1"
            style={[
              {
                transformOrigin: 'left bottom',
                pointerEvents: open ? 'auto' : 'none',
                position: 'absolute',
                left: 0,
                bottom: smallHeight + MENU_OFFSET,
                minWidth: MENU_MIN_WIDTH,
                zIndex: 30,
                boxShadow: '0 4px 16px rgba(0, 0, 0, 0.14)',
              },
              dropdown.style,
            ]}
          >
            {rows(false)}
          </AnimatedView>
        ) : null}
        {compact ? (
          <AdaptiveModalSheet open={open} title={t('addAttachment')} onClose={() => setOpen(false)}>
            <View {...menuAccessibilityProps} className="gap-1">
              {rows(true)}
            </View>
          </AdaptiveModalSheet>
        ) : null}
      </View>
      {error ? (
        <View
          accessibilityRole="alert"
          className="mt-1 flex-row items-center gap-1"
          style={{ maxWidth: 220 }}
        >
          <View accessible={false}>
            <AlertCircle size={metrics.iconSize.sm} color={colors.statusDanger} />
          </View>
          <Text variant="caption" muted>
            {error}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
