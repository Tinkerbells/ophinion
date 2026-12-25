import { describe, expect, test } from 'vitest';
import { createInMemorySyncDelivery } from './delivery.js';
import { handleSyncRequest, type SyncBackend } from './handler.js';
import { Counter } from './test-fixtures.js';

describe('synchronous subscription overflow cleanup', () => {
  test('detaches the backend when buffering overflows during subscribe', async () => {
    let detached = 0;
    const backend: SyncBackend<{ id: string }, number, number, number> = {
      async read() {
        return { mode: 'snapshot', epoch: 'e1', headSyncId: 0, snapshot: 0 };
      },
      subscribe(_args, emit) {
        emit({ epoch: 'e1', syncId: 1, event: 1 });
        emit({ epoch: 'e1', syncId: 2, event: 2 });
        return () => {
          detached += 1;
        };
      },
    };
    const delivery = createInMemorySyncDelivery();
    const sent: Array<{ type: string; payload: Record<string, unknown> }> = [];
    await handleSyncRequest({
      resource: Counter,
      backend,
      delivery,
      emitForSource: (message) => {
        sent.push({
          type: message.type,
          payload: message.payload as Record<string, unknown>,
        });
      },
      request: { requestId: 'sub-1', args: { id: 'x' }, subscribe: {} },
      authorize: () => undefined,
      maxBufferedFrames: 1,
      onError: () => undefined,
    });

    expect(detached).toBe(1);
    expect(delivery.owners()).toHaveLength(0);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      type: Counter.responseType,
      payload: { requestId: 'sub-1', error: { code: 'too_large', retryable: true } },
    });
    await delivery.close();
  });
});
