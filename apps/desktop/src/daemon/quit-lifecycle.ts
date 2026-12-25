/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef,
 * packages/desktop/src/daemon/quit-lifecycle.ts (single-pass quit and signal routing).
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

const QUIT_SIGNALS: readonly NodeJS.Signals[] = ['SIGHUP', 'SIGINT', 'SIGTERM'];

export interface QuitSignalSource {
  on(signal: NodeJS.Signals, listener: () => void): unknown;
}

export interface BeforeQuitEvent {
  preventDefault(): void;
}

export interface QuitApp {
  exit(code: number): void;
}

export interface QuitLifecycle {
  handleBeforeQuit(event: BeforeQuitEvent): void;
  whenComplete(): Promise<void>;
  isQuitting(): boolean;
}

/** Routes process termination signals to a single quit request. */
export function registerQuitSignalHandlers(input: {
  signals: QuitSignalSource;
  quit: () => void;
}): void {
  let requested = false;
  for (const signal of QUIT_SIGNALS) {
    input.signals.on(signal, () => {
      if (requested) return;
      requested = true;
      input.quit();
    });
  }
}

/**
 * Single-pass quit: the first before-quit closes transport sessions, stops the owned daemon
 * (attached daemons are skipped by the stop callback), then exits with code 0 even when stopping
 * fails. Repeated quit requests are ignored while the first pass is still running.
 */
export function createQuitLifecycle(input: {
  app: QuitApp;
  closeTransportSessions: () => void;
  stopOwnedDaemon: () => Promise<unknown>;
  onStopError?: (error: unknown) => void;
}): QuitLifecycle {
  let quitting: Promise<void> | null = null;
  let exited = false;

  return {
    handleBeforeQuit(event) {
      event.preventDefault();
      if (quitting !== null) return;
      try {
        input.closeTransportSessions();
      } catch (error) {
        input.onStopError?.(error);
      }

      quitting = (async () => {
        try {
          await input.stopOwnedDaemon();
        } catch (error) {
          input.onStopError?.(error);
        }
        if (!exited) {
          exited = true;
          input.app.exit(0);
        }
      })();
    },
    whenComplete() {
      return quitting ?? Promise.resolve();
    },
    isQuitting() {
      return quitting !== null;
    },
  };
}
