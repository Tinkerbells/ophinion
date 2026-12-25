// New file (not derived from Paseo): transport-agnostic source for a shell-owned desktop host.

import type { WebSocketSyncHost, WebSocketSyncHostStatus } from '@ophinion/client/transport';

export type SharedDaemonState = 'starting' | 'running' | 'stopped' | 'errored';

export interface SharedConnectionStatus {
  readonly bridgeAvailable: boolean;
  readonly daemon: { readonly state: SharedDaemonState };
  readonly transport: WebSocketSyncHostStatus | 'unavailable';
  /** Safe, user-facing reason when the connection is unavailable. */
  readonly reason: string | null;
}

/**
 * Shell-owned desktop connection exposed to learning destinations. The host is shared per window
 * and its runtime token stays inside the owner; consumers only borrow the host and observe status.
 */
export interface SharedHostSource {
  /** True only when the desktop preload bridge exists in this window. */
  readonly isDesktop: boolean;
  /** The single shell-owned sync host, or null while the daemon is not ready. */
  readonly host: WebSocketSyncHost | null;
  readonly status: SharedConnectionStatus;
  /** Notifies when the shared host or its daemon/transport status changes. */
  addConnectionListener(listener: () => void): () => void;
}
