import { describe, expect, test } from 'vitest';
import {
  TASK_MCP_TOKEN_BYTES,
  TaskMcpTokenRegistry,
  TokenRegistryError,
} from './token-registry.js';

describe('TaskMcpTokenRegistry', () => {
  test('issues 256-bit bearer tokens, resolves them by hash and revokes on task end', () => {
    const registry = new TaskMcpTokenRegistry({ clock: () => 1_700_000_000_000 });
    const issued = registry.issue('task-1');
    expect(issued.taskId).toBe('task-1');
    expect(issued.createdAt).toBe(1_700_000_000_000);
    expect(issued.token).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(Buffer.from(issued.token, 'base64url')).toHaveLength(TASK_MCP_TOKEN_BYTES);
    expect(registry.activeCount).toBe(1);
    expect(registry.has('task-1')).toBe(true);
    expect(registry.resolve(issued.token)).toBe('task-1');
    expect(registry.resolveForTask('task-1', issued.token)).toBe(true);
    expect(registry.resolveForTask('task-2', issued.token)).toBe(false);

    expect(registry.revoke('task-1')).toBe(true);
    expect(registry.revoke('task-1')).toBe(false);
    expect(registry.has('task-1')).toBe(false);
    expect(registry.activeCount).toBe(0);
    expect(registry.resolve(issued.token)).toBeNull();
    expect(registry.resolveForTask('task-1', issued.token)).toBe(false);

    const reissued = registry.issue('task-1');
    expect(reissued.token).not.toBe(issued.token);
    expect(registry.resolve(issued.token)).toBeNull();
    expect(registry.resolve(reissued.token)).toBe('task-1');
  });

  test('rejects unknown, malformed, foreign and revoked tokens', () => {
    const registry = new TaskMcpTokenRegistry();
    const first = registry.issue('task-1');
    const second = registry.issue('task-2');
    expect(registry.resolve('not-a-real-token')).toBeNull();
    expect(registry.resolve('')).toBeNull();
    expect(registry.resolve(null)).toBeNull();
    expect(registry.resolve(undefined)).toBeNull();
    expect(registry.resolve('x'.repeat(512))).toBeNull();
    expect(registry.resolve(first.token)).toBe('task-1');
    expect(registry.resolve(second.token)).toBe('task-2');
    expect(registry.resolveForTask('task-1', second.token)).toBe(false);
    registry.revoke('task-2');
    expect(registry.resolve(second.token)).toBeNull();
    expect(registry.resolve(first.token)).toBe('task-1');
  });

  test('bounds active tasks, rejects double issue and enforces random source contract', () => {
    const bounded = new TaskMcpTokenRegistry({ maxActiveTasks: 2 });
    bounded.issue('task-1');
    bounded.issue('task-2');
    try {
      bounded.issue('task-3');
      throw new Error('expected capacity failure');
    } catch (error) {
      expect(error).toBeInstanceOf(TokenRegistryError);
      expect((error as TokenRegistryError).code).toBe('too_large');
    }
    expect(() => bounded.issue('task-1')).toThrow(/already active/i);
    bounded.revoke('task-1');
    expect(bounded.issue('task-3').taskId).toBe('task-3');
    expect(bounded.activeCount).toBe(2);

    const wrongSize = new TaskMcpTokenRegistry({ randomBytes: () => new Uint8Array(16) });
    expect(() => wrongSize.issue('task-1')).toThrow(/byte length/i);
    expect(wrongSize.activeCount).toBe(0);

    let calls = 0;
    const colliding = new TaskMcpTokenRegistry({
      randomBytes: (size) => {
        calls += 1;
        return new Uint8Array(size).fill(7);
      },
    });
    const first = colliding.issue('task-1');
    expect(first.token.length).toBeGreaterThan(0);
    expect(() => colliding.issue('task-2')).toThrow(/unique task token/i);
    expect(calls).toBe(5);
    expect(colliding.activeCount).toBe(1);
    expect(colliding.resolve(first.token)).toBe('task-1');
  });

  test('never stores raw tokens in serialized state or error messages and clears all on shutdown', () => {
    const registry = new TaskMcpTokenRegistry();
    const issued = registry.issue('task-1');
    expect(JSON.stringify(registry)).not.toContain(issued.token);
    expect(JSON.stringify(Object.keys(registry))).not.toContain(issued.token);
    try {
      registry.issue('task-1');
      throw new Error('expected conflict');
    } catch (error) {
      expect(String(error)).not.toContain(issued.token);
      expect(error).toBeInstanceOf(TokenRegistryError);
      expect((error as TokenRegistryError).code).toBe('conflict');
    }
    const second = registry.issue('task-2');
    registry.revokeAll();
    expect(registry.activeCount).toBe(0);
    expect(registry.resolve(issued.token)).toBeNull();
    expect(registry.resolve(second.token)).toBeNull();
    expect(() => new TaskMcpTokenRegistry({ maxActiveTasks: 0 })).toThrow(RangeError);
  });
});
