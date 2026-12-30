// New file (not derived from Paseo): pure connection status copy shared by learning screens.

import type { StatusBadgeTone } from '@ophinion/ui';
import { englishTranslate, type Translate } from '@ophinion/ui/messages';
import type { PracticeConnectionStatus } from '../practice/connection';

export interface ConnectionPresentation {
  readonly label: string;
  readonly tone: StatusBadgeTone | undefined;
}

export function connectionPresentation(
  status: PracticeConnectionStatus,
  t: Translate = englishTranslate,
): ConnectionPresentation {
  switch (status) {
    case 'connecting':
      return { label: t('connecting'), tone: 'warning' };
    case 'ready':
      return { label: t('connected'), tone: 'success' };
    case 'reconnecting':
      return { label: t('reconnecting'), tone: 'warning' };
    case 'error':
      return { label: t('failed'), tone: 'danger' };
    default:
      return { label: t('disconnected'), tone: undefined };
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
  t: Translate = englishTranslate,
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
      return { ...empty, loadingLabel: t('startingLocalDaemon') };
    case 'reconnecting':
      return {
        ...empty,
        alertTitle: t('reconnecting'),
        alertMessage: t('lastConfirmedReconnecting'),
      };
    case 'error':
      return {
        ...empty,
        alertTitle: t('daemonUnavailable'),
        alertMessage: error ?? t('localDaemonCouldNotConnect'),
      };
    case 'disconnected':
      return {
        ...empty,
        emptyTitle: t('localDaemonUnavailable'),
        emptyMessage: t('desktopNoDaemonConnection'),
      };
    case 'ready':
      return empty;
  }
}
