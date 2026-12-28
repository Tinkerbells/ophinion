// Imperative shell around the append-only learning journal and derived projections.

import { randomUUID } from 'node:crypto';
import type { ProgramDocument } from '@ophinion/program';
import {
  ATTEMPT_RECORDED_EVENT_TYPE,
  LEARNING_PLAN_DEFAULT_LIMIT,
  LEARNING_PLAN_MAX_LIMIT,
  LEARNING_SCHEMA_VERSION,
  learningAttemptsTransaction,
  learningGraph,
  learningGraphTransaction,
  learningPlan,
  learningProgramTransaction,
  type LearningAttemptsIntent,
  type LearningConceptView,
  type LearningGraphIntent,
  type LearningJournalEvent,
  type LearningJournalRecord,
  type LearningPlanItem,
  type LearningProgramIntent,
} from '@ophinion/protocol/learning/descriptor';
import type { SyncTransactionRequest } from '@ophinion/protocol/sync/descriptor';
import {
  SyncDomainError,
  toSyncErrorEnvelope,
  transactionBindingFingerprint,
  type SyncSequencer,
  type SyncTransactionCommitContext,
  type SyncTransactionCommitResult,
  type SyncTransactionReplayQuery,
  type SyncTransactionReplayResult,
} from '../sync/index.js';
import { exportLearningBackup, type LearningBackupManifest } from './backup.js';
import {
  LEARNING_SNAPSHOT_SCHEMA_VERSION,
  LearningJournal,
  LearningJournalError,
  flattenJournalEntry,
  type LearningAcceptedRecord,
  type LearningCommitOutcome,
  type LearningJournalEntry,
  type LearningJournalLoadResult,
  type LearningReceiptLookup,
  type LearningSnapshot,
  type LearningTransactionIdentity,
} from './journal.js';
import {
  buildAttemptRecordedEvent,
  computePlan,
  computeStudyPlan,
  conceptVersionFor,
  conceptVersionOf,
  createInitialState,
  deriveConceptView,
  deriveConceptViews,
  isConceptEligible,
  LEARNING_DOMAIN_CODES,
  parseSerializedLearningState,
  programReviewFingerprintForState,
  reduceEvent,
  replayEvents,
  restoreState,
  serializeState,
  validateAttemptIntent,
  validateGraphIntent,
  validateProgramIntent,
  type LearningPlanResult,
  type LearningState,
} from './model.js';
import {
  LearningProjections,
  type LearningGraphBackend,
  type LearningPlanBackend,
  type LearningRegistrar,
} from './projections.js';
import {
  parseConfirmStudyStepInput,
  sameStudyStepReceipt,
  studyReceiptSummary,
  studyStepReceiptFromAttemptPayload,
  studyStepReceiptsForSnapshot,
  type ConfirmStudyStepInput,
  type StudyPlanOptions,
  type StudyReceiptSummary,
  type StudyStepReceipt,
} from './study.js';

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

function conflictError(): SyncDomainError {
  return new SyncDomainError({
    code: 'conflict',
    message: 'Transaction id reused with a different request binding',
    domainCode: 'sync.transaction_conflict',
  });
}

function expiredError(): SyncDomainError {
  return new SyncDomainError({
    code: 'conflict',
    message: 'Transaction id expired from the session replay window',
    domainCode: 'sync.transaction_expired',
  });
}

function sessionRetiredError(): SyncDomainError {
  return new SyncDomainError({
    code: 'conflict',
    message: 'Transaction session is retired',
    domainCode: 'sync.transaction_session_retired',
  });
}

function countAcceptedAfter(entries: readonly LearningJournalEntry[], snapshotSeq: number): number {
  let count = 0;
  for (const entry of entries) {
    if (entry.seq <= snapshotSeq) continue;
    if (entry.outcome === 'accepted' || entry.outcome === 'legacy') count += 1;
  }
  return count;
}

function eventRecordsFor(record: LearningAcceptedRecord): LearningJournalRecord[] {
  return record.events.map(
    (event) =>
      ({
        schemaVersion: LEARNING_SCHEMA_VERSION,
        seq: record.seq,
        recordedAt: record.recordedAt,
        ...event,
      }) as LearningJournalRecord,
  );
}

