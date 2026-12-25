import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import type {
  LearningConceptView,
  LearningPlanItem,
  LearningSyncArgs,
} from '@ophinion/protocol/learning/descriptor';
import type { SyncCollectionDelta, SyncPageRequest } from '@ophinion/protocol/sync/descriptor';
import type { RegisterResourceOptions } from '../runtime/routes.js';
import { SyncSequencer, type SyncLiveFrame } from '../sync/index.js';
import { LearningCore } from './core.js';
import { createInitialState, reduceEvent, type LearningState } from './model.js';
import { LearningProjections, type LearningRegistrar } from './projections.js';

const t0 = Date.parse('2026-01-01T00:00:00.000Z');

function conceptEvent(id: string, title: string) {
  return {
    type: 'concept.upserted' as const,
    payload: { concept: { id, title, topic: 'general' } },
  };
}

function setup() {
  const sequencer = new SyncSequencer();
  let state: LearningState = createInitialState();
  const projections = new LearningProjections({
    sequencer,
    now: () => t0,
    planLimit: 20,
    getState: () => state,
  });
  return {
    sequencer,
    projections,
    setState: (next: LearningState) => {
      state = next;
    },
    apply: (event: Parameters<typeof reduceEvent>[1]) => {
      state = reduceEvent(state, event);
      return state;
    },
  };
}

