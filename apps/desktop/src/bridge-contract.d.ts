// Shared desktop bridge contract types. Kept in a declaration file so the tsc-compiled
// preload can import types without pulling any runtime module into its output.

export type DesktopEndpointKind = 'unix' | 'pipe';

export interface DesktopEndpoint {
  kind: DesktopEndpointKind;
  path: string;
}

export interface DesktopConnection {
  endpoint: DesktopEndpoint;
  token: string;
}

export type DesktopStatusState = 'starting' | 'running' | 'stopped' | 'errored';
export type DesktopStatusOwnership = 'owned' | 'attached' | 'none';

export interface DesktopStatus {
  state: DesktopStatusState;
  ownership: DesktopStatusOwnership;
  reason?: string;
}

export type DesktopTransportEvent =
  | { type: 'open' }
  | { type: 'message'; data: string }
  | { type: 'close'; code?: number; reason?: string }
  | { type: 'error'; message: string };

export type DesktopBridgeEvent =
  | { kind: 'status'; status: DesktopStatus }
  | { kind: 'transport'; sessionId: string; event: DesktopTransportEvent };

export type DesktopBridgeCommand =
  | 'desktop.status.get'
  | 'desktop.connection.get'
  | 'desktop.transport.open'
  | 'desktop.transport.send'
  | 'desktop.transport.close';

export type ParsedDesktopInvoke =
  | { command: 'desktop.status.get' }
  | { command: 'desktop.connection.get' }
  | { command: 'desktop.transport.open'; endpoint: DesktopEndpoint }
  | { command: 'desktop.transport.send'; sessionId: string; data: string }
  | { command: 'desktop.transport.close'; sessionId: string };