export class LearningCore {
  readonly projections: LearningProjections;
  private readonly dataDir: string;
  private readonly journal: LearningJournal;
  private readonly sequencer: SyncSequencer;
  private readonly now: () => number;
  private readonly planLimit: number;
  private readonly snapshotEvery: number;
  private readonly idFactory: () => string;
  private readonly onError: (error: unknown, context: string) => void;
  private state: LearningState = createInitialState();
  private studyReceipts = new Map<string, StudyStepReceipt>();
  private appliedSeq = 0;
  private lastAppliedSyncId = 0;
  private versionedSessionRequired = false;
  private projectionRecoveryPending = false;
  private resyncRequired = false;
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
    this.dataDir = options.dataDir;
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

  get committedSyncId(): number {
    return this.journal.maxSyncId;
  }

  get requiresVersionedSession(): boolean {
    return this.versionedSessionRequired;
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

  /**
   * Reloads the journal from disk and applies every committed record derived state has not seen.
   * A record can become durable while its acknowledgement or receipt lookup fails; validating,
   * snapshotting or exporting from older state would skip that committed record.
   */
  private collectStudyReceipts(
    events: readonly LearningJournalEvent[],
    syncId: number,
    existing: ReadonlyMap<string, StudyStepReceipt>,
  ): StudyStepReceipt[] {
    const local = new Map<string, StudyStepReceipt>();
    const added: StudyStepReceipt[] = [];
    for (const event of events) {
      if (event.type !== ATTEMPT_RECORDED_EVENT_TYPE) continue;
      const receipt = studyStepReceiptFromAttemptPayload(event.payload, syncId);
      if (receipt === null) continue;
      const prior = local.get(receipt.stepId) ?? existing.get(receipt.stepId);
      if (prior !== undefined) {
        if (!sameStudyStepReceipt(prior, receipt)) {
          throw new LearningJournalError(
            'malformed',
            `Learning journal has conflicting study step receipt for ${receipt.stepId}`,
          );
        }
        continue;
      }
      local.set(receipt.stepId, receipt);
      added.push(receipt);
    }
    return added;
  }

  private studyReceiptsFromLoaded(
    loaded: LearningJournalLoadResult,
  ): Map<string, StudyStepReceipt> {
    const receipts = new Map<string, StudyStepReceipt>();
    for (const receipt of loaded.snapshot?.stepReceipts ?? []) {
      receipts.set(receipt.stepId, receipt);
    }
    for (const entry of loaded.entries) {
      if (entry.outcome !== 'accepted') continue;
      for (const receipt of this.collectStudyReceipts(entry.events, entry.syncId, receipts)) {
        receipts.set(receipt.stepId, receipt);
      }
    }
    return receipts;
  }

  private async synchronizeJournalState(): Promise<void> {
    if (!this.resyncRequired && this.journal.loaded && this.journal.lastSeq <= this.appliedSeq) {
      return;
    }
    let loaded: LearningJournalLoadResult;
    try {
      loaded = await this.journal.load();
    } catch (error) {
      this.resyncRequired = true;
      throw error;
    }
    try {
      await this.applyLoadedEntries(loaded);
      this.resyncRequired = false;
    } catch (error) {
      this.resyncRequired = true;
      throw error;
    }
  }

  private async applyLoadedEntries(loaded: LearningJournalLoadResult): Promise<void> {
    const previousSeq = this.appliedSeq;
    if (loaded.lastSeq < previousSeq) {
      throw new LearningJournalError(
        'sequence',
        `Learning journal at ${this.journalPath} regressed from sequence ${previousSeq} to ${loaded.lastSeq}`,
      );
    }
    const records: LearningJournalRecord[] = [];
    const pendingReceipts = new Map(this.studyReceipts);
    const addedReceipts: StudyStepReceipt[] = [];
    let hasAccepted = false;
    let acceptedCount = 0;
    let lastAcceptedSeq = previousSeq;
    let maxAppliedSyncId = this.lastAppliedSyncId;
    for (const entry of loaded.entries) {
      if (entry.seq <= previousSeq) continue;
      if (entry.outcome === 'legacy') {
        hasAccepted = true;
        acceptedCount += 1;
        lastAcceptedSeq = entry.seq;
        records.push(...flattenJournalEntry(entry));
      } else if (entry.outcome === 'accepted') {
        hasAccepted = true;
        acceptedCount += 1;
        lastAcceptedSeq = entry.seq;
        maxAppliedSyncId = Math.max(maxAppliedSyncId, entry.syncId);
        records.push(...eventRecordsFor(entry));
        for (const receipt of this.collectStudyReceipts(
          entry.events,
          entry.syncId,
          pendingReceipts,
        )) {
          pendingReceipts.set(receipt.stepId, receipt);
          addedReceipts.push(receipt);
        }
      }
    }
    const nextState = this.replayCommittedRecords(records);
    this.state = nextState;
    for (const receipt of addedReceipts) this.studyReceipts.set(receipt.stepId, receipt);
    this.appliedSeq = loaded.lastSeq;
    this.lastAppliedSyncId = maxAppliedSyncId;
    this.versionedSessionRequired = loaded.requiresVersionedSession;
    this.eventsSinceSnapshot += acceptedCount;
    if (hasAccepted || this.projectionRecoveryPending) {
      await this.reconcileProjections(this.lastAppliedSyncId);
      if (hasAccepted) await this.writeAutoSnapshot(lastAcceptedSeq);
    }
  }

  private replayCommittedRecords(records: readonly LearningJournalRecord[]): LearningState {
    if (records.length === 0) return this.state;
    try {
      const nextState = replayEvents(records, this.state);
      if (parseSerializedLearningState(serializeState(nextState)) === null) {
        throw new LearningJournalError(
          'malformed',
          `Learning journal at ${this.journalPath} failed graph-state validation`,
        );
      }
      return nextState;
    } catch (error) {
      if (error instanceof LearningJournalError) throw error;
      throw new LearningJournalError(
        'malformed',
        `Learning journal at ${this.journalPath} could not be replayed`,
        { cause: error },
      );
    }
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
      const loaded: LearningJournalLoadResult = await this.journal.load();
      const snapshot = loaded.snapshot;
      const snapshotSeq = snapshot ? snapshot.journalSeq : 0;
      let nextState: LearningState;
      try {
        const base = snapshot ? restoreState(snapshot.state) : createInitialState();
        const tail: LearningJournalRecord[] = [];
        for (const record of loaded.events) {
          if (record.seq > snapshotSeq) tail.push(record);
        }
        nextState = replayEvents(tail, base);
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
      const studyReceipts = this.studyReceiptsFromLoaded(loaded);
      this.state = nextState;
      this.studyReceipts = studyReceipts;
      this.appliedSeq = loaded.lastSeq;
      this.lastAppliedSyncId = loaded.maxSyncId;
      this.versionedSessionRequired = loaded.requiresVersionedSession;
      this.eventsSinceSnapshot = countAcceptedAfter(loaded.entries, snapshotSeq);
      this.sequencer.advanceTo(loaded.maxSyncId);
      await this.projections.initialize();
      this.initializedValue = true;
    });
  }

