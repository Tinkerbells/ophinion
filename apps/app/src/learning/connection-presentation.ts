// New file (not derived from Paseo): pure connection status copy shared by learning screens.

import type { StatusBadgeTone } from '@ophinion/ui';
import type { PracticeConnectionStatus } from '../practice/connection';

export interface ConnectionPresentation {
  readonly label: string;
  readonly tone: StatusBadgeTone | undefined;
}

export function connectionPresentation(status: PracticeConnectionStatus): ConnectionPresentation {
  switch (status) {
    case 'connecting':
      return { label: 'Connecting', tone: 'warning' };
    case 'ready':
      return { label: 'Connected', tone: 'success' };
    case 'reconnecting':
      return { label: 'Reconnecting', tone: 'warning' };
    case 'error':
      return { label: 'Connection failed', tone: 'danger' };
    default:
      return { label: 'Disconnected', tone: undefined };
  }
}

export interface DesktopConnectionView {
  readonly loadingLabel: string | null;
  readonly alertTitle: string | null;
  readonly alertMessage: string | null;
  readonly emptyTitle: string | null;
  readonly emptyMessage: string | null;
}

/** Desktop connection states: no credential form, no explicit disconnect; the host retries. */
export function desktopConnectionPresentation(
  status: PracticeConnectionStatus,
  error: string | null,
): DesktopConnectionView {
  const empty = {
    loadingLabel: null,
    alertTitle: null,
    alertMessage: null,
    emptyTitle: null,
    emptyMessage: null,
  } as const;
  switch (status) {
    case 'connecting':
      return { ...empty, loadingLabel: 'Starting the local daemon connection' };
    case 'reconnecting':
      return {
        ...empty,
        alertTitle: 'Reconnecting',
        alertMessage: 'Showing the last confirmed state while reconnecting.',
      };
    case 'error':
      return {
        ...empty,
        alertTitle: 'Daemon unavailable',
        alertMessage: error ?? 'The local daemon could not be connected.',
      };
    case 'disconnected':
      return {
        ...empty,
        emptyTitle: 'Local daemon unavailable',
        emptyMessage: 'The desktop host did not provide a daemon connection.',
      };
    case 'ready':
      return empty;
  }
}
