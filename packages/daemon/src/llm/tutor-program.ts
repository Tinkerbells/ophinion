// Durable tutor program lifecycle above program generation: offer binding, review tokens,
// revision chains and event-driven status publication. No model writes evidence or applies a
// program without the explicit reviewed confirmation token.

import { createHash, randomBytes } from 'node:crypto';
import type { ProgramDocument } from '@ophinion/program';
import {
  TaskRouteSchema,
  TutorProgramActionSchema,
  TutorProgramSchema,
  decodeEncodedRouteId,
  type TaskRoute,
  type TaskStatus,
  type TutorProgram,
  type TutorProgramAction,
  type TutorProgramReview,
} from '@ophinion/protocol/llm';
import type { DaemonDatabase } from '../database/index.js';
import type { SyncTransactionCommitResult } from '../sync/index.js';
import { ChatStoreError } from './chat-store.js';
import { GatewayError } from './errors.js';
import type { TaskEvent } from './events.js';
import type { ProgramGenerationService } from './program-generation.js';

const MAX_MS = 8.64e15;
const INTERNAL_MESSAGE = 'The tutor program action could not be completed';

export interface TutorProgramOffer {
  readonly goal: string;
  readonly modelId: string;
  readonly reasoningLevel?: string;
  readonly turnId: string;
}

export interface TutorProgramStorePort {
  tutorOffer(sessionId: string, messageId: string): TutorProgramOffer | undefined;
}

export interface TutorProgramChatPort {
  publishProgram(program: TutorProgram): void;
}

export interface TutorProgramLearningPort {
  programReviewFingerprint(document: ProgramDocument): string;
  commitReviewedProgramIntent(
    intent: unknown,
    expectedGraphFingerprint: string,
  ): Promise<SyncTransactionCommitResult>;
}

export interface TutorProgramGatewayPort {
  subscribeTaskEvents(
    taskId: string,
    callerId: string,
    listener: (event: TaskEvent) => void,
  ): () => void;
}

export interface TutorProgramServiceDeps {
  database: DaemonDatabase;
  gateway: TutorProgramGatewayPort;
  generation: ProgramGenerationService;
  store: TutorProgramStorePort;
  chat: TutorProgramChatPort;
  learning: TutorProgramLearningPort;
  now?: () => number;
  reportError?: (error: unknown, context: string) => void;
}

interface ProgramStateRow {
  session_id: string;
  message_id: string;
  caller_id: string;
  generation_id: string;
  status: string;
  created_at: number;
  updated_at: number;
}

interface ReviewTokenRow {
  token: string;
  caller_id: string;
  session_id: string;
  message_id: string;
  generation_id: string;
  document_digest: string;
  graph_fingerprint: string;
  created_at: number;
}

interface OperationRow {
  parent_generation_id: string;
  child_generation_id: string;
  instruction_hash: string;
}

const STATE_COLUMNS = `session_id, message_id, caller_id, generation_id, status, created_at, updated_at`;

function msToIso(ms: number): string {
  return new Date(ms).toISOString();
}

function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function invalidRequest(message = 'Invalid tutor program request'): GatewayError {
  return new GatewayError({ code: 'invalid_request', message });
}

function notFound(message = 'Program generation was not found'): GatewayError {
  return new GatewayError({ code: 'not_found', message });
}

function conflict(message: string, domainCode: string): GatewayError {
  return new GatewayError({ code: 'conflict', message, domainCode });
}

function routeFromOffer(offer: TutorProgramOffer): TaskRoute {
  const decoded = decodeEncodedRouteId(offer.modelId);
  if (decoded === null) throw invalidRequest();
  const route = {
    ...decoded,
    ...(offer.reasoningLevel !== undefined ? { reasoningLevel: offer.reasoningLevel } : {}),
  };
  const parsed = TaskRouteSchema.safeParse(route);
  if (!parsed.success) throw invalidRequest();
  return parsed.data;
}

