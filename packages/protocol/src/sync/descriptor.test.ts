/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, expectTypeOf, test } from 'vitest';
import {
  defineSyncCollection,
  defineSyncStream,
  type SyncArgsOf,
  type SyncDeltaOf,
  type SyncLiveOf,
  type SyncPageOf,
  type SyncPageRequest,
  type SyncSnapshotOf,
} from './descriptor.js';
import {
  defineSyncTransaction,
  type SyncTransactionArgsOf,
  type SyncTransactionIntentOf,
} from './transaction.js';

function runtimeImportLines(source: string): string[] {
  return source
    .split('\n')
    .filter((line) => /^\s*import\b/.test(line) && !/^\s*import\s+type\b/.test(line));
}

interface Row {
  seq: number;
  text: string;
}

const Timeline = defineSyncStream<
  'test.timeline',
  { agentId: string },
  { rows: Row[] },
  { rows: Row[]; retireFromSeq?: number },
  { kind: 'row'; row: Row } | { kind: 'retire'; fromSeq: number }
>({ prefix: 'test.timeline', key: ({ agentId }) => agentId });

const Directory = defineSyncCollection<
  'test.directory',
  { includeBackground?: boolean },
  { id: string; title: string }
>({
  prefix: 'test.directory',
  key: ({ includeBackground }) => (includeBackground ? 'all' : 'foreground'),
  itemId: (item) => item.id,
});

const OrderedDirectory = defineSyncCollection<
  'test.ordered',
  Record<string, never>,
  { id: string; position: number }
>({
  prefix: 'test.ordered',
  key: () => 'all',
  itemId: (item) => item.id,
  compare: (left, right) => left.position - right.position,
});

const CounterTransaction = defineSyncTransaction<
  'test.counter',
  { counterId: string },
  { delta: number }
>({
  prefix: 'test.counter',
  key: ({ counterId }) => counterId,
});

describe('sync descriptors', () => {
  test('derive message types from the prefix and keep args nested', () => {
    expect(Timeline).toMatchObject({
      kind: 'stream',
      prefix: 'test.timeline',
      requestType: 'test.timeline.sync.request',
      responseType: 'test.timeline.sync.response',
      updateType: 'test.timeline.update',
    });
    expect(Timeline.key({ agentId: 'a' })).toBe('a');
    expect(Directory.kind).toBe('collection');
    expect(Directory.requestType).toBe('test.directory.sync.request');
    expect(Directory.responseType).toBe('test.directory.sync.response');
    expect(Directory.updateType).toBe('test.directory.update');
    expect(Directory.key({})).toBe('foreground');
    expect(Directory.key({ includeBackground: true })).toBe('all');
    expect(Directory.itemId({ id: 'x', title: 'X' })).toBe('x');
    expect('compare' in Directory).toBe(false);
    expect('compare' in OrderedDirectory).toBe(true);
    expect(OrderedDirectory.compare?.({ id: 'a', position: 2 }, { id: 'b', position: 1 })).toBe(1);
  });

  test('derives transaction message names and partition key', () => {
    expect(CounterTransaction).toMatchObject({
      prefix: 'test.counter',
      requestType: 'test.counter.transaction.request',
      responseType: 'test.counter.transaction.response',
    });
    expect(CounterTransaction.key({ counterId: 'c1' })).toBe('c1');
  });

  test('wire types are mapped through the type-only __wire field', () => {
    expectTypeOf<SyncArgsOf<typeof Timeline>>().toEqualTypeOf<{ agentId: string }>();
    expectTypeOf<SyncSnapshotOf<typeof Timeline>>().toEqualTypeOf<{ rows: Row[] }>();
    expectTypeOf<SyncDeltaOf<typeof Timeline>>().toEqualTypeOf<{
      rows: Row[];
      retireFromSeq?: number;
    }>();
    expectTypeOf<SyncLiveOf<typeof Timeline>>().toEqualTypeOf<
      { kind: 'row'; row: Row } | { kind: 'retire'; fromSeq: number }
    >();
    expectTypeOf<SyncPageOf<typeof Timeline>>().toEqualTypeOf<SyncPageRequest>();
    expectTypeOf<SyncArgsOf<typeof Directory>>().toEqualTypeOf<{
      includeBackground?: boolean;
    }>();
    expectTypeOf<SyncTransactionArgsOf<typeof CounterTransaction>>().toEqualTypeOf<{
      counterId: string;
    }>();
    expectTypeOf<SyncTransactionIntentOf<typeof CounterTransaction>>().toEqualTypeOf<{
      delta: number;
    }>();
  });

  test('page requests no longer carry Paseo wholeTurns', () => {
    expectTypeOf<keyof SyncPageRequest>().toEqualTypeOf<'direction' | 'cursor' | 'limit'>();
  });

  test('descriptor.ts is zero-Zod and has no runtime imports', () => {
    const source = readFileSync(new URL('./descriptor.ts', import.meta.url), 'utf8');
    expect(runtimeImportLines(source)).toEqual([]);
    expect(source).not.toMatch(/\bimport\s*\(/);
    expect(source).not.toMatch(/\brequire\s*\(/);
  });

  test('zero-Zod helper modules have no runtime zod import', () => {
    for (const file of ['errors.ts', 'transaction.ts']) {
      const source = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');
      expect(runtimeImportLines(source).join('\n')).not.toContain('zod');
    }
  });
});
