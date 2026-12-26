import type { ReactNode } from 'react';

export const anchoredMenuUsesPortal = false;

export function AnchoredMenuPopover({
  children,
}: {
  readonly children: ReactNode;
  readonly anchor?: unknown;
}) {
  return <>{children}</>;
}
