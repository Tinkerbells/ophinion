/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { useEffect, useId, useRef, type CSSProperties, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { View } from 'react-native';

import { useLayout } from '../../../environment';
import { spacing } from '../../../tokens';
import { ThemeSurface } from '../../../theme';
import { AdaptiveModalSheetContent } from './sheet-content';
import type { AdaptiveModalSheetProps } from './types';

const OVERLAY_ROOT_ID = 'overlay-root';
const DIALOG_STYLE_ID = 'ophinion-dialog-backdrop';
const BACKDROP_ALPHA = '55%';

function getOverlayRoot(): HTMLElement {
  const existing = document.getElementById(OVERLAY_ROOT_ID);
  if (existing) return existing;
  const root = document.createElement('div');
  root.id = OVERLAY_ROOT_ID;
  root.style.position = 'fixed';
  root.style.inset = '0';
  root.style.pointerEvents = 'none';
  root.style.zIndex = '1000';
  document.body.appendChild(root);
  return root;
}

function ensureBackdropStyle() {
  if (typeof document === 'undefined') return;
  if (document.getElementById(DIALOG_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = DIALOG_STYLE_ID;
  style.textContent = `dialog[data-ophinion-dialog]::backdrop { background-color: color-mix(in srgb, var(--backdrop) ${BACKDROP_ALPHA}, transparent); }`;
  document.head.appendChild(style);
}

ensureBackdropStyle();

function canRestoreOpener(opener: HTMLElement | null): opener is HTMLElement {
  if (opener === null || !opener.isConnected) return false;
  if (opener.hasAttribute('disabled') || opener.getAttribute('aria-disabled') === 'true')
    return false;
  return opener.closest('dialog:not([open])') === null;
}

function focusElement(element: HTMLElement): boolean {
  element.focus({ preventScroll: false });
  return document.activeElement === element;
}

function focusHeading(root: ParentNode): boolean {
  const headings = root.querySelectorAll<HTMLElement>('h1, h2, h3, [role="heading"]');
  for (let index = headings.length - 1; index >= 0; index -= 1) {
    const heading = headings[index];
    if (heading === undefined || heading.closest('dialog:not([open])') !== null) continue;
    if (!heading.hasAttribute('tabindex')) heading.setAttribute('tabindex', '-1');
    if (focusElement(heading)) return true;
  }
  return false;
}

/** Restores the opener, else the nearest remaining modal heading, else the page heading. */
function restoreFocus(opener: HTMLElement | null) {
  if (canRestoreOpener(opener) && focusElement(opener)) return;
  const openDialogs = Array.from(document.querySelectorAll<HTMLDialogElement>('dialog[open]'));
  for (let index = openDialogs.length - 1; index >= 0; index -= 1) {
    const dialog = openDialogs[index];
    if (!dialog) continue;
    if (focusHeading(dialog)) return;
    if (!dialog.hasAttribute('tabindex')) dialog.setAttribute('tabindex', '-1');
    if (focusElement(dialog)) return;
  }
  const main = document.querySelector<HTMLElement>('main');
  if (main && focusHeading(main)) return;
  if (focusHeading(document)) return;
  const fallback = main ?? document.body;
  if (!fallback.hasAttribute('tabindex')) fallback.setAttribute('tabindex', '-1');
  fallback.focus({ preventScroll: false });
}

const DIALOG_STYLE: CSSProperties = {
  position: 'fixed',
  inset: 0,
  width: '100%',
  height: '100%',
  maxWidth: 'none',
  maxHeight: 'none',
  margin: 0,
  padding: 0,
  border: 'none',
  background: 'transparent',
  outline: 'none',
  pointerEvents: 'auto',
  boxSizing: 'border-box',
};

/** Web host: a native modal dialog in the top layer inside the shared themed portal root. */
export function AdaptiveModalSheet(props: AdaptiveModalSheetProps) {
  if (!props.open) return null;
  return <OpenAdaptiveModalSheet {...props} />;
}

function OpenAdaptiveModalSheet({ title, onClose, children, footer }: AdaptiveModalSheetProps) {
  const layout = useLayout();
  const { compact, insets, keyboardInset, height } = layout;
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return undefined;
    openerRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    ensureBackdropStyle();
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal();
    } else if (!dialog.open) {
      dialog.setAttribute('open', '');
    }
    const onNativeCancel = (event: Event) => {
      event.preventDefault();
      onCloseRef.current();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return;
      const focusables = Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter(
        (element) =>
          element.getAttribute('aria-hidden') !== 'true' &&
          element.closest('[inert]') === null &&
          element.getClientRects().length > 0,
      );
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (first === undefined || last === undefined) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const active = document.activeElement;
      if (event.shiftKey && (active === first || active === dialog || !dialog.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !dialog.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    };
    dialog.addEventListener('cancel', onNativeCancel);
    dialog.addEventListener('keydown', onKeyDown);
    dialog.focus({ preventScroll: true });
    return () => {
      dialog.removeEventListener('cancel', onNativeCancel);
      dialog.removeEventListener('keydown', onKeyDown);
      if (dialog.open) {
        if (typeof dialog.close === 'function') dialog.close();
        else dialog.removeAttribute('open');
      }
      restoreFocus(openerRef.current);
    };
  }, []);

  const bottomClearance = insets.bottom + keyboardInset;
  const topPadding = insets.top + spacing[4];
  const containerPadding = compact
    ? {
        paddingTop: topPadding,
        paddingBottom: keyboardInset,
        paddingLeft: insets.left,
        paddingRight: insets.right,
      }
    : {
        paddingTop: topPadding,
        paddingBottom: bottomClearance + spacing[4],
        paddingLeft: insets.left + spacing[4],
        paddingRight: insets.right + spacing[4],
      };
  const maxHeight = Math.max(
    0,
    height - containerPadding.paddingTop - containerPadding.paddingBottom,
  );

  function handleClick(event: MouseEvent<HTMLDialogElement>) {
    const target = event.target as Element;
    const container = event.currentTarget.firstElementChild;
    if (target === event.currentTarget || target === container) onCloseRef.current();
  }

  return createPortal(
    <ThemeSurface>
      <dialog
        ref={dialogRef}
        data-ophinion-dialog=""
        className="pointer-events-auto"
        style={DIALOG_STYLE}
        tabIndex={-1}
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={handleClick}
      >
        <View
          className={compact ? 'flex-1 justify-end' : 'flex-1 items-center justify-center'}
          style={{ ...containerPadding, pointerEvents: 'box-none' }}
        >
          <AdaptiveModalSheetContent
            compact={compact}
            title={title}
            titleId={titleId}
            onClose={() => onCloseRef.current()}
            footer={footer}
            maxHeight={maxHeight}
            bottomInset={compact ? insets.bottom : 0}
          >
            {children}
          </AdaptiveModalSheetContent>
        </View>
      </dialog>
    </ThemeSurface>,
    getOverlayRoot(),
  );
}