describe('LearningProjections', () => {
  test('initializes at the committed position without allocating sync ids', async () => {
    const { sequencer, projections, apply } = setup();
    sequencer.advanceTo(9);
    apply({
      ...conceptEvent('a', 'Alpha'),
      schemaVersion: 1,
      seq: 1,
      recordedAt: '2026-01-01T00:00:00.000Z',
    });
    await projections.initialize();
    expect(sequencer.current()).toBe(9);
    const graph = await projections.graphBackend.read({});
    const plan = await projections.planBackend.read({});
    expect(graph.mode).toBe('snapshot');
    expect(plan.mode).toBe('snapshot');
    if (graph.mode === 'snapshot') {
      expect(graph.headSyncId).toBe(9);
      expect(graph.snapshot.items[0]?.syncId).toBe(9);
    }
    if (plan.mode === 'snapshot') {
      expect(plan.headSyncId).toBe(9);
      expect(plan.snapshot.items[0]?.syncId).toBe(9);
    }
    await projections.closeAndDrain();
  });

  test('publishes both projections at the reserved sync id without advancing the sequencer', async () => {
    const { sequencer, projections, apply } = setup();
    await projections.initialize();
    const graphFrames: Array<
      SyncLiveFrame<SyncCollectionDelta<LearningConceptView, { total: number }>>
    > = [];
    const planFrames: Array<SyncLiveFrame<SyncCollectionDelta<LearningPlanItem, unknown>>> = [];
    projections.graphBackend.subscribe({}, (frame) => graphFrames.push(frame));
    projections.planBackend.subscribe({}, (frame) => planFrames.push(frame));
    await Promise.all([projections.graphBackend.read({}), projections.planBackend.read({})]);

    sequencer.advanceTo(20);
    apply({
      ...conceptEvent('a', 'Alpha'),
      schemaVersion: 1,
      seq: 1,
      recordedAt: '2026-01-01T00:00:00.000Z',
    });
    await projections.publish(21);

    expect(sequencer.current()).toBe(20);
    expect(graphFrames).toHaveLength(1);
    expect(planFrames).toHaveLength(1);
    expect(graphFrames[0]?.syncId).toBe(21);
    expect(planFrames[0]?.syncId).toBe(21);
    expect(graphFrames[0]?.event.upserts.every((entry) => entry.syncId === 21)).toBe(true);
    expect(planFrames[0]?.event.upserts.every((entry) => entry.syncId === 21)).toBe(true);
    await projections.closeAndDrain();
  });

  test('keeps the reserved position when an unrelated projection allocates a later id', async () => {
    const { sequencer, projections, apply } = setup();
    sequencer.advanceTo(5);
    await projections.initialize();
    const initial = await projections.graphBackend.read({});
    if (initial.mode !== 'snapshot') throw new Error('Expected initial snapshot');
    const frames: Array<
      SyncLiveFrame<SyncCollectionDelta<LearningConceptView, { total: number }>>
    > = [];
    projections.graphBackend.subscribe({}, (frame) => frames.push(frame));
    await projections.graphBackend.read({});

    const reserved = sequencer.next();
    const unrelated = sequencer.next();
    apply({
      ...conceptEvent('a', 'Alpha'),
      schemaVersion: 1,
      seq: 1,
      recordedAt: '2026-01-01T00:00:00.000Z',
    });
    await projections.publish(reserved);

    expect(reserved).toBe(6);
    expect(unrelated).toBe(7);
    expect(sequencer.current()).toBe(7);
    expect(frames.map((frame) => frame.syncId)).toEqual([6]);
    const catchUp = await projections.graphBackend.read(
      {},
      { epoch: initial.epoch, afterSyncId: initial.headSyncId },
    );
    expect(catchUp).toMatchObject({ mode: 'changes', headSyncId: 7 });
    if (catchUp.mode !== 'changes') throw new Error('Expected changes');
    expect(catchUp.delta.upserts.map((entry) => entry.syncId)).toEqual([6]);
    expect(catchUp.delta.upserts[0]?.value.id).toBe('a');
    await projections.closeAndDrain();
  });

  test('invalidates both projections on partial publish failure and converges on recover', async () => {
    const { sequencer, projections, apply } = setup();
    sequencer.advanceTo(4);
    await projections.initialize();
    const beforeGraph = await projections.graphBackend.read({});
    const beforePlan = await projections.planBackend.read({});
    if (beforeGraph.mode !== 'snapshot' || beforePlan.mode !== 'snapshot') {
      throw new Error('Expected initial snapshots');
    }
    const graphFrames: Array<
      SyncLiveFrame<SyncCollectionDelta<LearningConceptView, { total: number }>>
    > = [];
    const planFrames: Array<SyncLiveFrame<SyncCollectionDelta<LearningPlanItem, unknown>>> = [];
    projections.graphBackend.subscribe({}, (frame) => graphFrames.push(frame));
    projections.planBackend.subscribe({}, (frame) => planFrames.push(frame));
    await Promise.all([projections.graphBackend.read({}), projections.planBackend.read({})]);

    sequencer.advanceTo(5);
    apply({
      ...conceptEvent('a', 'Alpha'),
      schemaVersion: 1,
      seq: 1,
      recordedAt: '2026-01-01T00:00:00.000Z',
    });
    const failure = vi
      .spyOn(projections.planBackend, 'replaceAll')
      .mockRejectedValueOnce(new Error('plan failed'));
    await expect(projections.publish(6)).rejects.toThrow('plan failed');
    failure.mockRestore();

    // Both projections were invalidated: old cursors now force snapshot resets.
    const staleGraph = await projections.graphBackend.read(
      {},
      { epoch: beforeGraph.epoch, afterSyncId: beforeGraph.headSyncId },
    );
    const stalePlan = await projections.planBackend.read(
      {},
      { epoch: beforePlan.epoch, afterSyncId: beforePlan.headSyncId },
    );
    expect(staleGraph).toMatchObject({ mode: 'snapshot', reason: 'epoch_changed' });
    expect(stalePlan).toMatchObject({ mode: 'snapshot', reason: 'epoch_changed' });

    graphFrames.length = 0;
    planFrames.length = 0;
    await projections.recover(6);
    expect(sequencer.current()).toBe(5);
    expect(graphFrames).toHaveLength(1);
    expect(planFrames).toHaveLength(1);
    expect(graphFrames[0]?.syncId).toBe(6);
    expect(planFrames[0]?.syncId).toBe(6);
    expect(graphFrames[0]?.epoch).not.toBe(beforeGraph.epoch);
    expect(planFrames[0]?.epoch).not.toBe(beforePlan.epoch);

    const [graph, plan] = await Promise.all([
      projections.graphBackend.read({}),
      projections.planBackend.read({}),
    ]);
    if (graph.mode !== 'snapshot' || plan.mode !== 'snapshot') {
      throw new Error('Expected snapshots after recovery');
    }
    expect(graph.snapshot.items.map((entry) => entry.value.id)).toEqual(['a']);
    expect(plan.snapshot.items.map((entry) => entry.value.conceptId)).toEqual(['a']);
    expect(graph.snapshot.items.every((entry) => entry.syncId === 6)).toBe(true);
    expect(plan.snapshot.items.every((entry) => entry.syncId === 6)).toBe(true);
    await projections.closeAndDrain();
  });

  test('retries plan notification after a failed refresh without losing the change', async () => {
    const { sequencer, projections, apply } = setup();
    await projections.initialize();
    const frames: Array<SyncLiveFrame<SyncCollectionDelta<LearningPlanItem, unknown>>> = [];
    projections.planBackend.subscribe({}, (frame) => frames.push(frame));
    const initial = await projections.planBackend.read({});
    if (initial.mode !== 'snapshot') throw new Error('Expected initial plan snapshot');
    expect(initial.snapshot.items).toEqual([]);

    apply({
      ...conceptEvent('a', 'Alpha'),
      schemaVersion: 1,
      seq: 1,
      recordedAt: '2026-01-01T00:00:00.000Z',
    });
    const allocation = vi.spyOn(sequencer, 'next').mockImplementationOnce(() => {
      throw new Error('sync id allocation failed');
    });
    await expect(projections.planBackend.read({})).rejects.toThrow('sync id allocation failed');
    allocation.mockRestore();

    const refreshed = await projections.planBackend.read({});
    if (refreshed.mode !== 'snapshot') throw new Error('Expected refreshed plan snapshot');
    expect(refreshed.snapshot.items.map((entry) => entry.value.conceptId)).toEqual(['a']);
    expect(
      frames.some((frame) =>
        frame.event.upserts.some(
          (entry) => 'conceptId' in entry.value && entry.value.conceptId === 'a',
        ),
      ),
    ).toBe(true);
    await projections.closeAndDrain();
  });
});

