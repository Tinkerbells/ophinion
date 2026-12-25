// New file (not derived from Paseo): tests for shared connection status presentation.

import { describe, expect, test } from 'vitest';
import {
  connectionPresentation,
  desktopConnectionPresentation,
} from './connection-presentation.js';

describe('connection presentation', () => {
  test('keeps the explicit connection labels and tones unchanged', () => {
    expect(connectionPresentation('disconnected')).toEqual({
      label: 'Disconnected',
      tone: undefined,
    });
    expect(connectionPresentation('connecting')).toEqual({ label: 'Connecting', tone: 'warning' });
    expect(connectionPresentation('ready')).toEqual({ label: 'Connected', tone: 'success' });
    expect(connectionPresentation('reconnecting')).toEqual({
      label: 'Reconnecting',
      tone: 'warning',
    });
    expect(connectionPresentation('error')).toEqual({
      label: 'Connection failed',
      tone: 'danger',
    });
  });

  test('desktop starting, reconnecting, unavailable and recovered states stay safe', () => {
    expect(desktopConnectionPresentation('connecting', null)).toEqual({
      loadingLabel: 'Starting the local daemon connection',
      alertTitle: null,
      alertMessage: null,
      emptyTitle: null,
      emptyMessage: null,
    });
    expect(desktopConnectionPresentation('reconnecting', null)).toEqual({
      loadingLabel: null,
      alertTitle: 'Reconnecting',
      alertMessage: 'Showing the last confirmed state while reconnecting.',
      emptyTitle: null,
      emptyMessage: null,
    });
    expect(desktopConnectionPresentation('error', 'The local daemon stopped.')).toEqual({
      loadingLabel: null,
      alertTitle: 'Daemon unavailable',
      alertMessage: 'The local daemon stopped.',
      emptyTitle: null,
      emptyMessage: null,
    });
    expect(desktopConnectionPresentation('error', null).alertMessage).toBe(
      'The local daemon could not be connected.',
    );
    expect(desktopConnectionPresentation('disconnected', null)).toEqual({
      loadingLabel: null,
      alertTitle: null,
      alertMessage: null,
      emptyTitle: 'Local daemon unavailable',
      emptyMessage: 'The desktop host did not provide a daemon connection.',
    });
    expect(desktopConnectionPresentation('ready', null)).toEqual({
      loadingLabel: null,
      alertTitle: null,
      alertMessage: null,
      emptyTitle: null,
      emptyMessage: null,
    });
  });
});
