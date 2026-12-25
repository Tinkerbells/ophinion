/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef,
 * packages/desktop/src/preload.ts (narrow contextBridge invoke/event pattern).
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { contextBridge, ipcRenderer } from 'electron';
import type { DesktopBridgeEvent } from './bridge-contract.js';

// This preload runs in Electron's sandbox and is tsc-compiled (not bundled), so it MUST
// NOT emit any runtime module load other than "electron": a require() of a local or
// third-party module aborts the sandboxed preload before exposeInMainWorld runs.
// Keep these channel names in sync with bridge-protocol.ts; preload-sandbox.test.ts guards both.
const DESKTOP_BRIDGE_INVOKE_CHANNEL = 'ophinion:desktop:invoke';
const DESKTOP_BRIDGE_EVENT_CHANNEL = 'ophinion:desktop:event';

type DesktopBridgeListener = (event: DesktopBridgeEvent) => void;

interface OphinionDesktopBridge {
  invoke(command: string, payload?: unknown): Promise<unknown>;
  subscribe(listener: DesktopBridgeListener): () => void;
}

const desktopBridge: OphinionDesktopBridge = {
  invoke(command: string, payload?: unknown): Promise<unknown> {
    if (typeof command !== 'string' || command.length === 0) {
      return Promise.reject(new TypeError('Desktop command must be a non-empty string.'));
    }
    return ipcRenderer.invoke(DESKTOP_BRIDGE_INVOKE_CHANNEL, command, payload) as Promise<unknown>;
  },

  subscribe(listener: DesktopBridgeListener): () => void {
    if (typeof listener !== 'function') {
      throw new TypeError('Desktop event listener must be a function.');
    }
    const handler = (_event: Electron.IpcRendererEvent, payload: DesktopBridgeEvent): void => {
      listener(payload);
    };
    ipcRenderer.on(DESKTOP_BRIDGE_EVENT_CHANNEL, handler);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      ipcRenderer.removeListener(DESKTOP_BRIDGE_EVENT_CHANNEL, handler);
    };
  },
};

contextBridge.exposeInMainWorld('ophinionDesktop', desktopBridge);