export class TutorProgramService {
  private readonly database: DaemonDatabase;
  private readonly gateway: TutorProgramGatewayPort;
  private readonly generation: ProgramGenerationService;
  private readonly store: TutorProgramStorePort;
  private readonly chat: TutorProgramChatPort;
  private readonly learning: TutorProgramLearningPort;
  private readonly now: () => number;
  private readonly reportError: (error: unknown, context: string) => void;
  private readonly actionQueues = new Map<string, Promise<void>>();
  private readonly subscriptions = new Map<string, { taskId: string; unsubscribe: () => void }>();
  private closed = false;

  constructor(deps: TutorProgramServiceDeps) {
    this.database = deps.database;
    this.gateway = deps.gateway;
    this.generation = deps.generation;
    this.store = deps.store;
    this.chat = deps.chat;
    this.learning = deps.learning;
    this.now = deps.now ?? Date.now;
    this.reportError = deps.reportError ?? (() => undefined);
  }

  async initialize(): Promise<void> {
    if (this.closed) return;
    const rows = this.database.read((sql) =>
      sql.all<ProgramStateRow>(
        `SELECT ${STATE_COLUMNS} FROM tutor_programs
         WHERE status IN ('queued', 'running')
         ORDER BY created_at ASC, rowid ASC`,
      ),
    );
    for (const row of rows) {
      if (this.closed) return;
      try {
        const record = await this.generation.get(row.caller_id, row.generation_id);
        this.syncRecord(row.caller_id, row.session_id, row.message_id, record, false);
        this.trackTask(row.caller_id, record);
      } catch (error) {
        this.report(error, `initialize:${row.generation_id}`);
      }
    }
  }

  close(): void {
    this.closed = true;
    for (const subscription of this.subscriptions.values()) {
      try {
        subscription.unsubscribe();
      } catch {
        // Shutdown is best effort; gateway teardown releases listeners.
      }
    }
    this.subscriptions.clear();
  }

