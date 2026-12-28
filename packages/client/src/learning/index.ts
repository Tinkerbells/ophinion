// Thin client helper for the learning projections and transactions. No local learning logic,
// no journal access and no MobX or React imports: stores and commands use the shared sync layer.

import type { ProgramDocument, ProgramDocumentInput } from '@ophinion/program';
import type {
  AttemptInput,
  ConceptInput,
  LearningConceptView,
  LearningGraphIntent,
  LearningGraphMeta,
  LearningPlanItem,
  LearningPlanMeta,
} from '@ophinion/protocol/learning/descriptor';
import {
  learningAttemptsTransaction,
  learningGraph,
  learningGraphTransaction,
  learningPlan,
  learningProgramTransaction,
} from '@ophinion/protocol/learning/descriptor';
import type {
  CollectionState,
  SyncBackoff,
  SyncedStoreRegistry,
  SyncHost,
  SyncStore,
  SyncTransactionResult,
} from '../sync/index.js';
import { SyncTransactionClient } from '../sync/index.js';

export interface LearningSyncStores {
  readonly graph: SyncStore<CollectionState<LearningConceptView, LearningGraphMeta>>;
  readonly plan: SyncStore<CollectionState<LearningPlanItem, LearningPlanMeta>>;
}

/** Opens the learning graph and plan slices on one synced store registry. */
export function openLearningStores(registry: SyncedStoreRegistry): LearningSyncStores {
  return {
    graph: registry.store(learningGraph, {}),
    plan: registry.store(learningPlan, {}),
  };
}

export interface LearningClientOptions {
  readonly host: SyncHost;
  readonly clientId: string;
  readonly registry: SyncedStoreRegistry;
  readonly maxQueuedPerPartition?: number;
  readonly backoff?: SyncBackoff;
}

/** Typed learning commands over the shared transaction client. */
export class LearningClient {
  private readonly transactions: SyncTransactionClient;

  constructor(options: LearningClientOptions) {
    this.transactions = new SyncTransactionClient({
      host: options.host,
      clientId: options.clientId,
      registry: options.registry,
      ...(options.maxQueuedPerPartition !== undefined
        ? { maxQueuedPerPartition: options.maxQueuedPerPartition }
        : {}),
      ...(options.backoff !== undefined ? { backoff: options.backoff } : {}),
    });
  }

  upsertConcept(concept: ConceptInput): Promise<SyncTransactionResult> {
    return this.submitGraph({ kind: 'upsertConcept', concept });
  }

  setPrerequisites(conceptId: string, prerequisites: string[]): Promise<SyncTransactionResult> {
    return this.submitGraph({ kind: 'setPrerequisites', conceptId, prerequisites });
  }

  removeConcept(conceptId: string): Promise<SyncTransactionResult> {
    return this.submitGraph({ kind: 'removeConcept', conceptId });
  }

  recordAttempt(attempt: AttemptInput): Promise<SyncTransactionResult> {
    return this.transactions.submit({
      transaction: learningAttemptsTransaction,
      args: {},
      intent: { kind: 'recordAttempt', attempt },
    });
  }

  applyProgram(document: ProgramDocumentInput | ProgramDocument): Promise<SyncTransactionResult> {
    return this.transactions.submit({
      transaction: learningProgramTransaction,
      args: {},
      intent: { kind: 'applyProgram', document },
    });
  }

  connected(): void {
    this.transactions.connected();
  }

  disconnected(): void {
    this.transactions.disconnected();
  }

  dispose(): void {
    this.transactions.dispose();
  }

  private submitGraph(intent: LearningGraphIntent): Promise<SyncTransactionResult> {
    return this.transactions.submit({
      transaction: learningGraphTransaction,
      args: {},
      intent,
    });
  }
}

export function createLearningClient(options: LearningClientOptions): LearningClient {
  return new LearningClient(options);
}
export * from './program-operations.js';
