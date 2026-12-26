/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { useEffect, useId, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';

import { useLayout } from '../../../environment';
import { ThemeSurface } from '../../../theme';
import { AdaptiveModalSheetView } from './adaptive-modal-sheet-view';
import { useOverlayPresence } from './overlay-motion';
import type { AdaptiveModalSheetProps } from './types';

const OVERLAY_ROOT_ID = 'overlay-root';
const DIALOG_STYLE_ID = 'ophinion-dialog-backdrop';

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
  style.textContent = 'dialog[data-ophinion-dialog]::backdrop { background-color: transparent; }';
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
  const [mounted, setMounted] = useState(props.open);
  useEffect(() => {
    if (props.open) setMounted(true);
  }, [props.open]);
  if (!props.open && !mounted) return null;
  return <OpenAdaptiveModalSheet {...props} onExited={() => setMounted(false)} />;
}

interface OpenAdaptiveModalSheetProps extends AdaptiveModalSheetProps {
  onExited: () => void;
}

function OpenAdaptiveModalSheet({
  open,
  title,
  subtitle,
  onClose,
  children,
  footer,
  dismissible = true,
  snapPoints,
  onExited,
  sidebar,
}: OpenAdaptiveModalSheetProps) {
  const layout = useLayout();
  const { compact } = layout;
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  const openRef = useRef(open);
  const dismissibleRef = useRef(dismissible);
  onCloseRef.current = onClose;
  openRef.current = open;
  dismissibleRef.current = dismissible;
  const { shown } = useOverlayPresence({
    open,
    rendered: true,
    compact,
    onExited,
  });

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
      if (openRef.current && dismissibleRef.current) onCloseRef.current();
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

  return createPortal(
    <ThemeSurface>
      <dialog
        ref={dialogRef}
        data-ophinion-dialog=""
        className="pointer-events-auto"
        style={sidebar ? { ...DIALOG_STYLE, backdropFilter: 'blur(3px)' } : DIALOG_STYLE}
        tabIndex={-1}
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(event) => {
          if (event.target === event.currentTarget && openRef.current && dismissibleRef.current) {
            onCloseRef.current();
          }
        }}
      >
        <AdaptiveModalSheetView
          compact={compact}
          sidebar={sidebar}
          shown={shown}
          title={title}
          subtitle={subtitle}
          titleId={titleId}
          onClose={() => onCloseRef.current()}
          dismissible={dismissible}
          snapPoints={snapPoints}
          footer={footer}
        >
          {children}
        </AdaptiveModalSheetView>
      </dialog>
    </ThemeSurface>,
    getOverlayRoot(),
  );
}
