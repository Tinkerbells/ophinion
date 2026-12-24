// Imperative shell around the append-only learning journal and derived projections.

import { randomUUID } from 'node:crypto';
import {
  LEARNING_PLAN_DEFAULT_LIMIT,
  LEARNING_PLAN_MAX_LIMIT,
  LEARNING_SCHEMA_VERSION,
  learningAttemptsTransaction,
  learningGraph,
  learningGraphTransaction,
  learningPlan,
  type LearningConceptView,
  type LearningJournalEvent,
  type LearningJournalRecord,
} from '@ophinion/protocol/learning/descriptor';
import { SyncDomainError, type SyncTransactionCommitResult } from '../sync/index.js';
import { LearningJournal, LearningJournalError, type LearningSnapshot } from './journal.js';
import {
  buildAttemptRecordedEvent,
  computePlan,
  createInitialState,
  deriveConceptView,
  deriveConceptViews,
  parseSerializedLearningState,
  reduceEvent,
  replayEvents,
  restoreState,
  serializeState,
  validateAttemptIntent,
  validateGraphIntent,
  type LearningPlanResult,
  type LearningState,
} from './model.js';
import {
  LearningProjections,
  type LearningGraphBackend,
  type LearningPlanBackend,
  type LearningRegistrar,
} from './projections.js';
import type { SyncSequencer } from '../sync/index.js';

export const LEARNING_SNAPSHOT_INTERVAL = 100;

export interface LearningCoreOptions {
  dataDir: string;
  sequencer: SyncSequencer;
  now?: () => number;
  planLimit?: number;
  /** Accepted events between automatic snapshots; 0 disables automatic snapshots. */
  snapshotEvery?: number;
  idFactory?: () => string;
  onError?: (error: unknown, context: string) => void;
}

function unavailableError(message: string): SyncDomainError {
  return new SyncDomainError({ code: 'unavailable', message });
}

export class LearningCore {
  readonly projections: LearningProjections;
  private readonly journal: LearningJournal;
  private readonly sequencer: SyncSequencer;
  private readonly now: () => number;
  private readonly planLimit: number;
  private readonly snapshotEvery: number;
  private readonly idFactory: () => string;
  private readonly onError: (error: unknown, context: string) => void;
  private state: LearningState = createInitialState();
  private lastPublishedSyncId = 0;
  private initializedValue = false;
  private closed = false;
  private closePromise: Promise<void> | undefined;
  private commandQueue: Promise<void> = Promise.resolve();
  private eventsSinceSnapshot = 0;

  constructor(options: LearningCoreOptions) {
    const planLimit = options.planLimit ?? LEARNING_PLAN_DEFAULT_LIMIT;
    if (!Number.isSafeInteger(planLimit) || planLimit < 1 || planLimit > LEARNING_PLAN_MAX_LIMIT) {
      throw new RangeError(
        `LearningCore planLimit must be an integer between 1 and ${LEARNING_PLAN_MAX_LIMIT}`,
      );
    }
    const snapshotEvery = options.snapshotEvery ?? LEARNING_SNAPSHOT_INTERVAL;
    if (!Number.isSafeInteger(snapshotEvery) || snapshotEvery < 0) {
      throw new RangeError('LearningCore snapshotEvery must be a non-negative integer');
    }
    this.sequencer = options.sequencer;
    this.now = options.now ?? Date.now;
    this.planLimit = planLimit;
    this.snapshotEvery = snapshotEvery;
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.onError =
      options.onError ?? ((error, context) => console.error(`[ophinion/daemon] ${context}`, error));
    this.journal = new LearningJournal({
      dataDir: options.dataDir,
      now: () => this.now(),
      onError: (error, context) => this.report(error, `journal:${context}`),
    });
    this.projections = new LearningProjections({
      sequencer: options.sequencer,
      now: () => this.now(),
      planLimit,
      getState: () => this.state,
      onError: (error) => this.report(error, 'projection'),
    });
  }

  get initialized(): boolean {
    return this.initializedValue;
  }

  get graphBackend(): LearningGraphBackend {
    return this.projections.graphBackend;
  }

  get planBackend(): LearningPlanBackend {
    return this.projections.planBackend;
  }

  get journalSeq(): number {
    return this.journal.lastSeq;
  }

  get journalPath(): string {
    return this.journal.journalPath;
  }

  get snapshotPath(): string {
    return this.journal.snapshotPath;
  }

  private report(error: unknown, context: string): void {
    try {
      this.onError(error, context);
    } catch (reporterError) {
      console.error('[ophinion/daemon] learning error reporter failed', reporterError);
    }
  }

