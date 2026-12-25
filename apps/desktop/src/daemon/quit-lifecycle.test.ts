import { describe, expect, it } from 'vitest';
import {
  createQuitLifecycle,
  registerQuitSignalHandlers,
  type QuitSignalSource,
} from './quit-lifecycle.js';

function createSignalSource() {
  const listeners = new Map<NodeJS.Signals, Array<() => void>>();
  const source: QuitSignalSource = {
    on(signal, listener) {
      const list = listeners.get(signal) ?? [];
      list.push(listener);
      listeners.set(signal, list);
    },
  };
  return {
    source,
    emit(signal: NodeJS.Signals) {
      for (const listener of listeners.get(signal) ?? []) listener();
    },
  };
}

describe('quit signal routing', () => {
  for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM'] as const) {
    it(`routes ${signal} to quit`, () => {
      const signals = createSignalSource();
      let quitCalls = 0;
      registerQuitSignalHandlers({
        signals: signals.source,
        quit: () => {
          quitCalls += 1;
        },
      });
      signals.emit(signal);
      expect(quitCalls).toBe(1);
    });
  }

  it('routes repeated signals to one quit request', () => {
    const signals = createSignalSource();
    let quitCalls = 0;
    registerQuitSignalHandlers({
      signals: signals.source,
      quit: () => {
        quitCalls += 1;
      },
    });
    signals.emit('SIGINT');
    signals.emit('SIGTERM');
    signals.emit('SIGHUP');
    expect(quitCalls).toBe(1);
  });
});

describe('single-pass quit lifecycle', () => {
  it('closes sessions, stops the owned daemon, exits once and ignores repeated quit', async () => {
    const { promise: stopGate, resolve: resolveStop } = Promise.withResolvers<void>();
    const exits: number[] = [];
    let preventDefaults = 0;
    let closeCalls = 0;
    let stopCalls = 0;
    const lifecycle = createQuitLifecycle({
      app: {
        exit(code) {
          exits.push(code);
        },
      },
      closeTransportSessions: () => {
        closeCalls += 1;
      },
      stopOwnedDaemon: async () => {
        stopCalls += 1;
        await stopGate;
      },
    });

    const event = {
      preventDefault() {
        preventDefaults += 1;
      },
    };
    lifecycle.handleBeforeQuit(event);
    expect(lifecycle.isQuitting()).toBe(true);
    expect(preventDefaults).toBe(1);
    expect(closeCalls).toBe(1);
    expect(stopCalls).toBe(1);
    expect(exits).toEqual([]);

    // Repeated quit requests while the first pass runs must not start a second stop.
    lifecycle.handleBeforeQuit(event);
    expect(preventDefaults).toBe(2);
    expect(closeCalls).toBe(1);
    expect(stopCalls).toBe(1);

    resolveStop();
    await lifecycle.whenComplete();
    expect(exits).toEqual([0]);

    lifecycle.handleBeforeQuit(event);
    await lifecycle.whenComplete();
    expect(closeCalls).toBe(1);
    expect(stopCalls).toBe(1);
    expect(exits).toEqual([0]);
  });

  it('exits with code 0 even when stopping fails', async () => {
    const exits: number[] = [];
    const errors: unknown[] = [];
    const lifecycle = createQuitLifecycle({
      app: {
        exit(code) {
          exits.push(code);
        },
      },
      closeTransportSessions: () => undefined,
      stopOwnedDaemon: async () => {
        throw new Error('stop failed');
      },
      onStopError: (error) => errors.push(error),
    });

    lifecycle.handleBeforeQuit({ preventDefault: () => undefined });
    await lifecycle.whenComplete();

    expect(errors).toHaveLength(1);
    expect(exits).toEqual([0]);
  });
});