describe('registered read boundary', () => {
  test('queues a read behind an in-flight commit that publishes at a reserved id', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ophinion-projections-race-'));
    try {
      const sequencer = new SyncSequencer();
      const core = new LearningCore({
        dataDir,
        sequencer,
        now: () => t0,
        snapshotEvery: 0,
        onError: () => {},
      });
      await core.init();
      const resources: Array<RegisterResourceOptions<LearningSyncArgs, unknown, unknown, unknown>> =
        [];
      const registrar: LearningRegistrar = {
        registerResource<TArgs, TSnapshot, TDelta, TLive, TPage extends SyncPageRequest>(
          options: RegisterResourceOptions<TArgs, TSnapshot, TDelta, TLive, TPage>,
        ): void {
          resources.push(
            options as unknown as RegisterResourceOptions<
              LearningSyncArgs,
              unknown,
              unknown,
              unknown
            >,
          );
        },
        registerTransaction(): void {},
      };
      core.register(registrar);
      const graph = resources[0]!.backend as unknown as {
        read: LearningProjections['graphBackend']['read'];
        subscribe: LearningProjections['graphBackend']['subscribe'];
      };
      const initial = await graph.read({});
      if (initial.mode !== 'snapshot') throw new Error('Expected initial graph snapshot');
      const frames: Array<
        SyncLiveFrame<SyncCollectionDelta<LearningConceptView, { total: number }>>
      > = [];
      graph.subscribe({}, (frame) => frames.push(frame));
      await graph.read({});

      let release!: () => void;
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      const originalReplace = core.projections.planBackend.replaceAll;
      vi.spyOn(core.projections.planBackend, 'replaceAll').mockImplementationOnce(
        async (...args: Parameters<LearningProjections['planBackend']['replaceAll']>) => {
          await barrier;
          return originalReplace(...args);
        },
      );

      const commit = core.commitGraphIntent({
        kind: 'upsertConcept',
        concept: { id: 'a', title: 'Alpha' },
      });
      await new Promise((resolve) => setImmediate(resolve));
      const reserved = sequencer.current();
      expect(reserved).toBeGreaterThan(0);
      const unrelated = sequencer.next();
      expect(unrelated).toBe(reserved + 1);

      let readSettled = false;
      const pendingRead = graph
        .read({}, { epoch: initial.epoch, afterSyncId: initial.headSyncId })
        .then((result) => {
          readSettled = true;
          return result;
        });
      await new Promise((resolve) => setImmediate(resolve));
      expect(readSettled).toBe(false);

      release();
      const [result, read] = await Promise.all([commit, pendingRead]);
      expect(result).toMatchObject({ status: 'accepted', syncId: reserved });
      expect(frames.map((frame) => frame.syncId)).toEqual([reserved]);
      expect(read.mode).toBe('changes');
      if (read.mode !== 'changes') throw new Error('Expected graph changes');
      expect(read.headSyncId).toBe(unrelated);
      expect(read.delta.upserts.find((entry) => 'id' in entry.value)?.syncId).toBe(reserved);
      await core.close();
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
