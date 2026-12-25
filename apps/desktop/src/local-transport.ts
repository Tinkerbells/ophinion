/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef,
 * packages/desktop/src/daemon/local-transport.ts (main-process local socket session forwarding).
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import { WebSocket } from 'ws';
import {
  MAX_TRANSPORT_FRAME_BYTES,
  parseDesktopEndpoint,
  validateTransportFrameData,
  validateTransportSessionId,
  type DesktopEndpoint,
  type DesktopTransportEvent,
} from './bridge-protocol.js';

export const LOCAL_TRANSPORT_SETUP_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_TRANSPORT_SESSIONS = 8;

const WS_CONNECTING = 0;
const WS_OPEN = 1;

export interface TransportWebSocket {
  readonly readyState: number;
  once(event: 'open', listener: () => void): void;
  on(
    event: 'message',
    listener: (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => void,
  ): void;
  on(event: 'close', listener: (code: number, reason?: Buffer | string) => void): void;
  on(event: 'error', listener: (error: Error) => void): void;
  send(data: string, callback: (error?: Error) => void): void;
  close(): void;
  terminate(): void;
}

export interface LocalTransportManagerOptions {
  emitEvent: (sessionId: string, event: DesktopTransportEvent) => void;
  createWebSocket?: (endpoint: DesktopEndpoint) => TransportWebSocket;
  maxSessions?: number;
  setupTimeoutMs?: number;
  scheduleTimeout?: (callback: () => void, delayMs: number) => () => void;
}

export interface LocalTransportManager {
  open(endpoint: DesktopEndpoint): string;
  send(sessionId: string, data: string): Promise<void>;
  close(sessionId: string): void;
  closeAll(): void;
  sessionCount(): number;
  hasSession(sessionId: string): boolean;
}

interface Session {
  readonly id: string;
  readonly endpoint: DesktopEndpoint;
  ws: TransportWebSocket | null;
  state: 'opening' | 'open' | 'closed';
  cancelSetupDeadline: () => void;
}

function defaultCreateWebSocket(endpoint: DesktopEndpoint): TransportWebSocket {
  return new WebSocket('ws://localhost/ws', {
    createConnection: () => connect(endpoint.path),
    perMessageDeflate: false,
    maxPayload: MAX_TRANSPORT_FRAME_BYTES,
  }) as unknown as TransportWebSocket;
}

function frameBuffer(data: Buffer | ArrayBuffer | Buffer[]): Buffer {
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  return data;
}

function safeErrorMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message.split('\n')[0]?.trim() : '';
  if (!message) return fallback;
  return message.length <= 300 ? message : `${message.slice(0, 300)}...`;
}

