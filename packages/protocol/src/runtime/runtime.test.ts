import { readFileSync } from 'node:fs';
import { describe, expect, expectTypeOf, test } from 'vitest';
import { z } from 'zod';
import { createSyncErrorEnvelope, SYNC_ERROR_CODES } from '../sync/errors.js';
import { SyncErrorEnvelopeSchema } from '../sync/schemas.js';
import {
  RUNTIME_CLIENT_ID_MAX_LENGTH,
  RUNTIME_CONNECTION_ID_MAX_LENGTH,
  RUNTIME_ERROR_TYPE,
  RUNTIME_HELLO_TYPE,
  RUNTIME_MESSAGE_TYPES,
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
  isRuntimeMessageType,
  isSupportedRuntimeProtocolVersion,
  type RuntimeErrorResponse,
  type RuntimeHelloRequest,
  type RuntimeMessage,
  type RuntimePingRequest,
  type RuntimePongResponse,
  type RuntimeProtocolVersion,
  type RuntimeShutdownRequest,
  type RuntimeShutdownResponse,
  type RuntimeUnsubscribeRequest,
  type RuntimeUnsubscribeResponse,
  type RuntimeWelcomeResponse,
} from './descriptor.js';
import * as descriptor from './descriptor.js';
import * as runtimeIndex from './index.js';
import * as schemas from './schemas.js';

const errorEnvelope = createSyncErrorEnvelope({
  code: 'unauthorized',
  message: 'Runtime token required',
  domainCode: 'runtime.token',
});

const hello: RuntimeHelloRequest = {
  type: 'runtime.hello',
  requestId: 'req-1',
  clientId: 'client-1',
  token: 'token-value',
  protocolVersion: RUNTIME_PROTOCOL_VERSION,
};

const welcome: RuntimeWelcomeResponse = {
  type: 'runtime.welcome',
  payload: {
    requestId: 'req-1',
    protocolVersion: RUNTIME_PROTOCOL_VERSION,
    serverVersion: '0.1.0',
    connectionId: 'conn-1',
  },
};

const ping: RuntimePingRequest = {
  type: 'runtime.ping',
  requestId: 'req-2',
  sentAt: '2026-12-25T00:00:00.000Z',
};

const pong: RuntimePongResponse = {
  type: 'runtime.pong',
  payload: {
    requestId: 'req-2',
    sentAt: '2026-12-25T00:00:00.000Z',
    receivedAt: '2026-12-25T00:00:01.000Z',
  },
};

const unsubscribe: RuntimeUnsubscribeRequest = {
  type: 'runtime.unsubscribe',
  requestId: 'req-3',
  subscriptionId: 'sub-1',
};

const unsubscribeResponse: RuntimeUnsubscribeResponse = {
  type: 'runtime.unsubscribe.response',
  payload: { requestId: 'req-3', released: true },
};

const shutdown: RuntimeShutdownRequest = {
  type: 'runtime.shutdown',
  requestId: 'req-4',
};

const shutdownResponse: RuntimeShutdownResponse = {
  type: 'runtime.shutdown.response',
  payload: { requestId: 'req-4', shuttingDown: true },
};

const runtimeError: RuntimeErrorResponse = {
  type: 'runtime.error',
  payload: { requestId: 'req-4', error: errorEnvelope },
};

const FORBIDDEN_SCHEMA_TYPES = new Set(['transform', 'pipe', 'catch', 'preprocess']);

