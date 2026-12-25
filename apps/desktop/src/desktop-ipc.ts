import {
  MAX_TRANSPORT_SESSIONS_PER_WINDOW,
  isDesktopConnection,
  isDesktopStatus,
  parseDesktopInvoke,
  type DesktopBridgeEvent,
  type DesktopConnection,
  type DesktopStatus,
  type DesktopTransportEvent,
} from './bridge-protocol.js';
import { DesktopConnectionError } from './connection.js';
import { createLocalTransportManager, type LocalTransportManager } from './local-transport.js';

export interface DesktopIpcWindowRegistration {
  webContentsId: number;
  sendEvent: (event: DesktopBridgeEvent) => void;
}

export interface DesktopIpcWindowHandle {
  dispose(): void;
}

export interface DesktopIpcRegistryDependencies {
  getStatus: () => DesktopStatus;
  getConnection: () => Promise<DesktopConnection>;
  maxSessionsPerWindow?: number;
  createTransportManager?: (
    emit: (sessionId: string, event: DesktopTransportEvent) => void,
    maxSessions: number,
  ) => LocalTransportManager;
}

export interface DesktopIpcRegistry {
  registerWindow(input: DesktopIpcWindowRegistration): DesktopIpcWindowHandle;
  invoke(senderId: number, command: unknown, payload?: unknown): Promise<unknown>;
  broadcastStatus(status: DesktopStatus): void;
  closeWindow(senderId: number): void;
  resetWindow(senderId: number): void;
  closeAll(): void;
  windowCount(): number;
}

interface WindowEntry {
  readonly sendEvent: (event: DesktopBridgeEvent) => void;
  manager: LocalTransportManager | null;
}

function connectionFailure(error: unknown): Error {
  if (error instanceof DesktopConnectionError) {
    return new Error(error.message);
  }
  return new Error('Local daemon connection is unavailable.');
}

export function createDesktopIpcRegistry(deps: DesktopIpcRegistryDependencies): DesktopIpcRegistry {
  const maxSessionsPerWindow = deps.maxSessionsPerWindow ?? MAX_TRANSPORT_SESSIONS_PER_WINDOW;
  const createManager =
    deps.createTransportManager ??
    ((emit: (sessionId: string, event: DesktopTransportEvent) => void, maxSessions: number) =>
      createLocalTransportManager({ emitEvent: emit, maxSessions }));
  const windows = new Map<number, WindowEntry>();

  function closeWindow(senderId: number): void {
    const entry = windows.get(senderId);
    if (!entry) return;
    windows.delete(senderId);
    entry.manager?.closeAll();
    entry.manager = null;
  }

  function resetWindow(senderId: number): void {
    const entry = windows.get(senderId);
    if (!entry || !entry.manager || entry.manager.sessionCount() === 0) return;
    entry.manager.closeAll();
    entry.manager = null;
    entry.manager = createWindowManager(senderId, entry);
  }

  function sendToEntry(entry: WindowEntry, event: DesktopBridgeEvent): void {
    try {
      entry.sendEvent(event);
    } catch {
      // A window can be destroyed between the check and delivery.
    }
  }

  function createWindowManager(senderId: number, entry: WindowEntry): LocalTransportManager {
    const manager = createManager((sessionId, event) => {
      if (windows.get(senderId) !== entry || entry.manager !== manager) return;
      sendToEntry(entry, { kind: 'transport', sessionId, event });
    }, maxSessionsPerWindow);
    return manager;
  }

  function registerWindow(input: DesktopIpcWindowRegistration): DesktopIpcWindowHandle {
    if (windows.has(input.webContentsId)) {
      throw new Error('Desktop window is already registered.');
    }
    const entry: WindowEntry = { sendEvent: input.sendEvent, manager: null };
    entry.manager = createWindowManager(input.webContentsId, entry);
    windows.set(input.webContentsId, entry);
    return {
      dispose() {
        if (windows.get(input.webContentsId) !== entry) return;
        closeWindow(input.webContentsId);
      },
    };
  }

  async function activeConnection(): Promise<DesktopConnection> {
    let connection: DesktopConnection;
    try {
      connection = await deps.getConnection();
    } catch (error) {
      throw connectionFailure(error);
    }
    if (!isDesktopConnection(connection)) {
      throw new Error('Local daemon connection is unavailable.');
    }
    return {
      endpoint: { kind: connection.endpoint.kind, path: connection.endpoint.path },
      token: connection.token,
    };
  }

  async function invoke(senderId: number, command: unknown, payload?: unknown): Promise<unknown> {
    const parsed = parseDesktopInvoke(command, payload);
    const entry = windows.get(senderId);
    if (!entry) throw new Error('Desktop bridge window is not registered.');
    const manager = entry.manager;
    if (!manager) throw new Error('Desktop window transport is unavailable.');

    switch (parsed.command) {
      case 'desktop.status.get': {
        const status = deps.getStatus();
        if (!isDesktopStatus(status)) {
          throw new Error('Desktop status is unavailable.');
        }
        return { ...status };
      }
      case 'desktop.connection.get':
        return activeConnection();
      case 'desktop.transport.open': {
        const connection = await activeConnection();
        if (
          connection.endpoint.kind !== parsed.endpoint.kind ||
          connection.endpoint.path !== parsed.endpoint.path
        ) {
          throw new Error('Desktop transport endpoint does not match the active local daemon.');
        }
        if (manager.sessionCount() >= maxSessionsPerWindow) {
          throw new Error('Maximum desktop transport sessions reached.');
        }
        return { sessionId: manager.open(parsed.endpoint) };
      }
      case 'desktop.transport.send':
        await manager.send(parsed.sessionId, parsed.data);
        return null;
      case 'desktop.transport.close':
        manager.close(parsed.sessionId);
        return null;
    }
  }

  function broadcastStatus(status: DesktopStatus): void {
    if (!isDesktopStatus(status)) {
      throw new TypeError('Desktop status is invalid.');
    }
    const event: DesktopBridgeEvent = { kind: 'status', status: { ...status } };
    for (const entry of windows.values()) sendToEntry(entry, event);
  }

  function closeAll(): void {
    for (const senderId of [...windows.keys()]) closeWindow(senderId);
  }

  return {
    registerWindow,
    invoke,
    broadcastStatus,
    closeWindow,
    resetWindow,
    closeAll,
    windowCount: () => windows.size,
  };
}
