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

function planSignature(plan: LearningPlanResult): string {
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
  private lastPlanSignature = '';

  constructor(options: LearningProjectionsOptions) {
    const shared = {
      sequencer: options.sequencer,
      ...(options.onError ? { onError: options.onError } : {}),
    };
    const readPlan = (): LearningPlanResult =>
      computePlan(options.getState(), options.now(), options.planLimit);
    this.graphBackend = createMemoryCollectionBackend({
      ...shared,
      resource: learningGraph,
      read: async () => {
        const items = deriveConceptViews(options.getState());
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
      notifyChanged: (args) => {
        this.lastPlanSignature = planSignature(readPlan());
        return rawPlan.notifyChanged(args);
      },
    };
  }

  /** Loads both partitions once from derived state so empty snapshots are immediately ready. */
  async initialize(): Promise<void> {
    await Promise.all([this.graphBackend.read({}), this.planBackend.read({})]);
  }

  /** Recomputes graph/plan projections after a committed event and returns the resulting head. */
  async publish(): Promise<number> {
    await Promise.all([this.graphBackend.notifyChanged({}), this.planBackend.notifyChanged({})]);
    const [graphRead, planRead] = await Promise.all([
      this.graphBackend.read({}),
      this.rawPlanBackend.read({}),
    ]);
    return Math.max(graphRead.headSyncId, planRead.headSyncId);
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
