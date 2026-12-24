import {
  defineSyncCollection,
  defineSyncStream,
  type SyncCollectionDelta,
  type SyncCollectionSnapshot,
} from '@ophinion/protocol/sync/descriptor';
import type { SyncResponsePayload, SyncUpdatePayload } from '@ophinion/protocol/sync/descriptor';

export interface TestItem {
  id: string;
  label: string;
}

export interface TestMeta {
  total: number;
}

export const TestItems = defineSyncCollection<'test.items', { listId: string }, TestItem, TestMeta>(
  {
    prefix: 'test.items',
    key: ({ listId }) => listId,
    itemId: (item) => item.id,
    compare: (left, right) => left.label.localeCompare(right.label),
  },
);

export type ItemsSnapshot = SyncCollectionSnapshot<TestItem, TestMeta>;
export type ItemsDelta = SyncCollectionDelta<TestItem, TestMeta>;

export const Counter = defineSyncStream<'test.counter', { id: string }, number, number, number>({
  prefix: 'test.counter',
  key: ({ id }) => id,
});

export type CounterResponse = SyncResponsePayload<number, number>;
export type CounterUpdate = SyncUpdatePayload<number>;

export type AnyResponse = SyncResponsePayload<unknown, unknown>;
