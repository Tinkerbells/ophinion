// Sync projections over derived learning state, plus the structural registrar seam used by the
// daemon runtime composition root.

import type {
  LearningConceptView,
  LearningGraphMeta,
  LearningPlanItem,
  LearningPlanMeta,
  LearningSyncArgs,
} from '@ophinion/protocol/learning/descriptor';
import { learningGraph, learningPlan } from '@ophinion/protocol/learning/descriptor';
import type { SyncPageRequest } from '@ophinion/protocol/sync/descriptor';
import type { RegisterResourceOptions, RegisterTransactionOptions } from '../runtime/routes.js';
import {
  createMemoryCollectionBackend,
  type MemoryCollectionBackend,
  type SyncSequencer,
} from '../sync/index.js';
import {
  computePlan,
  deriveConceptViews,
  type LearningPlanResult,
  type LearningState,
} from './model.js';

function planSignature(plan: {
  items: readonly LearningPlanItem[];
  meta: LearningPlanMeta;
}): string {
  return JSON.stringify({
    items: plan.items,
    limit: plan.meta.limit,
    totalEligible: plan.meta.totalEligible,
    remaining: plan.meta.remaining,
  });
}

export type LearningGraphBackend = MemoryCollectionBackend<
  LearningSyncArgs,
  LearningConceptView,
  LearningGraphMeta
>;

export type LearningPlanBackend = MemoryCollectionBackend<
  LearningSyncArgs,
  LearningPlanItem,
  LearningPlanMeta
>;

/** Minimal structural registrar accepted by `LearningCore.register`; `DaemonRuntime` matches. */
export interface LearningRegistrar {
  registerResource<TArgs, TSnapshot, TDelta, TLive, TPage extends SyncPageRequest>(
    options: RegisterResourceOptions<TArgs, TSnapshot, TDelta, TLive, TPage>,
  ): void;
  registerTransaction<TArgs, TIntent>(options: RegisterTransactionOptions<TArgs, TIntent>): void;
}

export interface LearningProjectionsOptions {
  sequencer: SyncSequencer;
  now: () => number;
  planLimit: number;
  getState: () => LearningState;
  onError?: (error: unknown, args: LearningSyncArgs) => void;
}

export class LearningProjections {
  readonly graphBackend: LearningGraphBackend;
  readonly planBackend: LearningPlanBackend;
  private readonly rawPlanBackend: LearningPlanBackend;
  private readonly getState: () => LearningState;
  private readonly readPlan: () => LearningPlanResult;
  private lastPlanSignature = '';

  constructor(options: LearningProjectionsOptions) {
    const shared = {
      sequencer: options.sequencer,
      ...(options.onError ? { onError: options.onError } : {}),
      initialSyncIds: 'current' as const,
    };
    this.getState = options.getState;
    const readPlan = (): LearningPlanResult =>
      computePlan(this.getState(), options.now(), options.planLimit);
    this.readPlan = readPlan;
    this.graphBackend = createMemoryCollectionBackend({
      ...shared,
      resource: learningGraph,
      read: async () => {
        const items = deriveConceptViews(this.getState());
        return { items, meta: { total: items.length } };
      },
    });
    const rawPlan = createMemoryCollectionBackend({
      ...shared,
      resource: learningPlan,
      read: async () => readPlan(),
    });
    this.rawPlanBackend = rawPlan;
    this.planBackend = {
      ...rawPlan,
      read: async (args, cursor, page) => {
        const signature = planSignature(readPlan());
        if (signature !== this.lastPlanSignature) {
          await rawPlan.notifyChanged(args);
          this.lastPlanSignature = signature;
        }
        return rawPlan.read(args, cursor, page);
      },
      notifyChanged: async (args, publishOptions) => {
        const signature = planSignature(readPlan());
        await rawPlan.notifyChanged(args, publishOptions);
        this.lastPlanSignature = signature;
      },
      replaceAll: async (args, state, publishOptions) => {
        await rawPlan.replaceAll(args, state, publishOptions);
        this.lastPlanSignature = planSignature(state);
      },
    };
  }

  /**
   * Loads both partitions once from derived state so empty snapshots are immediately ready.
   * Initial entries use the current committed position; initialization never allocates sync ids.
   */
  async initialize(): Promise<void> {
    await Promise.all([this.graphBackend.read({}), this.planBackend.read({})]);
  }

  /**
   * Reconciles graph and plan to the current derived state at the reserved committed `syncId`.
   * Changed entries carry exactly that position; retrying the same state at the same position
   * only applies remaining changes. On failure both projections are invalidated and the error is
   * rethrown so recovery resumes from rebuilt snapshots instead of an unrelated head.
   */
  async publish(syncId: number): Promise<void> {
    if (!Number.isSafeInteger(syncId) || syncId < 0) {
      throw new RangeError('Projection publish requires a non-negative safe integer syncId');
    }
    try {
      const items = deriveConceptViews(this.getState());
      const plan = this.readPlan();
      await this.graphBackend.replaceAll({}, { items, meta: { total: items.length } }, { syncId });
      await this.planBackend.replaceAll({}, { items: plan.items, meta: plan.meta }, { syncId });
      this.lastPlanSignature = planSignature(plan);
    } catch (error) {
      this.invalidate();
      throw error;
    }
  }

  /**
   * Invalidates both projections: new epochs, cleared entries, unloaded state. The next read is a
   * full snapshot and the next publish nudges subscribers so they catch up from rebuilt snapshots.
   */
  invalidate(): void {
    this.lastPlanSignature = '';
    this.graphBackend.invalidate();
    this.rawPlanBackend.invalidate();
  }

  /** Invalidates both projections then republishes current state at the committed `syncId`. */
  async recover(syncId: number): Promise<void> {
    this.invalidate();
    await this.publish(syncId);
  }

  flush(): Promise<void> {
    return Promise.all([this.graphBackend.flush({}), this.rawPlanBackend.flush({})]).then(
      () => undefined,
    );
  }

  close(): void {
    this.graphBackend.close();
    this.rawPlanBackend.close();
  }

  closeAndDrain(): Promise<void> {
    return Promise.all([
      this.graphBackend.closeAndDrain(),
      this.rawPlanBackend.closeAndDrain(),
    ]).then(() => undefined);
  }
}
