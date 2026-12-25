// Transport entry: WebSocket SyncHost adapter for the daemon runtime.
export {
  DESKTOP_BRIDGE_COMMANDS,
  createDesktopBridgeConnection,
  isDesktopStatus,
  isOphinionDesktopApi,
  type DesktopBridgeChannel,
  type DesktopBridgeConnection,
  type DesktopBridgeEvent,
  type DesktopConnectionDetails,
  type DesktopDaemonOwnership,
  type DesktopDaemonState,
  type DesktopEndpoint,
  type DesktopStatus,
  type DesktopTransportEvent,
  type OphinionDesktopApi,
} from './desktop-bridge.js';
export {
  WebSocketSyncHost,
  type WebSocketChannel,
  type WebSocketConstructor,
  type WebSocketErrorReporter,
  type WebSocketFactory,
  type WebSocketLike,
  type WebSocketStatusListener,
  type WebSocketSyncHostOptions,
  type WebSocketSyncHostStatus,
} from './web-socket-host.js';
