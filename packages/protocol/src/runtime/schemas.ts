import { z } from 'zod';
import {
  RUNTIME_CLIENT_ID_MAX_LENGTH,
  RUNTIME_CONNECTION_ID_MAX_LENGTH,
  RUNTIME_DAEMON_ID_MAX_LENGTH,
  RUNTIME_ERROR_TYPE,
  RUNTIME_HELLO_TYPE,
  RUNTIME_PING_TYPE,
  RUNTIME_PONG_TYPE,
  RUNTIME_PROTOCOL_VERSION,
  RUNTIME_REQUEST_ID_MAX_LENGTH,
  RUNTIME_SERVER_VERSION_MAX_LENGTH,
  RUNTIME_SHUTDOWN_RESPONSE_TYPE,
  RUNTIME_SHUTDOWN_TYPE,
  RUNTIME_SUBSCRIPTION_ID_MAX_LENGTH,
  RUNTIME_TIMESTAMP_MAX_LENGTH,
  RUNTIME_TOKEN_MAX_LENGTH,
  RUNTIME_UNSUBSCRIBE_RESPONSE_TYPE,
  RUNTIME_UNSUBSCRIBE_TYPE,
  RUNTIME_WELCOME_TYPE,
} from './descriptor.js';
import { SyncErrorEnvelopeSchema } from '../sync/schemas.js';

// Runtime wire schemas stay structural (no transform/catch/preprocess/strict) and ignore unknown
// object keys for forward compatibility. Required fields and discriminators are never guessed.

const requestId = () => z.string().min(1).max(RUNTIME_REQUEST_ID_MAX_LENGTH);
const clientId = () => z.string().min(1).max(RUNTIME_CLIENT_ID_MAX_LENGTH);
const connectionId = () => z.string().min(1).max(RUNTIME_CONNECTION_ID_MAX_LENGTH);
const subscriptionId = () => z.string().min(1).max(RUNTIME_SUBSCRIPTION_ID_MAX_LENGTH);
const serverVersion = () => z.string().min(1).max(RUNTIME_SERVER_VERSION_MAX_LENGTH);
const token = () => z.string().min(1).max(RUNTIME_TOKEN_MAX_LENGTH);
const timestamp = () => z.string().min(1).max(RUNTIME_TIMESTAMP_MAX_LENGTH);
const protocolVersion = () => z.literal(RUNTIME_PROTOCOL_VERSION);

export const RuntimeRequestIdSchema = requestId();
export const RuntimeClientIdSchema = clientId();
export const RuntimeConnectionIdSchema = connectionId();
export const RuntimeSubscriptionIdSchema = subscriptionId();
export const RuntimeServerVersionSchema = serverVersion();
export const RuntimeTokenSchema = token();
export const RuntimeTimestampSchema = timestamp();
export const RuntimeProtocolVersionSchema = protocolVersion();

export const RuntimeHelloSchema = z.object({
  type: z.literal(RUNTIME_HELLO_TYPE),
  requestId: requestId(),
  clientId: clientId(),
  token: token(),
  protocolVersion: protocolVersion(),
});

export const RuntimeWelcomePayloadSchema = z.object({
  requestId: requestId(),
  protocolVersion: protocolVersion(),
  serverVersion: serverVersion(),
  connectionId: connectionId(),
  daemonId: z.string().min(1).max(RUNTIME_DAEMON_ID_MAX_LENGTH).optional(),
});

export const RuntimeWelcomeSchema = z.object({
  type: z.literal(RUNTIME_WELCOME_TYPE),
  payload: RuntimeWelcomePayloadSchema,
});

export const RuntimePingSchema = z.object({
  type: z.literal(RUNTIME_PING_TYPE),
  requestId: requestId(),
  sentAt: timestamp().optional(),
});

export const RuntimePongPayloadSchema = z.object({
  requestId: requestId(),
  sentAt: timestamp().optional(),
  receivedAt: timestamp(),
});

export const RuntimePongSchema = z.object({
  type: z.literal(RUNTIME_PONG_TYPE),
  payload: RuntimePongPayloadSchema,
});

export const RuntimeUnsubscribeSchema = z.object({
  type: z.literal(RUNTIME_UNSUBSCRIBE_TYPE),
  requestId: requestId(),
  subscriptionId: subscriptionId(),
});

export const RuntimeUnsubscribeResponsePayloadSchema = z.object({
  requestId: requestId(),
  released: z.literal(true),
});

export const RuntimeUnsubscribeResponseSchema = z.object({
  type: z.literal(RUNTIME_UNSUBSCRIBE_RESPONSE_TYPE),
  payload: RuntimeUnsubscribeResponsePayloadSchema,
});

export const RuntimeShutdownSchema = z.object({
  type: z.literal(RUNTIME_SHUTDOWN_TYPE),
  requestId: requestId(),
});

export const RuntimeShutdownResponsePayloadSchema = z.object({
  requestId: requestId(),
  shuttingDown: z.literal(true),
});

export const RuntimeShutdownResponseSchema = z.object({
  type: z.literal(RUNTIME_SHUTDOWN_RESPONSE_TYPE),
  payload: RuntimeShutdownResponsePayloadSchema,
});

export const RuntimeErrorPayloadSchema = z.object({
  requestId: requestId().optional(),
  error: SyncErrorEnvelopeSchema,
});

export const RuntimeErrorSchema = z.object({
  type: z.literal(RUNTIME_ERROR_TYPE),
  payload: RuntimeErrorPayloadSchema,
});

export const RuntimeMessageSchema = z.discriminatedUnion('type', [
  RuntimeHelloSchema,
  RuntimeWelcomeSchema,
  RuntimePingSchema,
  RuntimePongSchema,
  RuntimeUnsubscribeSchema,
  RuntimeUnsubscribeResponseSchema,
  RuntimeShutdownSchema,
  RuntimeShutdownResponseSchema,
  RuntimeErrorSchema,
]);
