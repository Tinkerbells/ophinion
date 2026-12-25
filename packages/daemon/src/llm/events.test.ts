import { describe, expect, test } from 'vitest';
import { TaskEventSubscriptions, type TaskEvent } from './events.js';

const statusEvent = (taskId: string, status: 'queued' | 'running' | 'succeeded'): TaskEvent => ({
  kind: 'status',
  taskId,
  status,
  at: '2026-12-25T12:00:00.000Z',
});

describe('task event subscriptions', () => {
  test('bounds live admission and releases capacity on unsubscribe', () => {
    const subscriptions = new TaskEventSubscriptions({ maxSubscriptions: 2 });
    const first = subscriptions.admit('task-1', () => undefined);
    const duplicate = subscriptions.admit('task-1', () => undefined);
    expect(first.ok).toBe(true);
    expect(duplicate.ok).toBe(true);
    expect(subscriptions.size).toBe(2);

    const rejected = subscriptions.admit('task-2', () => undefined);
    expect(rejected).toEqual({ ok: false });
    expect(subscriptions.size).toBe(2);

    if (first.ok) first.unsubscribe();
    expect(subscriptions.size).toBe(1);
    const admitted = subscriptions.admit('task-2', () => undefined);
    expect(admitted.ok).toBe(true);
    expect(subscriptions.size).toBe(2);
  });

  test('isolates listener failures and releases sessions individually or by task', () => {
    const failures: { error: unknown; taskId: string }[] = [];
    const subscriptions = new TaskEventSubscriptions({
      maxSubscriptions: 4,
      onError: (error, taskId) => failures.push({ error, taskId }),
    });
    const received: string[] = [];
    const bad = subscriptions.admit('task-1', () => {
      throw new Error('listener failed');
    });
    const good = subscriptions.admit('task-1', (event) =>
      received.push(`${event.taskId}:${event.kind}`),
    );
    const other = subscriptions.admit('task-2', (event) =>
      received.push(`${event.taskId}:${event.kind}`),
    );
    expect(bad.ok && good.ok && other.ok).toBe(true);

    subscriptions.publish('task-1', statusEvent('task-1', 'running'));
    expect(failures).toHaveLength(1);
    expect(failures[0]?.taskId).toBe('task-1');
    expect(received).toEqual(['task-1:status']);

    subscriptions.release('task-1');
    expect(subscriptions.size).toBe(1);
    subscriptions.publish('task-1', statusEvent('task-1', 'succeeded'));
    expect(received).toEqual(['task-1:status']);
    subscriptions.publish('task-2', statusEvent('task-2', 'running'));
    expect(received).toEqual(['task-1:status', 'task-2:status']);

    if (other.ok) other.unsubscribe();
    expect(subscriptions.size).toBe(0);
  });

  test('closes all subscriptions on shutdown and refuses further admission', () => {
    const subscriptions = new TaskEventSubscriptions({ maxSubscriptions: 2 });
    const received: TaskEvent[] = [];
    const first = subscriptions.admit('task-1', (event) => received.push(event));
    const second = subscriptions.admit('task-2', (event) => received.push(event));
    expect(first.ok && second.ok).toBe(true);

    subscriptions.close();
    expect(subscriptions.size).toBe(0);
    expect(subscriptions.isClosed).toBe(true);
    expect(subscriptions.admit('task-1', () => undefined)).toEqual({ ok: false });
    subscriptions.publish('task-1', statusEvent('task-1', 'running'));
    expect(received).toEqual([]);
  });
});
