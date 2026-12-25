// Zero-Zod runtime control contract. Thin clients and CLI commands import this module at
// startup, so it must never import zod or any other runtime module. Wire schemas live in
// ./schemas.ts.

import type { SyncErrorEnvelope } from '../sync/descriptor.js';

export const RUNTIME_PROTOCOL_VERSION = 2;

export type RuntimeProtocolVersion = typeof RUNTIME_PROTOCOL_VERSION;

export const RUNTIME_HELLO_TYPE = 'runtime.hello';
export const RUNTIME_WELCOME_TYPE = 'runtime.welcome';
export const RUNTIME_PING_TYPE = 'runtime.ping';
export const RUNTIME_PONG_TYPE = 'runtime.pong';
export const RUNTIME_UNSUBSCRIBE_TYPE = 'runtime.unsubscribe';
export const RUNTIME_UNSUBSCRIBE_RESPONSE_TYPE = 'runtime.unsubscribe.response';
export const RUNTIME_SHUTDOWN_TYPE = 'runtime.shutdown';
export const RUNTIME_SHUTDOWN_RESPONSE_TYPE = 'runtime.shutdown.response';
export const RUNTIME_ERROR_TYPE = 'runtime.error';

/** Published runtime message types. Tuple order is part of the contract. */
export const RUNTIME_MESSAGE_TYPES = [
  RUNTIME_HELLO_TYPE,
  RUNTIME_WELCOME_TYPE,
  RUNTIME_PING_TYPE,
  RUNTIME_PONG_TYPE,
  RUNTIME_UNSUBSCRIBE_TYPE,
  RUNTIME_UNSUBSCRIBE_RESPONSE_TYPE,
  RUNTIME_SHUTDOWN_TYPE,
  RUNTIME_SHUTDOWN_RESPONSE_TYPE,
  RUNTIME_ERROR_TYPE,
] as const;

export type RuntimeMessageType = (typeof RUNTIME_MESSAGE_TYPES)[number];

export const RUNTIME_REQUEST_ID_MAX_LENGTH = 128;
export const RUNTIME_CLIENT_ID_MAX_LENGTH = 128;
export const RUNTIME_CONNECTION_ID_MAX_LENGTH = 128;
export const RUNTIME_SUBSCRIPTION_ID_MAX_LENGTH = 128;
export const RUNTIME_SERVER_VERSION_MAX_LENGTH = 64;
export const RUNTIME_DAEMON_ID_MAX_LENGTH = 128;
export const RUNTIME_TOKEN_MAX_LENGTH = 512;
export const RUNTIME_TIMESTAMP_MAX_LENGTH = 64;

/**
 * Handshake: the client proves knowledge of the local runtime token and proposes its protocol
 * version. The host answers `runtime.welcome` or closes with `unauthorized`/`unsupported`.
 */
export interface RuntimeHelloRequest {
  type: typeof RUNTIME_HELLO_TYPE;
  requestId: string;
  clientId: string;
  token: string;
  protocolVersion: RuntimeProtocolVersion;
}

export interface RuntimeWelcomePayload {
  requestId: string;
  protocolVersion: RuntimeProtocolVersion;
  serverVersion: string;
  connectionId: string;
  /** Stable non-secret daemon identity for catalog cache scoping; absent on older daemons. */
  daemonId?: string;
}

export interface RuntimeWelcomeResponse {
  type: typeof RUNTIME_WELCOME_TYPE;
  payload: RuntimeWelcomePayload;
}

/** Liveness probe; the optional timestamp is echoed in the pong when present. */
export interface RuntimePingRequest {
  type: typeof RUNTIME_PING_TYPE;
  requestId: string;
  sentAt?: string;
}

export interface RuntimePongPayload {
  requestId: string;
  sentAt?: string;
  receivedAt: string;
}

export interface RuntimePongResponse {
  type: typeof RUNTIME_PONG_TYPE;
  payload: RuntimePongPayload;
}

/** Releases one subscription owned by the connection that sends this request. */
export interface RuntimeUnsubscribeRequest {
  type: typeof RUNTIME_UNSUBSCRIBE_TYPE;
  requestId: string;
  subscriptionId: string;
}

export interface RuntimeUnsubscribeResponsePayload {
  requestId: string;
  released: true;
}

export interface RuntimeUnsubscribeResponse {
  type: typeof RUNTIME_UNSUBSCRIBE_RESPONSE_TYPE;
  payload: RuntimeUnsubscribeResponsePayload;
}

/** Requests a graceful daemon shutdown whose acknowledgement precedes resource teardown. */
export interface RuntimeShutdownRequest {
  type: typeof RUNTIME_SHUTDOWN_TYPE;
  requestId: string;
}

export interface RuntimeShutdownResponsePayload {
  requestId: string;
  shuttingDown: true;
}

export interface RuntimeShutdownResponse {
  type: typeof RUNTIME_SHUTDOWN_RESPONSE_TYPE;
  payload: RuntimeShutdownResponsePayload;
}

/** Transport/control failure envelope. `requestId` is absent when no request could be correlated. */
export interface RuntimeErrorPayload {
  requestId?: string;
  error: SyncErrorEnvelope;
}

export interface RuntimeErrorResponse {
  type: typeof RUNTIME_ERROR_TYPE;
  payload: RuntimeErrorPayload;
}

export type RuntimeControlRequest =
  RuntimeHelloRequest | RuntimePingRequest | RuntimeUnsubscribeRequest | RuntimeShutdownRequest;

export type RuntimeControlResponse =
  | RuntimeWelcomeResponse
  | RuntimePongResponse
  | RuntimeUnsubscribeResponse
  | RuntimeShutdownResponse
  | RuntimeErrorResponse;

export type RuntimeMessage = RuntimeControlRequest | RuntimeControlResponse;

export function isRuntimeMessageType(value: unknown): value is RuntimeMessageType {
  return typeof value === 'string' && (RUNTIME_MESSAGE_TYPES as readonly string[]).includes(value);
}

/**
 * Protocol version guard. Callers that must distinguish an unsupported version from a malformed
 * frame inspect the raw `protocolVersion` with this before schema validation rejects it.
 */
export function isSupportedRuntimeProtocolVersion(value: unknown): value is RuntimeProtocolVersion {
  return value === RUNTIME_PROTOCOL_VERSION;
}
