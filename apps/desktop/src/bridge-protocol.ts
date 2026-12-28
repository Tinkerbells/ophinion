// Shared desktop bridge contract: channel names, payload types and strict argument validation.

import { RUNTIME_PROTOCOL_VERSION } from '@ophinion/protocol/runtime/descriptor';
import type {
  DesktopBridgeCommand,
  DesktopConnection,
  DesktopEndpoint,
  DesktopEndpointKind,
  DesktopStatus,
  ParsedDesktopInvoke,
} from './bridge-contract.js';
import { hasControlCharacters, isRecord } from './guards.js';

export type {
  DesktopBridgeCommand,
  DesktopBridgeEvent,
  DesktopConnection,
  DesktopEndpoint,
  DesktopEndpointKind,
  DesktopStatus,
  DesktopStatusOwnership,
  DesktopStatusState,
  DesktopTransportEvent,
  ParsedDesktopInvoke,
} from './bridge-contract.js';

export const DESKTOP_BRIDGE_INVOKE_CHANNEL = 'ophinion:desktop:invoke';
export const DESKTOP_BRIDGE_EVENT_CHANNEL = 'ophinion:desktop:event';

export const DESKTOP_PROTOCOL_VERSION = RUNTIME_PROTOCOL_VERSION;
export const MAX_TRANSPORT_FRAME_BYTES = 1024 * 1024;
export const MAX_TRANSPORT_SESSION_ID_LENGTH = 128;
export const MAX_TRANSPORT_SESSIONS_PER_WINDOW = 8;
export const MAX_ENDPOINT_PATH_LENGTH = 1024;

export const DESKTOP_BRIDGE_COMMANDS: readonly DesktopBridgeCommand[] = [
  'desktop.status.get',
  'desktop.connection.get',
  'desktop.transport.open',
  'desktop.transport.send',
  'desktop.transport.close',
];

export class DesktopBridgeValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DesktopBridgeValidationError';
  }
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length <= allowed.length && keys.every((key) => allowed.includes(key));
}

function parseEndpointPath(value: unknown, kind: DesktopEndpointKind): string {
  if (typeof value !== 'string') {
    throw new DesktopBridgeValidationError('Desktop transport endpoint path is invalid.');
  }
  if (
    value.length === 0 ||
    value.length > MAX_ENDPOINT_PATH_LENGTH ||
    value !== value.trim() ||
    hasControlCharacters(value)
  ) {
    throw new DesktopBridgeValidationError('Desktop transport endpoint path is invalid.');
  }
  if (kind === 'unix' && !value.startsWith('/')) {
    throw new DesktopBridgeValidationError('Desktop Unix transport endpoint must be absolute.');
  }
  if (kind === 'pipe' && !value.startsWith('\\\\.\\pipe\\')) {
    throw new DesktopBridgeValidationError('Desktop pipe transport endpoint is invalid.');
  }
  return value;
}

export function parseDesktopEndpoint(value: unknown): DesktopEndpoint {
  if (!isRecord(value) || !hasOnlyKeys(value, ['kind', 'path'])) {
    throw new DesktopBridgeValidationError('Desktop transport endpoint is invalid.');
  }
  if (value.kind !== 'unix' && value.kind !== 'pipe') {
    throw new DesktopBridgeValidationError('Desktop transport endpoint kind is invalid.');
  }
  return {
    kind: value.kind,
    path: parseEndpointPath(value.path, value.kind),
  };
}

export function validateTransportSessionId(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_TRANSPORT_SESSION_ID_LENGTH ||
    !/^[A-Za-z0-9_-]+$/.test(value)
  ) {
    throw new DesktopBridgeValidationError('Desktop transport session ID is invalid.');
  }
  return value;
}

export function validateTransportFrameData(value: unknown): string {
  if (typeof value !== 'string') {
    throw new DesktopBridgeValidationError('Desktop transport frames must be text.');
  }
  const bytes = new TextEncoder().encode(value).byteLength;
  if (bytes > MAX_TRANSPORT_FRAME_BYTES) {
    throw new DesktopBridgeValidationError('Desktop transport frame exceeds the size limit.');
  }
  return value;
}

function expectEmptyPayload(payload: unknown): void {
  if (payload === undefined || payload === null) return;
  if (isRecord(payload) && Object.keys(payload).length === 0) return;
  throw new DesktopBridgeValidationError('Desktop bridge command does not accept arguments.');
}

function expectPayloadRecord(
  payload: unknown,
  allowed: readonly string[],
): Record<string, unknown> {
  if (!isRecord(payload) || !hasOnlyKeys(payload, allowed)) {
    throw new DesktopBridgeValidationError('Desktop bridge command arguments are invalid.');
  }
  return payload;
}

export function parseDesktopInvoke(command: unknown, payload: unknown): ParsedDesktopInvoke {
  if (
    typeof command !== 'string' ||
    !DESKTOP_BRIDGE_COMMANDS.includes(command as DesktopBridgeCommand)
  ) {
    throw new DesktopBridgeValidationError('Desktop bridge command is not allowed.');
  }

  switch (command as DesktopBridgeCommand) {
    case 'desktop.status.get':
      expectEmptyPayload(payload);
      return { command: 'desktop.status.get' };
    case 'desktop.connection.get':
      expectEmptyPayload(payload);
      return { command: 'desktop.connection.get' };
    case 'desktop.transport.open': {
      const record = expectPayloadRecord(payload, ['endpoint']);
      if (!('endpoint' in record)) {
        throw new DesktopBridgeValidationError('Desktop transport endpoint is required.');
      }
      return { command: 'desktop.transport.open', endpoint: parseDesktopEndpoint(record.endpoint) };
    }
    case 'desktop.transport.send': {
      const record = expectPayloadRecord(payload, ['sessionId', 'data']);
      if (!('sessionId' in record) || !('data' in record)) {
        throw new DesktopBridgeValidationError(
          'Desktop transport send requires a session and data.',
        );
      }
      return {
        command: 'desktop.transport.send',
        sessionId: validateTransportSessionId(record.sessionId),
        data: validateTransportFrameData(record.data),
      };
    }
    case 'desktop.transport.close': {
      const record = expectPayloadRecord(payload, ['sessionId']);
      if (!('sessionId' in record)) {
        throw new DesktopBridgeValidationError('Desktop transport close requires a session.');
      }
      return {
        command: 'desktop.transport.close',
        sessionId: validateTransportSessionId(record.sessionId),
      };
    }
  }
}

export function isDesktopStatus(value: unknown): value is DesktopStatus {
  if (!isRecord(value)) return false;
  if (
    value.state !== 'starting' &&
    value.state !== 'running' &&
    value.state !== 'stopped' &&
    value.state !== 'errored'
  ) {
    return false;
  }
  if (value.ownership !== 'owned' && value.ownership !== 'attached' && value.ownership !== 'none') {
    return false;
  }
  return value.reason === undefined || typeof value.reason === 'string';
}

export function isDesktopConnection(value: unknown): value is DesktopConnection {
  if (!isRecord(value)) return false;
  if (typeof value.token !== 'string' || value.token.length === 0) return false;
  try {
    parseDesktopEndpoint(value.endpoint);
    return true;
  } catch {
    return false;
  }
}
