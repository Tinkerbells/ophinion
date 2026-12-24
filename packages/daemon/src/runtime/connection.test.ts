import type { WebSocket } from 'ws';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { RuntimeConnection } from './connection.js';

function fakeSocket() {
  const state = { terminated: 0 };
  const socket = {
    readyState: 1,
    send: () => undefined,
    close: () => undefined,
    terminate: () => {
      state.terminated += 1;
    },
  } as unknown as WebSocket;
  return { socket, state };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('RuntimeConnection close grace', () => {
  test('terminates a peer that ignores the close handshake', async () => {
    vi.useFakeTimers();
    const { socket, state } = fakeSocket();
    const connection = new RuntimeConnection(socket, 15);
    connection.close(1008, 'unauthorized');
    await vi.advanceTimersByTimeAsync(20);
    expect(state.terminated).toBe(1);
  });

  test('cancels the forced termination once the socket closes', async () => {
    vi.useFakeTimers();
    const { socket, state } = fakeSocket();
    const connection = new RuntimeConnection(socket, 15);
    connection.close(1008, 'unauthorized');
    connection.markClosed();
    await vi.advanceTimersByTimeAsync(20);
    expect(state.terminated).toBe(0);
    await expect(connection.whenClosed()).resolves.toBeUndefined();
  });

  test('rejects invalid close grace values', () => {
    const { socket } = fakeSocket();
    expect(() => new RuntimeConnection(socket, 0)).toThrow(RangeError);
  });
});