export function createLocalTransportManager(
  options: LocalTransportManagerOptions,
): LocalTransportManager {
  const sessions = new Map<string, Session>();
  const createWebSocket = options.createWebSocket ?? defaultCreateWebSocket;
  const maxSessions = options.maxSessions ?? DEFAULT_MAX_TRANSPORT_SESSIONS;
  const setupTimeoutMs = options.setupTimeoutMs ?? LOCAL_TRANSPORT_SETUP_TIMEOUT_MS;
  const scheduleTimeout =
    options.scheduleTimeout ??
    ((callback: () => void, delayMs: number) => {
      const timeout = setTimeout(callback, delayMs);
      timeout.unref();
      return () => clearTimeout(timeout);
    });

  function emit(sessionId: string, event: DesktopTransportEvent): void {
    try {
      options.emitEvent(sessionId, event);
    } catch {
      // The renderer may disappear before its event is delivered.
    }
  }

  function isCurrent(session: Session): boolean {
    return sessions.get(session.id) === session && session.state !== 'closed';
  }

  function disposeSession(session: Session): void {
    if (session.state === 'closed') return;
    session.state = 'closed';
    try {
      session.cancelSetupDeadline();
    } catch {
      // Continue releasing the socket if a runtime adapter fails.
    }
    session.cancelSetupDeadline = () => undefined;
    if (sessions.get(session.id) === session) sessions.delete(session.id);

    const ws = session.ws;
    session.ws = null;
    if (ws) {
      try {
        if (ws.readyState === WS_CONNECTING) ws.terminate();
        else if (ws.readyState === WS_OPEN) ws.close();
      } catch {
        // Closing is best-effort; the session is already detached.
      }
    }
  }

  function failOpeningSession(session: Session, message: string): void {
    if (!isCurrent(session) || session.state !== 'opening') return;
    disposeSession(session);
    emit(session.id, { type: 'error', message });
  }

  function open(rawEndpoint: DesktopEndpoint): string {
    const endpoint = parseDesktopEndpoint(rawEndpoint);
    if (sessions.size >= maxSessions) {
      throw new Error('Maximum desktop transport sessions reached.');
    }

    let sessionId = randomUUID();
    while (sessions.has(sessionId)) sessionId = randomUUID();

    const session: Session = {
      id: sessionId,
      endpoint,
      ws: null,
      state: 'opening',
      cancelSetupDeadline: () => undefined,
    };
    sessions.set(sessionId, session);

    session.cancelSetupDeadline = scheduleTimeout(() => {
      failOpeningSession(session, 'Connection to the local daemon timed out during setup.');
    }, setupTimeoutMs);

    let ws: TransportWebSocket;
    try {
      ws = createWebSocket(endpoint);
    } catch (error) {
      disposeSession(session);
      throw new Error(
        `Failed to open the desktop transport: ${safeErrorMessage(error, 'socket error')}`,
        { cause: error },
      );
    }
    session.ws = ws;

    ws.once('open', () => {
      if (!isCurrent(session) || session.state !== 'opening') return;
      session.cancelSetupDeadline();
      session.cancelSetupDeadline = () => undefined;
      session.state = 'open';
      emit(session.id, { type: 'open' });
    });

    ws.on('message', (data, isBinary) => {
      if (!isCurrent(session) || session.state !== 'open') return;
      if (isBinary) {
        emit(session.id, { type: 'error', message: 'Binary transport frames are not supported.' });
        disposeSession(session);
        return;
      }
      const frame = frameBuffer(data);
      if (frame.byteLength > MAX_TRANSPORT_FRAME_BYTES) {
        emit(session.id, {
          type: 'error',
          message: 'Desktop transport frame exceeds the size limit.',
        });
        disposeSession(session);
        return;
      }
      emit(session.id, { type: 'message', data: frame.toString('utf8') });
    });

    ws.on('close', (code: number, reason?: Buffer | string) => {
      if (!isCurrent(session)) return;
      if (session.state === 'opening') {
        failOpeningSession(session, 'The local daemon transport closed before the session opened.');
        return;
      }
      let reasonText = '';
      if (reason !== undefined) {
        reasonText = Buffer.isBuffer(reason) ? reason.toString('utf8') : reason;
      }
      disposeSession(session);
      emit(session.id, { type: 'close', code, reason: reasonText });
    });

    ws.on('error', (error: Error) => {
      if (!isCurrent(session)) return;
      const message = safeErrorMessage(error, 'Desktop transport connection failed.');
      if (session.state === 'opening') {
        failOpeningSession(session, message);
        return;
      }
      emit(session.id, { type: 'error', message });
    });

    return sessionId;
  }

  async function send(rawSessionId: string, rawData: string): Promise<void> {
    const sessionId = validateTransportSessionId(rawSessionId);
    const data = validateTransportFrameData(rawData);
    const session = sessions.get(sessionId);
    if (!session) throw new Error('Desktop transport session not found.');
    if (session.state === 'opening') throw new Error('Desktop transport session is not open yet.');
    const ws = session.ws;
    if (session.state !== 'open' || !ws || ws.readyState !== WS_OPEN) {
      throw new Error('Desktop transport session is closed.');
    }
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    ws.send(data, (error?: Error) => {
      if (error) {
        reject(new Error('Desktop transport write failed.'));
        return;
      }
      resolve();
    });
    await promise;
  }

  function close(rawSessionId: string): void {
    const sessionId = validateTransportSessionId(rawSessionId);
    const session = sessions.get(sessionId);
    if (session) disposeSession(session);
  }

  function closeAll(): void {
    for (const session of [...sessions.values()]) disposeSession(session);
  }

  return {
    open,
    send,
    close,
    closeAll,
    sessionCount: () => sessions.size,
    hasSession: (sessionId) => sessions.has(sessionId),
  };
}