  /** Registers learning collections and transactions on a runtime-shaped registrar. */
  register(registrar: LearningRegistrar): void {
    const graphBackend = this.projections.graphBackend;
    const planBackend = this.projections.planBackend;
    registrar.registerResource({
      resource: learningGraph,
      backend: {
        ...graphBackend,
        read: (...args) =>
          this.enqueueCommand(async () => {
            await this.synchronizeJournalState();
            return graphBackend.read(...args);
          }),
      },
    });
    registrar.registerResource({
      resource: learningPlan,
      backend: {
        ...planBackend,
        read: (...args) =>
          this.enqueueCommand(async () => {
            await this.synchronizeJournalState();
            return planBackend.read(...args);
          }),
      },
    });
    registrar.registerTransaction({
      transaction: learningGraphTransaction,
      resolveReceipt: (query) => this.resolveReceipt(query),
      isSessionRetired: (clientId) => this.isSessionRetired(clientId),
      commit: (request, context) => this.commitGraphTransaction(request, context),
    });
    registrar.registerTransaction({
      transaction: learningAttemptsTransaction,
      resolveReceipt: (query) => this.resolveReceipt(query),
      isSessionRetired: (clientId) => this.isSessionRetired(clientId),
      commit: (request, context) => this.commitAttemptsTransaction(request, context),
    });
    registrar.registerTransaction({
      transaction: learningProgramTransaction,
      resolveReceipt: (query) => this.resolveReceipt(query),
      isSessionRetired: (clientId) => this.isSessionRetired(clientId),
      commit: (request, context) => this.commitProgramTransaction(request, context),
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

  studyConceptVersion(conceptId: string): string | undefined {
    return conceptVersionFor(this.state, conceptId);
  }

  studyEligible(conceptId: string): boolean {
    return isConceptEligible(this.state, conceptId, this.now());
  }

  studyPlan(options: StudyPlanOptions): LearningPlanItem[] {
    const reviewOnly = options?.reviewOnly === true;
    const excludeTopics = Array.isArray(options?.excludeTopics)
      ? options.excludeTopics.filter((topic): topic is string => typeof topic === 'string')
      : [];
    return computeStudyPlan(this.state, this.now(), this.planLimit, {
      reviewOnly,
      excludeTopics,
    }).items;
  }

  studyReceipt(stepId: string): StudyReceiptSummary | undefined {
    const receipt = this.studyReceipts.get(stepId);
    return receipt === undefined ? undefined : studyReceiptSummary(receipt);
  }

  /** Advances applied state for a committed record that carries no domain events. */
  private markNonEventRecordApplied(record: { seq: number; maxSyncId: number }): void {
    if (record.seq !== this.appliedSeq + 1 || record.maxSyncId > this.lastAppliedSyncId) return;
    this.appliedSeq = record.seq;
  }

  /** Applies newly durable events to derived state once, keyed by journal sequence. */
  private applyAcceptedRecord(record: LearningAcceptedRecord): boolean {
    if (record.seq <= this.appliedSeq) return false;
    const addedReceipts = this.collectStudyReceipts(
      record.events,
      record.syncId,
      this.studyReceipts,
    );
    let next = this.state;
    for (const eventRecord of eventRecordsFor(record)) {
      next = reduceEvent(next, eventRecord);
    }
    this.state = next;
    for (const receipt of addedReceipts) this.studyReceipts.set(receipt.stepId, receipt);
    this.appliedSeq = record.seq;
    this.lastAppliedSyncId = Math.max(this.lastAppliedSyncId, record.syncId);
    this.eventsSinceSnapshot += 1;
    return true;
  }

  private async reconcileProjections(syncId: number): Promise<void> {
    // Derived state may include commits newer than a replayed receipt; never label newer state
    // with an older position.
    const position = Math.max(syncId, this.lastAppliedSyncId);
    if (this.projectionRecoveryPending) {
      try {
        await this.projections.recover(position);
        this.projectionRecoveryPending = false;
        return;
      } catch (error) {
        this.report(error, 'projection:recover');
        this.projections.invalidate();
        return;
      }
    }
    try {
      await this.projections.publish(position);
      this.projectionRecoveryPending = false;
    } catch (error) {
      this.report(error, 'projection:publish');
      this.projectionRecoveryPending = true;
      this.projections.invalidate();
      try {
        await this.projections.recover(position);
        this.projectionRecoveryPending = false;
      } catch (recoverError) {
        this.report(recoverError, 'projection:recover');
        this.projections.invalidate();
      }
    }
  }

  private async writeAutoSnapshot(seq: number): Promise<void> {
    if (this.snapshotEvery <= 0 || this.eventsSinceSnapshot < this.snapshotEvery) return;
    try {
      await this.journal.writeSnapshot(
        seq,
        serializeState(this.state),
        undefined,
        studyStepReceiptsForSnapshot(this.studyReceipts),
      );
      this.eventsSinceSnapshot = 0;
    } catch (error) {
      this.report(error, 'snapshot:auto');
    }
  }

  /** Brings in-memory state and projections up to a durable accepted record before replaying it. */
  private async reconcileReplayedAccepted(record: LearningAcceptedRecord): Promise<number> {
    const applied = this.applyAcceptedRecord(record);
    if (applied) {
      await this.reconcileProjections(record.syncId);
      await this.writeAutoSnapshot(record.seq);
    } else if (this.projectionRecoveryPending) {
      await this.reconcileProjections(record.syncId);
    }
    return record.syncId;
  }

  private async recoveredLookup(
    identity: LearningTransactionIdentity,
    context: string,
  ): Promise<LearningReceiptLookup> {
    try {
      return await this.journal.recoverCommit(identity);
    } catch (recoveryError) {
      this.report(recoveryError, context);
      return { status: 'missing' };
    }
  }

  private async lookupToResult(
    lookup: LearningReceiptLookup,
  ): Promise<SyncTransactionCommitResult | null> {
    switch (lookup.status) {
      case 'accepted':
        return { status: 'accepted', syncId: await this.reconcileReplayedAccepted(lookup.record) };
      case 'refused':
        return { status: 'rejected', error: lookup.record.error };
      case 'conflict':
        return { status: 'rejected', error: conflictError() };
      case 'retired':
        return { status: 'rejected', error: sessionRetiredError() };
      case 'missing':
        return null;
    }
  }

  private async outcomeToResult(
    outcome: LearningCommitOutcome,
    committedRefusalError?: SyncDomainError,
  ): Promise<SyncTransactionCommitResult> {
    if (outcome.status === 'conflict') {
      return { status: 'rejected', error: conflictError() };
    }
    if (outcome.status === 'retired') {
      return { status: 'rejected', error: sessionRetiredError() };
    }
    const record = outcome.record;
    if (record.outcome === 'accepted') {
      return { status: 'accepted', syncId: await this.reconcileReplayedAccepted(record) };
    }
    return outcome.status === 'committed' && committedRefusalError !== undefined
      ? { status: 'rejected', error: committedRefusalError }
      : { status: 'rejected', error: record.error };
  }

  private async commitAccepted(
    receipt: LearningTransactionIdentity | null,
    events: readonly LearningJournalEvent[],
  ): Promise<SyncTransactionCommitResult> {
    let syncId: number;
    try {
      syncId = this.sequencer.next();
    } catch (error) {
      this.report(error, 'sequencer');
      return { status: 'rejected', error: unavailableError('Learning sync position is exhausted') };
    }
    let outcome: LearningCommitOutcome;
    try {
      outcome = await this.journal.commitMutation({ receipt, events, syncId });
    } catch (error) {
      this.report(error, 'journal:commit');
      if (receipt !== null) {
        const recovered = await this.lookupToResult(
          await this.recoveredLookup(receipt, 'journal:recover'),
        );
        if (recovered !== null) return recovered;
      }
      try {
        await this.synchronizeJournalState();
      } catch (resyncError) {
        this.report(resyncError, 'journal:resync');
      }
      return { status: 'rejected', error: unavailableError('Learning journal write failed') };
    }
    return this.outcomeToResult(outcome);
  }

  private async commitRefusal(
    receipt: LearningTransactionIdentity,
    domainError: SyncDomainError,
  ): Promise<SyncTransactionCommitResult> {
    let outcome: LearningCommitOutcome;
    try {
      outcome = await this.journal.commitRefusal({
        receipt,
        error: toSyncErrorEnvelope(domainError),
      });
    } catch (error) {
      this.report(error, 'journal:commit_refused');
      const recovered = await this.lookupToResult(
        await this.recoveredLookup(receipt, 'journal:recover_refused'),
      );
      if (recovered !== null) return recovered;
      try {
        await this.synchronizeJournalState();
      } catch (resyncError) {
        this.report(resyncError, 'journal:resync');
      }
      return { status: 'rejected', error: unavailableError('Learning journal write failed') };
    }
    if (outcome.status === 'committed') this.markNonEventRecordApplied(outcome.record);
    return this.outcomeToResult(outcome, domainError);
  }

  private async lookupReceipt(
    identity: LearningTransactionIdentity,
  ): Promise<LearningReceiptLookup | null> {
    let lookup: LearningReceiptLookup;
    try {
      lookup = await this.journal.lookupReceipt(identity);
    } catch (error) {
      this.report(error, 'receipt:lookup');
      return null;
    }
    try {
      await this.synchronizeJournalState();
    } catch (error) {
      this.report(error, 'journal:resync');
      return null;
    }
    return lookup;
  }

  /** Durable receipt resolution for the shared sync transaction coordinator. */
  private resolveReceipt(query: SyncTransactionReplayQuery): Promise<SyncTransactionReplayResult> {
    if (this.closed) {
      return Promise.resolve({
        status: 'found',
        outcome: { status: 'rejected', error: unavailableError('Learning core is closed') },
      });
    }
    if (!this.initializedValue) {
      return Promise.resolve({
        status: 'found',
        outcome: {
          status: 'rejected',
          error: unavailableError('Learning core is not initialized'),
        },
      });
    }
    return this.enqueueCommand(async () => {
      const identity: LearningTransactionIdentity = {
        clientId: query.identity.clientId,
        transactionId: query.identity.transactionId,
        binding: query.binding,
      };
      const lookup = await this.lookupReceipt(identity);
      if (lookup === null) {
        return {
          status: 'found',
          outcome: {
            status: 'rejected',
            error: unavailableError('Learning transaction receipt lookup failed'),
          },
        };
      }
      switch (lookup.status) {
        case 'accepted':
          return {
            status: 'found',
            outcome: {
              status: 'accepted',
              syncId: await this.reconcileReplayedAccepted(lookup.record),
            },
          };
        case 'refused':
          return { status: 'found', outcome: { status: 'rejected', error: lookup.record.error } };
        case 'conflict':
          return { status: 'binding_mismatch' };
        case 'retired':
          return { status: 'found', outcome: { status: 'rejected', error: sessionRetiredError() } };
        case 'missing':
          return { status: 'not_found' };
      }
    });
  }

  private async commitTransaction(
    request: SyncTransactionRequest<Record<never, never>, unknown>,
    context: SyncTransactionCommitContext | undefined,
    route: string,
    buildEvent: (intent: unknown) => LearningJournalEvent,
  ): Promise<SyncTransactionCommitResult> {
    if (this.closed) return this.rejectUnavailable('Learning core is closed');
    if (!this.initializedValue) {
      return this.rejectUnavailable('Learning core is not initialized');
    }
    return this.enqueueCommand(async () => {
      const binding =
        context?.binding ??
        transactionBindingFingerprint({
          route,
          baseSyncId: request.baseSyncId ?? null,
          args: request.args,
          intent: request.intent,
        });
      const identity: LearningTransactionIdentity = {
        clientId: request.clientId,
        transactionId: request.transactionId,
        binding,
        requestId: request.requestId,
      };
      const lookup = await this.lookupReceipt(identity);
      if (lookup === null) {
        return {
          status: 'rejected',
          error: unavailableError('Learning transaction receipt lookup failed'),
        };
      }
      if (lookup.status === 'accepted') {
        return {
          status: 'accepted',
          syncId: await this.reconcileReplayedAccepted(lookup.record),
        };
      }
      if (lookup.status === 'refused') {
        return { status: 'rejected', error: lookup.record.error };
      }
      if (lookup.status === 'conflict') {
        return { status: 'rejected', error: conflictError() };
      }
      if (lookup.status === 'retired') {
        return { status: 'rejected', error: sessionRetiredError() };
      }
      if (this.versionedSessionRequired && !request.clientId.endsWith(':v2')) {
        return { status: 'rejected', error: expiredError() };
      }
      let event: LearningJournalEvent;
      try {
        event = buildEvent(request.intent);
      } catch (error) {
        if (error instanceof SyncDomainError) {
          return this.commitRefusal(identity, error);
        }
        throw error;
      }
      return this.commitAccepted(identity, [event]);
    });
  }

  commitGraphTransaction(
    request: SyncTransactionRequest<Record<never, never>, LearningGraphIntent>,
    context?: SyncTransactionCommitContext,
  ): Promise<SyncTransactionCommitResult> {
    return this.commitTransaction(
      request as SyncTransactionRequest<Record<never, never>, unknown>,
      context,
      learningGraphTransaction.responseType,
      (intent) => validateGraphIntent(this.state, intent),
    );
  }

  commitAttemptsTransaction(
    request: SyncTransactionRequest<Record<never, never>, LearningAttemptsIntent>,
    context?: SyncTransactionCommitContext,
  ): Promise<SyncTransactionCommitResult> {
    return this.commitTransaction(
      request as SyncTransactionRequest<Record<never, never>, unknown>,
      context,
      learningAttemptsTransaction.responseType,
      (intent) => {
        const attempt = validateAttemptIntent(this.state, intent);
        return buildAttemptRecordedEvent(attempt, this.idFactory());
      },
    );
  }

  commitProgramTransaction(
    request: SyncTransactionRequest<Record<never, never>, LearningProgramIntent>,
    context?: SyncTransactionCommitContext,
  ): Promise<SyncTransactionCommitResult> {
    return this.commitTransaction(
      request as SyncTransactionRequest<Record<never, never>, unknown>,
      context,
      learningProgramTransaction.responseType,
      (intent) => validateProgramIntent(this.state, intent),
    );
  }

  private commitLocalEvent(
    buildEvent: () => LearningJournalEvent,
  ): Promise<SyncTransactionCommitResult> {
    if (this.closed) return this.rejectUnavailable('Learning core is closed');
    if (!this.initializedValue) {
      return this.rejectUnavailable('Learning core is not initialized');
    }
    return this.enqueueCommand(async () => {
      try {
        await this.synchronizeJournalState();
      } catch (error) {
        this.report(error, 'journal:resync');
        return {
          status: 'rejected',
          error: unavailableError('Learning state could not be synchronized'),
        };
      }
      try {
        const event = buildEvent();
        return await this.commitAccepted(null, [event]);
      } catch (error) {
        if (error instanceof SyncDomainError) return { status: 'rejected', error };
        throw error;
      }
    });
  }

  commitGraphIntent(intent: unknown): Promise<SyncTransactionCommitResult> {
    return this.commitLocalEvent(() => validateGraphIntent(this.state, intent));
  }

  commitAttemptsIntent(intent: unknown): Promise<SyncTransactionCommitResult> {
    return this.commitLocalEvent(() => {
      const attempt = validateAttemptIntent(this.state, intent);
      return buildAttemptRecordedEvent(attempt, this.idFactory());
    });
  }

  commitProgramIntent(intent: unknown): Promise<SyncTransactionCommitResult> {
    return this.commitLocalEvent(() => validateProgramIntent(this.state, intent));
  }

  /** Current graph fingerprint for a reviewed program document. */
  programReviewFingerprint(document: ProgramDocument): string {
    return programReviewFingerprintForState(this.state, document);
  }

  /**
   * Applies a program only while the exact graph state captured during review is still current.
   * The fingerprint check and journal append run inside the same serialized writer command.
   */
  commitReviewedProgramIntent(
    intent: unknown,
    expectedGraphFingerprint: string,
  ): Promise<SyncTransactionCommitResult> {
    if (this.closed) return this.rejectUnavailable('Learning core is closed');
    if (!this.initializedValue) {
      return this.rejectUnavailable('Learning core is not initialized');
    }
    if (
      typeof expectedGraphFingerprint !== 'string' ||
      !/^[0-9a-f]{64}$/.test(expectedGraphFingerprint)
    ) {
      return Promise.resolve({
        status: 'rejected',
        error: new SyncDomainError({
          code: 'invalid_request',
          message: 'Invalid program review fingerprint',
          domainCode: LEARNING_DOMAIN_CODES.invalidInput,
        }),
      });
    }
    return this.enqueueCommand(async () => {
      try {
        await this.synchronizeJournalState();
      } catch (error) {
        this.report(error, 'journal:resync');
        return {
          status: 'rejected',
          error: unavailableError('Learning state could not be synchronized'),
        };
      }
      try {
        const event = validateProgramIntent(this.state, intent);
        if (event.type !== 'program.applied') {
          throw new SyncDomainError({
            code: 'invalid_request',
            message: 'Invalid learning program intent',
            domainCode: LEARNING_DOMAIN_CODES.invalidInput,
          });
        }
        const document: ProgramDocument = {
          schemaVersion: 1,
          program: event.payload.program,
          concepts: event.payload.concepts,
        };
        const actual = programReviewFingerprintForState(this.state, document);
        if (actual !== expectedGraphFingerprint) {
          return {
            status: 'rejected',
            error: new SyncDomainError({
              code: 'conflict',
              message: 'The program or graph changed since it was reviewed',
              domainCode: LEARNING_DOMAIN_CODES.programDrift,
            }),
          };
        }
        return await this.commitAccepted(null, [event]);
      } catch (error) {
        if (error instanceof SyncDomainError) return { status: 'rejected', error };
        throw error;
      }
    });
  }

  confirmStudyStep(input: ConfirmStudyStepInput): Promise<SyncTransactionCommitResult> {
    if (this.closed) return this.rejectUnavailable('Learning core is closed');
    if (!this.initializedValue) {
      return this.rejectUnavailable('Learning core is not initialized');
    }
    return this.enqueueCommand(async () => {
      try {
        await this.synchronizeJournalState();
      } catch (error) {
        this.report(error, 'journal:resync');
        return {
          status: 'rejected',
          error: unavailableError('Learning state could not be synchronized'),
        };
      }
      const parsed = parseConfirmStudyStepInput(input);
      if (!parsed.ok) return { status: 'rejected', error: parsed.error };
      const confirmation = parsed.value;
      const existing = this.studyReceipts.get(confirmation.stepId);
      if (existing !== undefined) {
        if (
          existing.revision === confirmation.revision &&
          existing.conceptVersion === confirmation.conceptVersion &&
          existing.binding === confirmation.binding
        ) {
          return { status: 'accepted', syncId: existing.syncId };
        }
        return {
          status: 'rejected',
          error: new SyncDomainError({
            code: 'conflict',
            message: 'Study step was already confirmed with different content',
            domainCode: LEARNING_DOMAIN_CODES.studyStepConflict,
          }),
        };
      }
      const concept = this.state.concepts.get(confirmation.attempt.conceptId);
      if (concept === undefined) {
        return {
          status: 'rejected',
          error: new SyncDomainError({
            code: 'not_found',
            message: 'Concept does not exist',
            domainCode: LEARNING_DOMAIN_CODES.conceptMissing,
          }),
        };
      }
      if (conceptVersionOf(concept) !== confirmation.conceptVersion) {
        return {
          status: 'rejected',
          error: new SyncDomainError({
            code: 'conflict',
            message: 'Study step refers to a stale concept version',
            domainCode: LEARNING_DOMAIN_CODES.conceptVersionMismatch,
          }),
        };
      }
      if (confirmation.attempt.mode === 'recall') {
        const view = deriveConceptView(this.state, concept.id);
        if (view !== null && !view.unlocked && view.mastery === 'unseen') {
          return {
            status: 'rejected',
            error: new SyncDomainError({
              code: 'conflict',
              message: 'Concept prerequisites are not mastered',
              domainCode: LEARNING_DOMAIN_CODES.conceptLocked,
            }),
          };
        }
        if (!this.studyEligible(concept.id)) {
          return {
            status: 'rejected',
            error: new SyncDomainError({
              code: 'conflict',
              message: 'Concept is not currently eligible for study',
              domainCode: LEARNING_DOMAIN_CODES.conceptNotEligible,
            }),
          };
        }
      }
      const event = buildAttemptRecordedEvent(confirmation.attempt, this.idFactory(), {
        stepId: confirmation.stepId,
        stepRevision: confirmation.revision,
        conceptVersion: confirmation.conceptVersion,
      });
      return this.commitAccepted(null, [event]);
    });
  }

  private async isSessionRetired(clientId: string): Promise<boolean> {
    if (this.closed || !this.initializedValue) return false;
    return this.enqueueCommand(async () => this.journal.isSessionRetired(clientId));
  }

  /** Durably fences a client session; existing receipts still resolve, new ids are refused. */
  retireSession(clientId: string): Promise<void> {
    if (this.closed) return Promise.reject(unavailableError('Learning core is closed'));
    if (!this.initializedValue) {
      return Promise.reject(unavailableError('Learning core is not initialized'));
    }
    return this.enqueueCommand(async () => {
      await this.synchronizeJournalState();
      const record = await this.journal.commitSessionRetired({ clientId });
      this.markNonEventRecordApplied(record);
    });
  }

  /** Writes an atomic snapshot of the current committed state. */
  compact(): Promise<LearningSnapshot> {
    if (this.closed) return Promise.reject(unavailableError('Learning core is closed'));
    if (!this.initializedValue) {
      return Promise.reject(unavailableError('Learning core is not initialized'));
    }
    return this.enqueueCommand(async () => {
      await this.synchronizeJournalState();
      const snapshot = await this.journal.writeSnapshot(
        this.journal.lastSeq,
        serializeState(this.state),
        undefined,
        studyStepReceiptsForSnapshot(this.studyReceipts),
      );
      this.eventsSinceSnapshot = 0;
      return snapshot;
    });
  }

  /** Exports a consistent snapshot and matching journal at one committed position. */
  exportBackup(destination: string): Promise<LearningBackupManifest> {
    if (this.closed) return Promise.reject(unavailableError('Learning core is closed'));
    if (!this.initializedValue) {
      return Promise.reject(unavailableError('Learning core is not initialized'));
    }
    return this.enqueueCommand(async () => {
      await this.synchronizeJournalState();
      await this.journal.flush();
      const seq = this.journal.lastSeq;
      const stepReceipts = studyStepReceiptsForSnapshot(this.studyReceipts);
      const snapshot: LearningSnapshot = {
        schemaVersion: LEARNING_SNAPSHOT_SCHEMA_VERSION,
        journalSeq: seq,
        maxSyncId: this.journal.maxSyncId,
        state: serializeState(this.state),
        ...(stepReceipts.length > 0 ? { stepReceipts } : {}),
      };
      return exportLearningBackup({
        dataDir: this.dataDir,
        destination,
        snapshot,
        commitSeq: seq,
      });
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