  current(sessionId: string): TutorProgram | undefined {
    if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 128) {
      return undefined;
    }
    const row = this.database.read((sql) =>
      sql.get<ProgramStateRow>(
        `SELECT ${STATE_COLUMNS} FROM tutor_programs
         WHERE session_id = ?
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        sessionId,
      ),
    );
    if (row === undefined) return undefined;
    const parsed = TutorProgramSchema.safeParse(this.programOfRow(row));
    return parsed.success ? parsed.data : undefined;
  }

  async action(callerId: string, args: TutorProgramAction): Promise<TutorProgramReview> {
    if (this.closed) {
      throw new GatewayError({ code: 'llm_cancelled', message: 'Tutor program service is closed' });
    }
    if (
      typeof callerId !== 'string' ||
      callerId.trim().length === 0 ||
      callerId.includes('\u0000')
    ) {
      throw invalidRequest();
    }
    const parsed = TutorProgramActionSchema.safeParse(args);
    if (!parsed.success) throw invalidRequest();
    const action = parsed.data;
    return await this.withOfferLock(`${action.sessionId}\u0000${action.messageId}`, async () => {
      try {
        if (this.closed) {
          throw new GatewayError({
            code: 'llm_cancelled',
            message: 'Tutor program service is closed',
          });
        }
        return await this.handleAction(callerId, action);
      } catch (error) {
        if (error instanceof GatewayError) throw error;
        if (error instanceof ChatStoreError) {
          if (error.code === 'not_found') throw notFound();
          if (error.code === 'invalid_request') throw invalidRequest();
          throw new GatewayError({ code: error.code, message: error.message });
        }
        this.report(error, `action:${action.kind}`);
        throw new GatewayError({ code: 'internal', message: INTERNAL_MESSAGE });
      }
    });
  }

  private async handleAction(
    callerId: string,
    action: TutorProgramAction,
  ): Promise<TutorProgramReview> {
    const offer = this.requireOffer(action.sessionId, action.messageId);
    switch (action.kind) {
      case 'generate':
        return await this.generate(callerId, action.sessionId, action.messageId, offer);
      case 'review':
        return await this.review(callerId, action.sessionId, action.messageId, action.generationId);
      case 'reject':
        return await this.reject(callerId, action.sessionId, action.messageId, action.generationId);
      case 'cancel':
        return await this.cancel(callerId, action.sessionId, action.messageId, action.generationId);
      case 'apply':
        return await this.apply(
          callerId,
          action.sessionId,
          action.messageId,
          action.generationId,
          action.reviewToken,
        );
      case 'revise':
        return await this.revise(
          callerId,
          action.sessionId,
          action.messageId,
          action.generationId,
          action.instruction,
          action.operationId,
          offer,
        );
      case 'retry':
        return await this.retry(
          callerId,
          action.sessionId,
          action.messageId,
          action.generationId,
          action.operationId,
          offer,
        );
    }
  }

  private requireOffer(sessionId: string, messageId: string): TutorProgramOffer {
    const offer = this.store.tutorOffer(sessionId, messageId);
    if (offer === undefined) throw notFound('Program offer was not found');
    if (
      typeof offer.goal !== 'string' ||
      offer.goal.trim().length === 0 ||
      typeof offer.modelId !== 'string' ||
      offer.modelId.length === 0 ||
      typeof offer.turnId !== 'string' ||
      offer.turnId.length === 0
    ) {
      throw notFound('Program offer was not found');
    }
    return offer;
  }

  private async generate(
    callerId: string,
    sessionId: string,
    messageId: string,
    offer: TutorProgramOffer,
  ): Promise<TutorProgramReview> {
    const existing = this.loadState(sessionId, messageId);
    if (existing === undefined) {
      const route = routeFromOffer(offer);
      const offerKey = [sessionId, messageId, offer.turnId].join('\u0000');
      const idempotencyKey = `program-offer:${hashText(offerKey)}`;
      const record = await this.generation.submit(
        callerId,
        { source: { kind: 'chat', sessionId }, idempotencyKey, route },
        {
          offer: { sessionId, messageId },
          scopedChatGoal: offer.goal,
          throughMessageId: messageId,
        },
      );
      const program = this.syncRecord(callerId, sessionId, messageId, record, true);
      this.trackTask(callerId, record);
      return this.reviewResult(callerId, sessionId, messageId, program, record);
    }
    if (existing.caller_id !== callerId) throw notFound();
    const record = await this.generation.get(existing.caller_id, existing.generation_id);
    const program = this.syncRecord(existing.caller_id, sessionId, messageId, record, false);
    this.trackTask(existing.caller_id, record);
    return this.reviewResult(existing.caller_id, sessionId, messageId, program, record);
  }

  private requireCurrentState(
    callerId: string,
    sessionId: string,
    messageId: string,
    generationId: string,
  ): ProgramStateRow {
    const state = this.loadState(sessionId, messageId);
    if (state === undefined || state.caller_id !== callerId) throw notFound();
    if (state.generation_id !== generationId) {
      throw conflict(
        'The program changed since this review started; review the latest generation',
        'program.generation_stale',
      );
    }
    return state;
  }

  private async review(
    callerId: string,
    sessionId: string,
    messageId: string,
    generationId: string,
  ): Promise<TutorProgramReview> {
    const state = this.requireCurrentState(callerId, sessionId, messageId, generationId);
    const record = await this.generation.get(state.caller_id, generationId);
    const program = this.syncRecord(state.caller_id, sessionId, messageId, record, false);
    this.trackTask(state.caller_id, record);
    return this.reviewResult(state.caller_id, sessionId, messageId, program, record);
  }

  private async reject(
    callerId: string,
    sessionId: string,
    messageId: string,
    generationId: string,
  ): Promise<TutorProgramReview> {
    const state = this.requireCurrentState(callerId, sessionId, messageId, generationId);
    let record = await this.generation.get(state.caller_id, generationId);
    if (record.status !== 'rejected') {
      if (record.status !== 'ready') {
        throw conflict('Only a ready program can be rejected', 'program.invalid_state');
      }
      record = await this.generation.reject(state.caller_id, generationId);
    }
    const program = this.syncRecord(state.caller_id, sessionId, messageId, record, false);
    this.trackTask(state.caller_id, record);
    return this.reviewResult(state.caller_id, sessionId, messageId, program, record);
  }

  private async cancel(
    callerId: string,
    sessionId: string,
    messageId: string,
    generationId: string,
  ): Promise<TutorProgramReview> {
    const state = this.requireCurrentState(callerId, sessionId, messageId, generationId);
    let record = await this.generation.get(state.caller_id, generationId);
    if (record.status !== 'cancelled') {
      if (record.status !== 'queued' && record.status !== 'running') {
        throw conflict(
          'Only an active program generation can be cancelled',
          'program.invalid_state',
        );
      }
      record = await this.generation.cancel(state.caller_id, generationId);
    }
    const program = this.syncRecord(state.caller_id, sessionId, messageId, record, false);
    this.trackTask(state.caller_id, record);
    return this.reviewResult(state.caller_id, sessionId, messageId, program, record);
  }

  private async apply(
    callerId: string,
    sessionId: string,
    messageId: string,
    generationId: string,
    reviewToken: string,
  ): Promise<TutorProgramReview> {
    const state = this.requireCurrentState(callerId, sessionId, messageId, generationId);
    const token = this.loadReviewToken(reviewToken);
    if (
      token === undefined ||
      token.caller_id !== callerId ||
      token.session_id !== sessionId ||
      token.message_id !== messageId ||
      token.generation_id !== generationId
    ) {
      throw conflict(
        'The program review confirmation is no longer valid; review the program again',
        'program.review_invalid',
      );
    }
    const record = await this.generation.applyReviewed(state.caller_id, {
      generationId,
      sessionId,
      messageId,
      expectedDocumentDigest: token.document_digest,
      expectedGraphFingerprint: token.graph_fingerprint,
    });
    const program = this.syncRecord(state.caller_id, sessionId, messageId, record, false);
    this.trackTask(state.caller_id, record);
    return { program, record };
  }

  private async revise(
    callerId: string,
    sessionId: string,
    messageId: string,
    generationId: string,
    instruction: string,
    operationId: string,
    offer: TutorProgramOffer,
  ): Promise<TutorProgramReview> {
    const state = this.loadState(sessionId, messageId);
    if (state === undefined || state.caller_id !== callerId) throw notFound();
    const instructionHash = hashText(`revise\u0000${instruction}`);
    const operation = this.loadOperation(sessionId, messageId, operationId);
    if (operation !== undefined) {
      if (
        operation.parent_generation_id !== generationId ||
        operation.instruction_hash !== instructionHash
      ) {
        throw conflict(
          'This revision operation was already used with a different request',
          'program.operation_conflict',
        );
      }
      if (
        state.generation_id !== operation.child_generation_id &&
        state.generation_id !== operation.parent_generation_id
      ) {
        throw conflict(
          'The program changed since this revision was started; review the latest generation',
          'program.generation_stale',
        );
      }
      const record = await this.generation.get(state.caller_id, operation.child_generation_id);
      const program = this.syncRecord(
        state.caller_id,
        sessionId,
        messageId,
        record,
        state.generation_id !== operation.child_generation_id,
      );
      this.trackTask(state.caller_id, record);
      return this.reviewResult(state.caller_id, sessionId, messageId, program, record);
    }
    if (state.generation_id !== generationId) {
      throw conflict(
        'The program changed since this review started; review the latest generation',
        'program.generation_stale',
      );
    }
    const record = await this.generation.revise(state.caller_id, {
      generationId,
      instruction,
      operationId,
      scopedChatGoal: offer.goal,
      throughMessageId: messageId,
    });
    this.insertOperation({
      sessionId,
      messageId,
      operationId,
      parentGenerationId: generationId,
      childGenerationId: record.id,
      instructionHash,
    });
    const program = this.syncRecord(state.caller_id, sessionId, messageId, record, true);
    this.trackTask(state.caller_id, record);
    return this.reviewResult(state.caller_id, sessionId, messageId, program, record);
  }

  private async retry(
    callerId: string,
    sessionId: string,
    messageId: string,
    generationId: string,
    operationId: string,
    offer: TutorProgramOffer,
  ): Promise<TutorProgramReview> {
    const state = this.loadState(sessionId, messageId);
    if (state === undefined || state.caller_id !== callerId) throw notFound();
    const retryHash = hashText('retry');
    const operation = this.loadOperation(sessionId, messageId, operationId);
    if (operation !== undefined) {
      if (
        operation.parent_generation_id !== generationId ||
        operation.instruction_hash !== retryHash
      ) {
        throw conflict(
          'This retry operation was already used with a different request',
          'program.operation_conflict',
        );
      }
      if (
        state.generation_id !== operation.child_generation_id &&
        state.generation_id !== operation.parent_generation_id
      ) {
        throw conflict(
          'The program changed since this retry was started; review the latest generation',
          'program.generation_stale',
        );
      }
      const record = await this.generation.get(state.caller_id, operation.child_generation_id);
      const program = this.syncRecord(
        state.caller_id,
        sessionId,
        messageId,
        record,
        state.generation_id !== operation.child_generation_id,
      );
      this.trackTask(state.caller_id, record);
      return this.reviewResult(state.caller_id, sessionId, messageId, program, record);
    }
    if (state.generation_id !== generationId) {
      throw conflict(
        'The program changed since this review started; review the latest generation',
        'program.generation_stale',
      );
    }
    const record = await this.generation.retry(state.caller_id, generationId, operationId, {
      scopedChatGoal: offer.goal,
      throughMessageId: messageId,
    });
    this.insertOperation({
      sessionId,
      messageId,
      operationId,
      parentGenerationId: generationId,
      childGenerationId: record.id,
      instructionHash: retryHash,
    });
    const program = this.syncRecord(state.caller_id, sessionId, messageId, record, true);
    this.trackTask(state.caller_id, record);
    return this.reviewResult(state.caller_id, sessionId, messageId, program, record);
  }

  private reviewResult(
    callerId: string,
    sessionId: string,
    messageId: string,
    program: TutorProgram,
    record: Awaited<ReturnType<ProgramGenerationService['get']>>,
  ): TutorProgramReview {
    if (record.status !== 'ready') return { program, record };
    if (record.document === undefined || record.digest === undefined) {
      throw new GatewayError({ code: 'internal', message: INTERNAL_MESSAGE });
    }
    const fingerprint = this.learning.programReviewFingerprint(record.document);
    const token = this.ensureReviewToken({
      callerId,
      sessionId,
      messageId,
      generationId: record.id,
      documentDigest: record.digest,
      graphFingerprint: fingerprint,
    });
    return { program, record, reviewToken: token };
  }

  private ensureReviewToken(input: {
    callerId: string;
    sessionId: string;
    messageId: string;
    generationId: string;
    documentDigest: string;
    graphFingerprint: string;
  }): string {
    const existing = this.database.read((sql) =>
      sql.get<ReviewTokenRow>(
        `SELECT token, caller_id, session_id, message_id, generation_id, document_digest,
          graph_fingerprint, created_at
         FROM tutor_program_reviews
         WHERE caller_id = ? AND session_id = ? AND message_id = ? AND generation_id = ?
           AND document_digest = ? AND graph_fingerprint = ?
         ORDER BY created_at DESC LIMIT 1`,
        input.callerId,
        input.sessionId,
        input.messageId,
        input.generationId,
        input.documentDigest,
        input.graphFingerprint,
      ),
    );
    if (existing !== undefined) return existing.token;
    const token = `prv_${randomBytes(24).toString('base64url')}`;
    const now = this.clockNow();
    this.database.write((sql) => {
      sql.run(
        `DELETE FROM tutor_program_reviews
         WHERE session_id = ? AND message_id = ? AND generation_id = ?`,
        input.sessionId,
        input.messageId,
        input.generationId,
      );
      sql.run(
        `INSERT INTO tutor_program_reviews (token, caller_id, session_id, message_id,
          generation_id, document_digest, graph_fingerprint, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        token,
        input.callerId,
        input.sessionId,
        input.messageId,
        input.generationId,
        input.documentDigest,
        input.graphFingerprint,
        now,
      );
    });
    return token;
  }

  private syncRecord(
    callerId: string,
    sessionId: string,
    messageId: string,
    record: Awaited<ReturnType<ProgramGenerationService['get']>>,
    createIfMissing: boolean,
  ): TutorProgram {
    const existing = this.loadState(sessionId, messageId);
    if (existing === undefined) {
      if (!createIfMissing) throw notFound();
      const now = this.clockNow();
      this.database.write((sql) => {
        sql.run(
          `INSERT INTO tutor_programs (session_id, message_id, caller_id, generation_id,
            status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          sessionId,
          messageId,
          callerId,
          record.id,
          record.status,
          now,
          now,
        );
      });
      const program = this.programOfValues(sessionId, messageId, record.id, record.status, now);
      this.publishProgram(program);
      return program;
    }
    if (existing.caller_id !== callerId) throw notFound();
    if (existing.generation_id === record.id && existing.status === record.status) {
      return this.programOfRow(existing);
    }
    const updatedAt = Math.max(this.clockNow(), existing.updated_at + 1);
    this.database.write((sql) => {
      sql.run(
        `UPDATE tutor_programs SET caller_id = ?, generation_id = ?, status = ?, updated_at = ?
         WHERE session_id = ? AND message_id = ?`,
        callerId,
        record.id,
        record.status,
        updatedAt,
        sessionId,
        messageId,
      );
    });
    const program = this.programOfValues(sessionId, messageId, record.id, record.status, updatedAt);
    this.publishProgram(program);
    return program;
  }

  private publishProgram(program: TutorProgram): void {
    try {
      this.chat.publishProgram(program);
    } catch (error) {
      this.report(error, `publish:${program.generationId}`);
    }
  }

  private trackTask(
    callerId: string,
    record: Awaited<ReturnType<ProgramGenerationService['get']>>,
  ): void {
    const existing = this.subscriptions.get(record.id);
    if (
      record.taskId !== undefined &&
      (record.status === 'queued' || record.status === 'running')
    ) {
      if (existing?.taskId === record.taskId) return;
      existing?.unsubscribe();
      this.subscriptions.delete(record.id);
      const taskId = record.taskId;
      const generationId = record.id;
      try {
        const unsubscribe = this.gateway.subscribeTaskEvents(
          taskId,
          callerId,
          (event: TaskEvent) => {
            if (event.kind !== 'status' && event.kind !== 'finished') return;
            const status = event.status;
            queueMicrotask(() => {
              void this.processTaskEvent(callerId, generationId, taskId, status).catch((error) =>
                this.report(error, `task-event:${generationId}`),
              );
            });
          },
        );
        this.subscriptions.set(generationId, { taskId, unsubscribe });
      } catch (error) {
        this.report(error, `subscribe:${generationId}`);
      }
      // A fast task can finish between submit and subscription; check authority once immediately.
      queueMicrotask(() => {
        void this.recheckAfterSubscribe(callerId, generationId).catch((error) =>
          this.report(error, `recheck:${generationId}`),
        );
      });
    } else if (existing !== undefined) {
      existing.unsubscribe();
      this.subscriptions.delete(record.id);
    }
  }

  private async recheckAfterSubscribe(callerId: string, generationId: string): Promise<void> {
    if (this.closed) return;
    const record = await this.generation.get(callerId, generationId);
    if (this.closed) return;
    const state = this.database.read((sql) =>
      sql.get<ProgramStateRow>(
        `SELECT ${STATE_COLUMNS} FROM tutor_programs WHERE generation_id = ?`,
        record.id,
      ),
    );
    if (state !== undefined && state.caller_id === callerId) {
      this.syncRecord(state.caller_id, state.session_id, state.message_id, record, false);
    }
    this.trackTask(callerId, record);
  }

  private async processTaskEvent(
    callerId: string,
    generationId: string,
    taskId: string,
    status: TaskStatus,
  ): Promise<void> {
    if (this.closed) return;
    const record = await this.generation.handleTaskEvent(callerId, generationId, taskId, status);
    if (record === undefined || this.closed) return;
    const state = this.database.read((sql) =>
      sql.get<ProgramStateRow>(
        `SELECT ${STATE_COLUMNS} FROM tutor_programs WHERE generation_id = ?`,
        record.id,
      ),
    );
    if (state !== undefined && state.caller_id === callerId) {
      this.syncRecord(state.caller_id, state.session_id, state.message_id, record, false);
    }
    this.trackTask(callerId, record);
  }

  private loadState(sessionId: string, messageId: string): ProgramStateRow | undefined {
    return this.database.read((sql) =>
      sql.get<ProgramStateRow>(
        `SELECT ${STATE_COLUMNS} FROM tutor_programs WHERE session_id = ? AND message_id = ?`,
        sessionId,
        messageId,
      ),
    );
  }

  private loadReviewToken(token: string): ReviewTokenRow | undefined {
    return this.database.read((sql) =>
      sql.get<ReviewTokenRow>(
        `SELECT token, caller_id, session_id, message_id, generation_id, document_digest,
          graph_fingerprint, created_at
         FROM tutor_program_reviews WHERE token = ?`,
        token,
      ),
    );
  }

  private loadOperation(
    sessionId: string,
    messageId: string,
    operationId: string,
  ): OperationRow | undefined {
    return this.database.read((sql) =>
      sql.get<OperationRow>(
        `SELECT parent_generation_id, child_generation_id, instruction_hash
         FROM tutor_program_operations
         WHERE session_id = ? AND message_id = ? AND operation_id = ?`,
        sessionId,
        messageId,
        operationId,
      ),
    );
  }

  private insertOperation(input: {
    sessionId: string;
    messageId: string;
    operationId: string;
    parentGenerationId: string;
    childGenerationId: string;
    instructionHash: string;
  }): void {
    this.database.write((sql) => {
      sql.run(
        `INSERT INTO tutor_program_operations (session_id, message_id, operation_id,
          parent_generation_id, child_generation_id, instruction_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        input.sessionId,
        input.messageId,
        input.operationId,
        input.parentGenerationId,
        input.childGenerationId,
        input.instructionHash,
        this.clockNow(),
      );
    });
  }

  private programOfRow(row: ProgramStateRow): TutorProgram {
    return this.programOfValues(
      row.session_id,
      row.message_id,
      row.generation_id,
      row.status,
      row.updated_at,
    );
  }

  private programOfValues(
    sessionId: string,
    messageId: string,
    generationId: string,
    status: string,
    updatedAt: number,
  ): TutorProgram {
    return {
      sessionId,
      messageId,
      generationId,
      status: status as TutorProgram['status'],
      updatedAt: msToIso(updatedAt),
    };
  }

  private async withOfferLock<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.actionQueues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.actionQueues.set(key, tail);
    await previous;
    try {
      return await task();
    } finally {
      release();
      if (this.actionQueues.get(key) === tail) this.actionQueues.delete(key);
    }
  }

  private report(error: unknown, context: string): void {
    try {
      this.reportError(error, context);
    } catch {
      // Reporting must never break a state transition.
    }
  }

  private clockNow(): number {
    const value = this.now();
    if (!Number.isFinite(value) || value < 0 || value > MAX_MS) {
      throw new GatewayError({ code: 'internal', message: INTERNAL_MESSAGE });
    }
    return Math.floor(value);
  }
}