interface SchemaDefRecord {
  type?: unknown;
  catchall?: unknown;
  [key: string]: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function schemaDef(schema: unknown): SchemaDefRecord {
  if (!isRecord(schema) || !isRecord(schema._zod) || !isRecord(schema._zod.def)) {
    throw new Error('expected a Zod schema definition');
  }
  return schema._zod.def;
}

function collectSchemas(root: z.ZodType): Array<{ def: SchemaDefRecord; path: string }> {
  const found: Array<{ def: SchemaDefRecord; path: string }> = [];
  const seen = new Set<unknown>();

  const visit = (node: unknown, path: string): void => {
    if (!node || typeof node !== 'object' || seen.has(node)) return;
    if (node instanceof z.ZodType) {
      seen.add(node);
      const def = schemaDef(node);
      found.push({ def, path });
      for (const [key, value] of Object.entries(def)) {
        if (key === 'checks') continue;
        visit(value, `${path}.${key}`);
      }
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((child, index) => visit(child, `${path}[${index}]`));
      return;
    }
    seen.add(node);
    for (const [key, value] of Object.entries(node)) {
      visit(value, `${path}.${key}`);
    }
  };

  visit(root, 'schema');
  return found;
}

describe('runtime descriptor contract', () => {
  test('publishes message types, bounds and version guard', () => {
    expect(RUNTIME_PROTOCOL_VERSION).toBe(7);
    expect(RUNTIME_MESSAGE_TYPES).toEqual([
      'runtime.hello',
      'runtime.welcome',
      'runtime.ping',
      'runtime.pong',
      'runtime.unsubscribe',
      'runtime.unsubscribe.response',
      'runtime.shutdown',
      'runtime.shutdown.response',
      'runtime.error',
    ]);
    expect(RUNTIME_HELLO_TYPE).toBe('runtime.hello');
    expect(RUNTIME_WELCOME_TYPE).toBe('runtime.welcome');
    expect(RUNTIME_PING_TYPE).toBe('runtime.ping');
    expect(RUNTIME_PONG_TYPE).toBe('runtime.pong');
    expect(RUNTIME_UNSUBSCRIBE_TYPE).toBe('runtime.unsubscribe');
    expect(RUNTIME_UNSUBSCRIBE_RESPONSE_TYPE).toBe('runtime.unsubscribe.response');
    expect(RUNTIME_SHUTDOWN_TYPE).toBe('runtime.shutdown');
    expect(RUNTIME_SHUTDOWN_RESPONSE_TYPE).toBe('runtime.shutdown.response');
    expect(RUNTIME_ERROR_TYPE).toBe('runtime.error');
    expect(RUNTIME_REQUEST_ID_MAX_LENGTH).toBeGreaterThan(0);
    expect(RUNTIME_CLIENT_ID_MAX_LENGTH).toBeGreaterThan(0);
    expect(RUNTIME_CONNECTION_ID_MAX_LENGTH).toBeGreaterThan(0);
    expect(RUNTIME_SUBSCRIPTION_ID_MAX_LENGTH).toBeGreaterThan(0);
    expect(RUNTIME_SERVER_VERSION_MAX_LENGTH).toBeGreaterThan(0);
    expect(RUNTIME_TOKEN_MAX_LENGTH).toBeGreaterThan(0);
    expect(RUNTIME_TIMESTAMP_MAX_LENGTH).toBeGreaterThan(0);

    for (const type of RUNTIME_MESSAGE_TYPES) {
      expect(isRuntimeMessageType(type), type).toBe(true);
    }
    for (const type of ['runtime.unknown', 'hello', '', null, 42]) {
      expect(isRuntimeMessageType(type), String(type)).toBe(false);
    }

    expect(isSupportedRuntimeProtocolVersion(RUNTIME_PROTOCOL_VERSION)).toBe(true);
    for (const version of [0, 1, 2, 3, 4, 5, 6, -1, 1.5, '7', null, undefined]) {
      expect(isSupportedRuntimeProtocolVersion(version), String(version)).toBe(false);
    }
    expectTypeOf<RuntimeProtocolVersion>().toEqualTypeOf<7>();
  });

  test('descriptor has no runtime imports or zod dependency', () => {
    const source = readFileSync(new URL('./descriptor.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/from ['"]zod['"]/);
    expect(source).not.toMatch(/require\(['"]zod['"]\)/);
    expect(source).not.toMatch(/^import\s+(?!type\b)/m);
    expect(source).not.toMatch(/^import\s*['"]/m);
  });

  test('index re-exports descriptor and schemas', () => {
    expect(runtimeIndex.RUNTIME_PROTOCOL_VERSION).toBe(descriptor.RUNTIME_PROTOCOL_VERSION);
    expect(runtimeIndex.isRuntimeMessageType).toBe(descriptor.isRuntimeMessageType);
    expect(runtimeIndex.RuntimeHelloSchema).toBe(schemas.RuntimeHelloSchema);
    expect(runtimeIndex.RuntimeMessageSchema).toBe(schemas.RuntimeMessageSchema);
  });
});

describe('runtime schemas round-trips and unknown keys', () => {
  test('valid messages round-trip through their schemas', () => {
    expect(schemas.RuntimeHelloSchema.parse(hello)).toEqual(hello);
    expect(schemas.RuntimeWelcomeSchema.parse(welcome)).toEqual(welcome);
    expect(schemas.RuntimePingSchema.parse(ping)).toEqual(ping);
    expect(schemas.RuntimePongSchema.parse(pong)).toEqual(pong);
    expect(schemas.RuntimeUnsubscribeSchema.parse(unsubscribe)).toEqual(unsubscribe);
    expect(schemas.RuntimeUnsubscribeResponseSchema.parse(unsubscribeResponse)).toEqual(
      unsubscribeResponse,
    );
    expect(schemas.RuntimeShutdownSchema.parse(shutdown)).toEqual(shutdown);
    expect(schemas.RuntimeShutdownResponseSchema.parse(shutdownResponse)).toEqual(shutdownResponse);
    expect(schemas.RuntimeErrorSchema.parse(runtimeError)).toEqual(runtimeError);

    const withoutSentAt: RuntimePingRequest = { type: 'runtime.ping', requestId: 'req-5' };
    expect(schemas.RuntimePingSchema.parse(withoutSentAt)).toEqual(withoutSentAt);
    const pongWithoutSentAt: RuntimePongResponse = {
      type: 'runtime.pong',
      payload: { requestId: 'req-5', receivedAt: '2026-12-25T00:00:01.000Z' },
    };
    expect(schemas.RuntimePongSchema.parse(pongWithoutSentAt)).toEqual(pongWithoutSentAt);
    const welcomeWithDaemonId: RuntimeWelcomeResponse = {
      ...welcome,
      payload: { ...welcome.payload, daemonId: 'daemon-identity-1234567890' },
    };
    expect(schemas.RuntimeWelcomeSchema.parse(welcomeWithDaemonId)).toEqual(welcomeWithDaemonId);
    expect(
      schemas.RuntimeWelcomeSchema.safeParse({
        ...welcome,
        payload: { ...welcome.payload, daemonId: '' },
      }).success,
    ).toBe(false);
    const errorWithoutRequestId: RuntimeErrorResponse = {
      type: 'runtime.error',
      payload: { error: errorEnvelope },
    };
    expect(schemas.RuntimeErrorSchema.parse(errorWithoutRequestId)).toEqual(errorWithoutRequestId);
  });

  test('message union parses every published variant', () => {
    const messages: RuntimeMessage[] = [
      hello,
      welcome,
      ping,
      pong,
      unsubscribe,
      unsubscribeResponse,
      shutdown,
      shutdownResponse,
      runtimeError,
    ];
    for (const message of messages) {
      expect(schemas.RuntimeMessageSchema.parse(message), message.type).toEqual(message);
    }
  });

  test('strips unknown keys at every object level', () => {
    expect(schemas.RuntimeHelloSchema.parse({ ...hello, extra: 'ignored' })).toEqual(hello);
    expect(
      schemas.RuntimeWelcomeSchema.parse({
        ...welcome,
        extra: 'ignored',
        payload: { ...welcome.payload, extra: 'ignored' },
      }),
    ).toEqual(welcome);
    expect(schemas.RuntimePingSchema.parse({ ...ping, extra: 'ignored' })).toEqual(ping);
    expect(
      schemas.RuntimePongSchema.parse({
        ...pong,
        extra: 'ignored',
        payload: { ...pong.payload, extra: 'ignored' },
      }),
    ).toEqual(pong);
    expect(schemas.RuntimeUnsubscribeSchema.parse({ ...unsubscribe, extra: 'ignored' })).toEqual(
      unsubscribe,
    );
    expect(
      schemas.RuntimeUnsubscribeResponseSchema.parse({
        ...unsubscribeResponse,
        extra: 'ignored',
        payload: { ...unsubscribeResponse.payload, extra: 'ignored' },
      }),
    ).toEqual(unsubscribeResponse);
    expect(schemas.RuntimeShutdownSchema.parse({ ...shutdown, extra: 'ignored' })).toEqual(
      shutdown,
    );
    expect(
      schemas.RuntimeShutdownResponseSchema.parse({
        ...shutdownResponse,
        extra: 'ignored',
        payload: { ...shutdownResponse.payload, extra: 'ignored' },
      }),
    ).toEqual(shutdownResponse);
    expect(
      schemas.RuntimeErrorSchema.parse({
        ...runtimeError,
        extra: 'ignored',
        payload: {
          ...runtimeError.payload,
          extra: 'ignored',
          error: { ...errorEnvelope, stack: 'not part of the contract' },
        },
      }),
    ).toEqual(runtimeError);
  });

  test('schemas remain structural without transforms or strict objects', () => {
    const roots: Array<[string, z.ZodType]> = [
      ['hello', schemas.RuntimeHelloSchema],
      ['welcome', schemas.RuntimeWelcomeSchema],
      ['ping', schemas.RuntimePingSchema],
      ['pong', schemas.RuntimePongSchema],
      ['unsubscribe', schemas.RuntimeUnsubscribeSchema],
      ['unsubscribe.response', schemas.RuntimeUnsubscribeResponseSchema],
      ['shutdown', schemas.RuntimeShutdownSchema],
      ['shutdown.response', schemas.RuntimeShutdownResponseSchema],
      ['error', schemas.RuntimeErrorSchema],
      ['message', schemas.RuntimeMessageSchema],
    ];
    for (const [label, root] of roots) {
      for (const { def, path } of collectSchemas(root)) {
        expect(FORBIDDEN_SCHEMA_TYPES.has(String(def.type)), `${label}:${path}`).toBe(false);
        if (def.type === 'object' && def.catchall) {
          expect(schemaDef(def.catchall).type, `${label}:${path}`).not.toBe('never');
        }
      }
    }
  });
});

describe('runtime schemas reject malformed messages and bounds violations', () => {
  test('rejects unknown variants, missing fields and wrong shapes', () => {
    const unknown = { ...hello, type: 'runtime.unknown' };
    expect(schemas.RuntimeMessageSchema.safeParse(unknown).success).toBe(false);
    expect(
      schemas.RuntimeHelloSchema.safeParse({ ...hello, type: 'runtime.welcome' }).success,
    ).toBe(false);
    expect(schemas.RuntimeHelloSchema.safeParse({ requestId: 'req-1' }).success).toBe(false);
    expect(schemas.RuntimeWelcomeSchema.safeParse({ ...welcome, payload: null }).success).toBe(
      false,
    );
    expect(
      schemas.RuntimeWelcomeSchema.safeParse({
        ...welcome,
        payload: { ...welcome.payload, connectionId: undefined },
      }).success,
    ).toBe(false);
    expect(schemas.RuntimePingSchema.safeParse({ ...ping, sentAt: 42 }).success).toBe(false);
    expect(
      schemas.RuntimePongSchema.safeParse({
        ...pong,
        payload: { requestId: 'req-2', sentAt: pong.payload.sentAt },
      }).success,
    ).toBe(false);
    expect(
      schemas.RuntimeUnsubscribeResponseSchema.safeParse({
        ...unsubscribeResponse,
        payload: { ...unsubscribeResponse.payload, released: false },
      }).success,
    ).toBe(false);
    expect(
      schemas.RuntimeUnsubscribeResponseSchema.safeParse({
        ...unsubscribeResponse,
        payload: { requestId: 'req-3' },
      }).success,
    ).toBe(false);
    expect(
      schemas.RuntimeShutdownSchema.safeParse({ ...shutdown, type: 'runtime.error' }).success,
    ).toBe(false);
    expect(schemas.RuntimeShutdownSchema.safeParse({ type: 'runtime.shutdown' }).success).toBe(
      false,
    );
    expect(
      schemas.RuntimeShutdownResponseSchema.safeParse({
        ...shutdownResponse,
        payload: { ...shutdownResponse.payload, shuttingDown: false },
      }).success,
    ).toBe(false);
    expect(
      schemas.RuntimeShutdownResponseSchema.safeParse({
        ...shutdownResponse,
        payload: { requestId: 'req-4' },
      }).success,
    ).toBe(false);
    expect(
      schemas.RuntimeErrorSchema.safeParse({ type: 'runtime.error', payload: {} }).success,
    ).toBe(false);
    expect(schemas.RuntimeErrorSchema.safeParse({ ...runtimeError, payload: null }).success).toBe(
      false,
    );
  });

  test('rejects empty and overlong ids, versions, tokens and timestamps', () => {
    for (const field of ['requestId', 'clientId'] as const) {
      expect(schemas.RuntimeHelloSchema.safeParse({ ...hello, [field]: '' }).success, field).toBe(
        false,
      );
      const max =
        field === 'requestId' ? RUNTIME_REQUEST_ID_MAX_LENGTH : RUNTIME_CLIENT_ID_MAX_LENGTH;
      expect(
        schemas.RuntimeHelloSchema.safeParse({ ...hello, [field]: 'x'.repeat(max) }).success,
        `${field} max`,
      ).toBe(true);
      expect(
        schemas.RuntimeHelloSchema.safeParse({ ...hello, [field]: 'x'.repeat(max + 1) }).success,
        `${field} over`,
      ).toBe(false);
    }

    expect(schemas.RuntimeHelloSchema.safeParse({ ...hello, token: '' }).success).toBe(false);
    expect(
      schemas.RuntimeHelloSchema.safeParse({
        ...hello,
        token: 't'.repeat(RUNTIME_TOKEN_MAX_LENGTH),
      }).success,
    ).toBe(true);
    expect(
      schemas.RuntimeHelloSchema.safeParse({
        ...hello,
        token: 't'.repeat(RUNTIME_TOKEN_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);

    for (const protocolVersionValue of [0, 1, 2, 3, 4, 5, 6, -1, 1.5, '7', null]) {
      expect(
        schemas.RuntimeHelloSchema.safeParse({ ...hello, protocolVersion: protocolVersionValue })
          .success,
        `hello version ${String(protocolVersionValue)}`,
      ).toBe(false);
      expect(
        schemas.RuntimeWelcomeSchema.safeParse({
          ...welcome,
          payload: { ...welcome.payload, protocolVersion: protocolVersionValue },
        }).success,
        `welcome version ${String(protocolVersionValue)}`,
      ).toBe(false);
    }

    expect(
      schemas.RuntimeWelcomeSchema.safeParse({
        ...welcome,
        payload: { ...welcome.payload, serverVersion: '' },
      }).success,
    ).toBe(false);
    expect(
      schemas.RuntimeWelcomeSchema.safeParse({
        ...welcome,
        payload: {
          ...welcome.payload,
          serverVersion: 'v'.repeat(RUNTIME_SERVER_VERSION_MAX_LENGTH + 1),
        },
      }).success,
    ).toBe(false);
    expect(
      schemas.RuntimeWelcomeSchema.safeParse({
        ...welcome,
        payload: { ...welcome.payload, connectionId: '' },
      }).success,
    ).toBe(false);
    expect(
      schemas.RuntimeWelcomeSchema.safeParse({
        ...welcome,
        payload: {
          ...welcome.payload,
          connectionId: 'c'.repeat(RUNTIME_CONNECTION_ID_MAX_LENGTH + 1),
        },
      }).success,
    ).toBe(false);

    expect(
      schemas.RuntimeUnsubscribeSchema.safeParse({ ...unsubscribe, subscriptionId: '' }).success,
    ).toBe(false);
    expect(
      schemas.RuntimeUnsubscribeSchema.safeParse({
        ...unsubscribe,
        subscriptionId: 's'.repeat(RUNTIME_SUBSCRIPTION_ID_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
    expect(
      schemas.RuntimeUnsubscribeSchema.safeParse({
        ...unsubscribe,
        subscriptionId: 's'.repeat(RUNTIME_SUBSCRIPTION_ID_MAX_LENGTH),
      }).success,
    ).toBe(true);

    expect(schemas.RuntimePingSchema.safeParse({ ...ping, sentAt: '' }).success).toBe(false);
    expect(
      schemas.RuntimePingSchema.safeParse({
        ...ping,
        sentAt: 't'.repeat(RUNTIME_TIMESTAMP_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
    expect(
      schemas.RuntimePongSchema.safeParse({
        ...pong,
        payload: { ...pong.payload, receivedAt: '' },
      }).success,
    ).toBe(false);
    expect(
      schemas.RuntimePongSchema.safeParse({
        ...pong,
        payload: {
          ...pong.payload,
          receivedAt: 't'.repeat(RUNTIME_TIMESTAMP_MAX_LENGTH + 1),
        },
      }).success,
    ).toBe(false);
    expect(schemas.RuntimeShutdownSchema.safeParse({ ...shutdown, requestId: '' }).success).toBe(
      false,
    );
    expect(
      schemas.RuntimeShutdownSchema.safeParse({
        ...shutdown,
        requestId: 'r'.repeat(RUNTIME_REQUEST_ID_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
    expect(
      schemas.RuntimeErrorSchema.safeParse({
        ...runtimeError,
        payload: { ...runtimeError.payload, requestId: '' },
      }).success,
    ).toBe(false);
  });

  test('reuses the sync error envelope schema', () => {
    for (const code of SYNC_ERROR_CODES) {
      const envelope = createSyncErrorEnvelope({ code, message: 'failure' });
      expect(
        schemas.RuntimeErrorSchema.safeParse({
          type: 'runtime.error',
          payload: { error: envelope },
        }).success,
        code,
      ).toBe(true);
      expect(SyncErrorEnvelopeSchema.parse(envelope)).toEqual(envelope);
    }

    for (const invalidError of [
      { code: 'unknown_code', message: 'failure', retryable: false },
      { code: 'invalid_request', message: '', retryable: false },
      { code: 'invalid_request', message: 'failure' },
      { message: 'failure', retryable: false },
      'plain string',
      null,
    ]) {
      expect(
        schemas.RuntimeErrorSchema.safeParse({
          type: 'runtime.error',
          payload: { requestId: 'req-1', error: invalidError },
        }).success,
        JSON.stringify(invalidError),
      ).toBe(false);
    }
  });
});
