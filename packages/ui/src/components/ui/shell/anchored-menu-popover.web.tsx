import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { ThemeSurface } from '../../../theme';

export const anchoredMenuUsesPortal = true;

export function AnchoredMenuPopover({
  children,
  anchor,
}: {
  readonly children: ReactNode;
  readonly anchor?: unknown;
}) {
  const container =
    anchor instanceof Element ? (anchor.closest('dialog') ?? document.body) : document.body;
  return createPortal(<ThemeSurface>{children}</ThemeSurface>, container);
}