  private enqueueCommand<T>(task: () => Promise<T>): Promise<T> {
    const result = this.commandQueue.then(task);
    this.commandQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private rejectUnavailable(message: string): Promise<SyncTransactionCommitResult> {
    return Promise.resolve({ status: 'rejected', error: unavailableError(message) });
  }

  /** Loads the snapshot plus journal tail, derives state and preloads both projections. */
  init(): Promise<void> {
    if (this.closed) return Promise.reject(unavailableError('Learning core is closed'));
    return this.enqueueCommand(async () => {
      if (this.initializedValue) return;
      if (this.closed) throw unavailableError('Learning core is closed');
      const loaded = await this.journal.load();
      const snapshot = loaded.snapshot;
      const snapshotSeq = snapshot ? snapshot.journalSeq : 0;
      let nextState: LearningState;
      try {
        const base = snapshot ? restoreState(snapshot.state) : createInitialState();
        let startIndex = 0;
        while (startIndex < loaded.events.length) {
          const record = loaded.events[startIndex];
          if (record === undefined || record.seq > snapshotSeq) break;
          startIndex += 1;
        }
        nextState = replayEvents(loaded.events.slice(startIndex), base);
        if (parseSerializedLearningState(serializeState(nextState)) === null) {
          throw new LearningJournalError(
            'malformed',
            `Learning journal at ${this.journalPath} failed graph-state validation`,
          );
        }
      } catch (error) {
        if (error instanceof LearningJournalError) throw error;
        throw new LearningJournalError(
          'malformed',
          `Learning journal at ${this.journalPath} could not be replayed`,
          { cause: error },
        );
      }
      this.state = nextState;
      this.eventsSinceSnapshot = Math.max(0, loaded.lastSeq - snapshotSeq);
      await this.projections.initialize();
      this.initializedValue = true;
    });
  }

  /** Registers learning collections and transactions on a runtime-shaped registrar. */
  register(registrar: LearningRegistrar): void {
    registrar.registerResource({
      resource: learningGraph,
      backend: this.projections.graphBackend,
    });
    registrar.registerResource({
      resource: learningPlan,
      backend: this.projections.planBackend,
    });
    registrar.registerTransaction({
      transaction: learningGraphTransaction,
      commit: (request) => this.commitGraphIntent(request.intent),
    });
    registrar.registerTransaction({
      transaction: learningAttemptsTransaction,
      commit: (request) => this.commitAttemptsIntent(request.intent),
    });
  }

  conceptViews(): LearningConceptView[] {
    return deriveConceptViews(this.state);
  }

  conceptView(conceptId: string): LearningConceptView | null {
    return deriveConceptView(this.state, conceptId);
  }

  /** Recomputes the bounded daily plan against the current clock. */
  plan(): LearningPlanResult {
    return computePlan(this.state, this.now(), this.planLimit);
  }

  private async commitEvent(event: LearningJournalEvent): Promise<SyncTransactionCommitResult> {
    const preview = {
      ...event,
      schemaVersion: LEARNING_SCHEMA_VERSION,
      seq: this.journal.lastSeq + 1,
      recordedAt: new Date(this.now()).toISOString(),
    } as LearningJournalRecord;
    reduceEvent(this.state, preview);
    const record = await this.journal.append(event);
    this.state = reduceEvent(this.state, record);
    let syncId: number;
    try {
      syncId = await this.projections.publish();
      this.lastPublishedSyncId = syncId;
    } catch (error) {
      this.report(error, 'projection:publish');
      syncId = Math.max(this.lastPublishedSyncId, this.sequencer.current());
    }
    this.eventsSinceSnapshot += 1;
    if (this.snapshotEvery > 0 && this.eventsSinceSnapshot >= this.snapshotEvery) {
      try {
        await this.journal.writeSnapshot(record.seq, serializeState(this.state));
        this.eventsSinceSnapshot = 0;
      } catch (error) {
        this.report(error, 'snapshot:auto');
      }
    }
    return { status: 'accepted', syncId };
  }

  commitGraphIntent(intent: unknown): Promise<SyncTransactionCommitResult> {
    if (this.closed) return this.rejectUnavailable('Learning core is closed');
    if (!this.initializedValue) {
      return this.rejectUnavailable('Learning core is not initialized');
    }
    return this.enqueueCommand(async () => {
      try {
        const event = validateGraphIntent(this.state, intent);
        return await this.commitEvent(event);
      } catch (error) {
        if (error instanceof SyncDomainError) return { status: 'rejected', error };
        throw error;
      }
    });
  }

  commitAttemptsIntent(intent: unknown): Promise<SyncTransactionCommitResult> {
    if (this.closed) return this.rejectUnavailable('Learning core is closed');
    if (!this.initializedValue) {
      return this.rejectUnavailable('Learning core is not initialized');
    }
    return this.enqueueCommand(async () => {
      try {
        const attempt = validateAttemptIntent(this.state, intent);
        const attemptId = this.idFactory();
        return await this.commitEvent(buildAttemptRecordedEvent(attempt, attemptId));
      } catch (error) {
        if (error instanceof SyncDomainError) return { status: 'rejected', error };
        throw error;
      }
    });
  }

  /** Writes an atomic snapshot of the current committed state. */
  compact(): Promise<LearningSnapshot> {
    if (this.closed) return Promise.reject(unavailableError('Learning core is closed'));
    if (!this.initializedValue) {
      return Promise.reject(unavailableError('Learning core is not initialized'));
    }
    return this.enqueueCommand(async () => {
      const snapshot = await this.journal.writeSnapshot(
        this.journal.lastSeq,
        serializeState(this.state),
      );
      this.eventsSinceSnapshot = 0;
      return snapshot;
    });
  }

  async flush(): Promise<void> {
    await this.commandQueue;
    await this.journal.flush();
    await this.projections.flush();
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = (async () => {
      await this.commandQueue;
      await this.journal.close();
      await this.projections.closeAndDrain();
    })();
    return this.closePromise;
  }
}
